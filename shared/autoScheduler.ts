import type {
  CourseClass,
  CourseGroup,
  SchedulerPreferences,
  SchedulerResult,
  SchedulerSolution,
} from './types.js';
import { countCrossCampusTransitions, hasTimeConflict } from './conflictEngine.js';
import { weeksToMask } from './scheduleParser.js';

const DEFAULT_MAX_STATES = 60000;
const MAX_VISITED_NODES = 250000; // 防止极端无解高分支组合阻塞主线程

// 7 位星期掩码 popcount 查表数组 (0..127)，零分配 O(1) 统计每周上课天数
const POPCOUNT_7 = new Uint8Array(128);
for (let m = 1; m < 128; m++) {
  POPCOUNT_7[m] = POPCOUNT_7[m >> 1] + (m & 1);
}

interface FastSlot {
  cellIdx: number; // dayIdx * 11 + period (0..76)
  weekMask: number;
}

interface PreparedClass {
  idx: number;
  raw: CourseClass;
  slots: FastSlot[];
  earlyMorningCount: number;
  eveningCount: number;
  isFull: number; // 0 | 1
  dayMask: number; // 7-bit mask (bit d = dayOfWeek d+1)
  staticPenalty: number;
}

function prepareClass(c: CourseClass, idx: number, prefs: SchedulerPreferences): PreparedClass {
  const slots: FastSlot[] = [];
  let earlyMorningCount = 0;
  let eveningCount = 0;
  let dayMask = 0;

  for (const s of c.sessions) {
    if (s.dayOfWeek >= 1 && s.dayOfWeek <= 7) {
      dayMask |= 1 << (s.dayOfWeek - 1);
    }
    if (s.startPeriod <= 2) earlyMorningCount++;
    if (s.endPeriod >= 9) eveningCount++;

    const weekMask = weeksToMask(s.weeks);
    if (weekMask === 0) continue;
    const dayOffset = (s.dayOfWeek - 1) * 11;
    for (let p = s.startPeriod; p <= s.endPeriod; p++) {
      slots.push({
        cellIdx: dayOffset + (p - 1),
        weekMask,
      });
    }
  }

  const isFull =
    typeof c.capacity === 'number' &&
    c.capacity > 0 &&
    typeof c.selectedCount === 'number' &&
    c.selectedCount >= c.capacity
      ? 1
      : 0;

  const nonPreferredCampus =
    prefs.preferredCampus && c.campus && c.campus !== prefs.preferredCampus ? 1 : 0;

  let staticPenalty = 0;
  if (prefs.avoidEarlyMorning) staticPenalty += earlyMorningCount * 10;
  if (prefs.avoidEvening) staticPenalty += eveningCount * 8;
  if (prefs.avoidFullClasses) staticPenalty += isFull * 12;
  if (prefs.preferredCampus) staticPenalty += nonPreferredCampus * 6;

  return {
    idx,
    raw: c,
    slots,
    earlyMorningCount,
    eveningCount,
    isFull,
    dayMask,
    staticPenalty,
  };
}

function canPlace(grid: Int32Array, pc: PreparedClass): boolean {
  const slots = pc.slots;
  for (let i = 0; i < slots.length; i++) {
    const sl = slots[i];
    if ((grid[sl.cellIdx] & sl.weekMask) !== 0) return false;
  }
  return true;
}

function applyPlace(grid: Int32Array, pc: PreparedClass): void {
  const slots = pc.slots;
  for (let i = 0; i < slots.length; i++) {
    const sl = slots[i];
    grid[sl.cellIdx] |= sl.weekMask;
  }
}

function undoPlace(grid: Int32Array, pc: PreparedClass): void {
  const slots = pc.slots;
  for (let i = 0; i < slots.length; i++) {
    const sl = slots[i];
    grid[sl.cellIdx] &= ~sl.weekMask;
  }
}

/**
 * 智能无冲突排课求解器：
 * - 保留所有已锁定教学班
 * - 为每个待排课程组选择一个不冲突的教学班（组内自动按 teachingClassId 去重）
 * - 采用 MRV（可选班最少优先）+ 预计算跨校区惩罚矩阵 + 分支限界（Branch-and-Bound）剪枝
 * - 全程热路径零堆内存分配，并设置节点访问上限确保极端无解输入绝不卡死主线程
 */
export function solveSchedules(
  lockedClasses: CourseClass[],
  targetGroups: CourseGroup[],
  prefs: SchedulerPreferences,
): SchedulerResult {
  const maxResults = Math.max(1, Math.min(20, prefs.maxResults || 8));

  const unknownLocked = lockedClasses.find(c => c.sessions.length === 0);
  if (unknownLocked) {
    return {
      solutions: [],
      totalExplored: 0,
      truncated: false,
      unsolvableReason: `已锁定课程「${unknownLocked.courseName}」没有可解析的上课时间，无法验证无冲突。`,
    };
  }

  // 1. 先校验锁定课程内部是否存在时间冲突
  for (let i = 0; i < lockedClasses.length; i++) {
    for (let j = i + 1; j < lockedClasses.length; j++) {
      if (hasTimeConflict(lockedClasses[i], lockedClasses[j])) {
        return {
          solutions: [],
          totalExplored: 0,
          truncated: false,
          unsolvableReason: `已锁定课程「${lockedClasses[i].courseName}」与「${lockedClasses[j].courseName}」本身存在时间冲突，请先解锁或调整其中一门。`,
          conflictPairs: [
            {
              courseA: lockedClasses[i].courseName,
              courseB: lockedClasses[j].courseName,
            },
          ],
        };
      }
    }
  }

  const lockedKeys = new Set(lockedClasses.map((c) => c.courseKey));
  const filteredGroups = targetGroups.filter(
    (g) => !lockedKeys.has(g.courseKey),
  );

  const unknownGroup = filteredGroups.find(g => !g.classes.some(c => c.sessions.length > 0));
  if (unknownGroup) {
    return {
      solutions: [],
      totalExplored: 0,
      truncated: false,
      unsolvableReason: `「${unknownGroup.courseName}」没有上课时间已知的教学班，无法验证无冲突。`,
    };
  }

  // 初始化时间网格 (7天 x 11节) 与扁平 PreparedClass 索引池
  const grid = new Int32Array(7 * 11);
  const allPrepared: PreparedClass[] = [];

  const preparedLocked: PreparedClass[] = [];
  for (const lc of lockedClasses) {
    const pc = prepareClass(lc, allPrepared.length, prefs);
    allPrepared.push(pc);
    preparedLocked.push(pc);
    applyPlace(grid, pc);
  }

  // 组内按 teachingClassId 去重，并过滤掉与锁定课程直接冲突的候选教学班
  const preparedGroups = filteredGroups.map((g) => {
    const seenIds = new Set<string>();
    const candidates: PreparedClass[] = [];
    for (const cls of g.classes) {
      if (cls.sessions.length === 0 || seenIds.has(cls.teachingClassId)) continue;
      seenIds.add(cls.teachingClassId);
      const pc = prepareClass(cls, allPrepared.length, prefs);
      if (canPlace(grid, pc)) {
        allPrepared.push(pc);
        candidates.push(pc);
      }
    }
    return { group: g, candidates };
  });

  // 检查是否有课程所有教学班都与已锁定课程冲突
  const blockedByLocked = preparedGroups.find((pg) => pg.candidates.length === 0);
  if (blockedByLocked) {
    const conflictedWith = lockedClasses
      .filter((lc) =>
        blockedByLocked.group.classes.filter(c => c.sessions.length > 0).every((cand) => hasTimeConflict(cand, lc)),
      )
      .map((lc) => lc.courseName);

    return {
      solutions: [],
      totalExplored: 0,
      truncated: false,
      unsolvableReason:
        conflictedWith.length > 0
          ? `「${blockedByLocked.group.courseName}」的所有时间已知教学班均与已锁定课程（${conflictedWith.join('、')}）冲突。`
          : `「${blockedByLocked.group.courseName}」的所有时间已知教学班均与当前已锁定课程时间冲突。`,
      conflictPairs: conflictedWith.map((name) => ({
        courseA: blockedByLocked.group.courseName,
        courseB: name,
      })),
    };
  }

  // 预计算对称跨校区紧邻次数矩阵，热路径查表 O(1) 零分配
  const totalCount = allPrepared.length;
  const crossMatrix = new Uint8Array(totalCount * totalCount);
  for (let i = 0; i < totalCount; i++) {
    const ci = allPrepared[i].raw;
    const rowOffset = i * totalCount;
    for (let j = i + 1; j < totalCount; j++) {
      const cnt = countCrossCampusTransitions(ci, allPrepared[j].raw);
      if (cnt > 0) {
        const clamped = cnt > 255 ? 255 : cnt;
        crossMatrix[rowOffset + j] = clamped;
        crossMatrix[j * totalCount + i] = clamped;
      }
    }
  }

  // 计算已锁定集合的基准指标
  let baseStaticPenalty = 0;
  let baseEarly = 0;
  let baseEvening = 0;
  let baseFull = 0;
  let baseDayMask = 0;
  let baseCrossCount = 0;

  for (let i = 0; i < preparedLocked.length; i++) {
    const lc = preparedLocked[i];
    baseStaticPenalty += lc.staticPenalty;
    baseEarly += lc.earlyMorningCount;
    baseEvening += lc.eveningCount;
    baseFull += lc.isFull;
    baseDayMask |= lc.dayMask;
    for (let j = i + 1; j < preparedLocked.length; j++) {
      baseCrossCount += crossMatrix[lc.idx * totalCount + preparedLocked[j].idx];
    }
  }

  // MRV 排序：候选教学班越少的课程越先排，大幅剪枝
  preparedGroups.sort((a, b) => a.candidates.length - b.candidates.length);

  // 同组内按「静态惩罚 + 相对锁定课跨校区惩罚 + 新增天数惩罚」升序排列，令高质量解尽早收紧分支限界
  const crossWeight = prefs.minimizeCrossCampus ? 18 : 0;
  const compactWeight = prefs.preferCompactDays ? 5 : 0;

  for (const pg of preparedGroups) {
    pg.candidates.sort((a, b) => {
      let penA = a.staticPenalty + POPCOUNT_7[baseDayMask | a.dayMask] * compactWeight;
      let penB = b.staticPenalty + POPCOUNT_7[baseDayMask | b.dayMask] * compactWeight;
      if (crossWeight > 0) {
        for (let i = 0; i < preparedLocked.length; i++) {
          const lIdx = preparedLocked[i].idx;
          penA += crossMatrix[a.idx * totalCount + lIdx] * crossWeight;
          penB += crossMatrix[b.idx * totalCount + lIdx] * crossWeight;
        }
      }
      return penA - penB;
    });
  }

  type RankedSolution = Omit<SchedulerSolution, 'id'> & { prefixSig: string };
  const topSolutions: RankedSolution[] = [];
  const chosenPrepared: PreparedClass[] = [...preparedLocked];
  const seenSignatures = new Set<string>();
  const prefixCountAtMin = new Map<string, number>();
  const hasMultipleDepths = preparedGroups.length >= 2;
  let explored = 0;
  let visitedNodes = 0;
  let truncated = false;
  let minTopScore = -Infinity;
  let canDiversifyTies = false;

  function recomputeTieDiversityState(): void {
    prefixCountAtMin.clear();
    canDiversifyTies = false;
    if (!hasMultipleDepths || topSolutions.length < maxResults) return;
    minTopScore = topSolutions[maxResults - 1].score;
    for (let i = 0; i < topSolutions.length; i++) {
      const s = topSolutions[i];
      if (s.score === minTopScore) {
        const nextCnt = (prefixCountAtMin.get(s.prefixSig) ?? 0) + 1;
        prefixCountAtMin.set(s.prefixSig, nextCnt);
        if (nextCnt > 1) canDiversifyTies = true;
      }
    }
  }

  function buildCurrentPrefixSig(): string {
    if (!hasMultipleDepths) return '';
    // 剥离最深层（班数最多，如体育课），以高层课程（主修/核心课）组合作为多样性指纹
    const endIdx = chosenPrepared.length - 1;
    const parts: string[] = [];
    for (let i = preparedLocked.length; i < endIdx; i++) {
      parts.push(chosenPrepared[i].raw.teachingClassId);
    }
    return parts.join('|');
  }

  function insertTopSolution(sol: RankedSolution): void {
    // 若 Top-K 已满且新解与队尾同分，仅当其带来新的高层课程组合多样性时替换队尾重复前缀方案
    if (topSolutions.length >= maxResults && sol.score === minTopScore) {
      if (!canDiversifyTies || (prefixCountAtMin.get(sol.prefixSig) ?? 0) > 0) {
        return;
      }
      let victimIdx = -1;
      for (let i = topSolutions.length - 1; i >= 0; i--) {
        const cand = topSolutions[i];
        if (cand.score === minTopScore && (prefixCountAtMin.get(cand.prefixSig) ?? 0) > 1) {
          victimIdx = i;
          break;
        }
      }
      if (victimIdx < 0) return;
      topSolutions[victimIdx] = sol;
      recomputeTieDiversityState();
      return;
    }

    // 升序线性插入至降序队列，避免反复全量 Array.sort
    let pos = topSolutions.length;
    while (pos > 0 && topSolutions[pos - 1].score < sol.score) {
      pos--;
    }
    if (pos >= maxResults) return;
    topSolutions.splice(pos, 0, sol);
    if (topSolutions.length > maxResults) {
      topSolutions.pop();
    }
    if (topSolutions.length === maxResults) {
      minTopScore = topSolutions[maxResults - 1].score;
      recomputeTieDiversityState();
    }
  }

  function dfs(
    depth: number,
    curStaticPenalty: number,
    curCrossCount: number,
    curDayMask: number,
    curEarly: number,
    curEvening: number,
    curFull: number,
  ): void {
    visitedNodes++;
    if (explored >= DEFAULT_MAX_STATES || visitedNodes >= MAX_VISITED_NODES) {
      truncated = true;
      return;
    }

    if (depth === preparedGroups.length) {
      explored++;
      const totalPenalty =
        curStaticPenalty +
        curCrossCount * crossWeight +
        POPCOUNT_7[curDayMask] * compactWeight;
      const score = Math.round((100 - totalPenalty) * 10) / 10;

      if (topSolutions.length >= maxResults) {
        if (score < minTopScore) return;
        if (score === minTopScore && !canDiversifyTies) return;
      }

      const prefixSig = buildCurrentPrefixSig();
      if (
        topSolutions.length >= maxResults &&
        score === minTopScore &&
        (prefixCountAtMin.get(prefixSig) ?? 0) > 0
      ) {
        return;
      }

      const sig = chosenPrepared
        .map((p) => p.raw.teachingClassId)
        .sort()
        .join('|');
      if (seenSignatures.has(sig)) return;
      seenSignatures.add(sig);

      insertTopSolution({
        classes: chosenPrepared.map((p) => p.raw),
        score,
        prefixSig,
        metrics: {
          earlyMorningCount: curEarly,
          eveningCount: curEvening,
          crossCampusCount: curCrossCount,
          activeDays: POPCOUNT_7[curDayMask],
          fullClassCount: curFull,
        },
      });
      return;
    }

    const { candidates } = preparedGroups[depth];
    const isLeafDepth = depth === preparedGroups.length - 1;
    let leafTieAddedForPrefix = 0;

    for (let i = 0; i < candidates.length; i++) {
      if (explored >= DEFAULT_MAX_STATES || visitedNodes >= MAX_VISITED_NODES) {
        truncated = true;
        return;
      }
      const cand = candidates[i];
      if (!canPlace(grid, cand)) continue;

      let addedCross = 0;
      const candRow = cand.idx * totalCount;
      for (let k = 0; k < chosenPrepared.length; k++) {
        addedCross += crossMatrix[candRow + chosenPrepared[k].idx];
      }

      const nextStaticPenalty = curStaticPenalty + cand.staticPenalty;
      const nextCrossCount = curCrossCount + addedCross;
      const nextDayMask = curDayMask | cand.dayMask;

      // 分支限界（Branch-and-Bound）：全部扣分项单调非降，当前部分得分即子树严格上界；
      // 若同分仍可提升高层课程组合多样性则允许探索新前缀，一旦多样性饱和立即按 <= 剪枝。
      if (topSolutions.length >= maxResults) {
        const upperBoundPenalty =
          nextStaticPenalty +
          nextCrossCount * crossWeight +
          POPCOUNT_7[nextDayMask] * compactWeight;
        const upperBoundScore = Math.round((100 - upperBoundPenalty) * 10) / 10;
        if (upperBoundScore < minTopScore) {
          continue;
        }
        if (upperBoundScore === minTopScore) {
          if (!canDiversifyTies) continue;
          if (isLeafDepth && leafTieAddedForPrefix >= 1) continue;
        }
      }

      const beforeTopLen = topSolutions.length;
      applyPlace(grid, cand);
      chosenPrepared.push(cand);
      dfs(
        depth + 1,
        nextStaticPenalty,
        nextCrossCount,
        nextDayMask,
        curEarly + cand.earlyMorningCount,
        curEvening + cand.eveningCount,
        curFull + cand.isFull,
      );
      chosenPrepared.pop();
      undoPlace(grid, cand);

      if (isLeafDepth && topSolutions.length >= maxResults && beforeTopLen >= maxResults) {
        leafTieAddedForPrefix++;
      }
    }
  }

  dfs(0, baseStaticPenalty, baseCrossCount, baseDayMask, baseEarly, baseEvening, baseFull);

  if (topSolutions.length === 0) {
    // 诊断成对完全冲突的课程
    const conflictPairs: Array<{ courseA: string; courseB: string }> = [];
    for (let i = 0; i < preparedGroups.length; i++) {
      for (let j = i + 1; j < preparedGroups.length; j++) {
        const gA = preparedGroups[i];
        const gB = preparedGroups[j];
        let anyPairOk = false;
        for (const ca of gA.candidates) {
          for (const cb of gB.candidates) {
            if (!hasTimeConflict(ca.raw, cb.raw)) {
              anyPairOk = true;
              break;
            }
          }
          if (anyPairOk) break;
        }
        if (!anyPairOk) {
          conflictPairs.push({
            courseA: gA.group.courseName,
            courseB: gB.group.courseName,
          });
        }
      }
    }

    const reason =
      conflictPairs.length > 0
        ? `存在无法同时安排的课程组合：${conflictPairs
            .slice(0, 3)
            .map((p) => `「${p.courseA}」×「${p.courseB}」`)
            .join('、')}。`
        : '所选课程组合在整体时间上相互掣肘，无法同时无冲突排入（建议减少一门选修或跨选课后重试）。';

    return {
      solutions: [],
      totalExplored: explored,
      truncated,
      unsolvableReason: reason,
      conflictPairs,
    };
  }

  const solutions: SchedulerSolution[] = topSolutions.map(
    ({ classes, score, metrics }, idx) => ({
      id: `sol-${idx + 1}`,
      classes,
      score,
      metrics,
    }),
  );

  return {
    solutions,
    totalExplored: explored,
    truncated,
  };
}
