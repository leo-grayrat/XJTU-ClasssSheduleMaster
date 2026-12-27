import { describe, expect, it } from 'vitest';
import {
  extractCourseSchedule,
  formatWeeks,
  parseTeachingPlaceString,
  parseTeachingTimeList,
  parseWeekBinary,
  parseWeekString,
} from '../shared/scheduleParser';
import {
  analyzePlan,
  checkSessionOverlap,
  countCrossCampusTransitions,
  evaluateCandidateAgainstPlan,
  findCrossCampusWarnings,
  layoutDayScheduleBlocks,
} from '../shared/conflictEngine';
import { solveSchedules } from '../shared/autoScheduler';
import { exportToCourseGeniusConfig, exportToICS } from '../shared/exporters';
import { createDemoSnapshot } from '../shared/demoData';
import type { CourseClass, CourseGroup } from '../shared/types';

describe('scheduleParser', () => {
  it('parses standard, odd/even, and segmented Chinese week strings', () => {
    expect(parseWeekString('1-4周')).toEqual([1, 2, 3, 4]);
    expect(parseWeekString('1-7周(单)')).toEqual([1, 3, 5, 7]);
    expect(parseWeekString('2-8周(双)')).toEqual([2, 4, 6, 8]);
    expect(parseWeekString('1-3周,5-6周,第10周')).toEqual([1, 2, 3, 5, 6, 10]);
    expect(parseWeekBinary('101010')).toEqual([1, 3, 5]);
  });

  it('formats week arrays compactly including odd/even detection', () => {
    expect(formatWeeks([1, 2, 3, 4, 5, 6])).toBe('1-6周');
    expect(formatWeeks([1, 3, 5, 7, 9])).toBe('1-9周(单)');
    expect(formatWeeks([2, 4, 6, 8])).toBe('2-8周(双)');
    expect(formatWeeks([1, 2, 3, 6, 7])).toBe('1-3,6-7周');
    expect(formatWeeks([5])).toBe('第5周');
  });

  it('parses multi-segment XJTU teachingPlace strings without breaking internal week commas', () => {
    const raw =
      '1-8,10-16周 星期一 1-2节 中2-1200,1-15周(单) 星期四 第3-4节 主楼D-206; 2-16周(双) 星期日 9-11节 涵英楼5-2001';
    const sessions = parseTeachingPlaceString(raw);
    expect(sessions).toHaveLength(3);

    expect(sessions[0]).toMatchObject({
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      location: '中2-1200',
    });
    expect(sessions[0].weeks).not.toContain(9);
    expect(sessions[0].weeks).toContain(1);
    expect(sessions[0].weeks).toContain(16);

    expect(sessions[1]).toMatchObject({
      dayOfWeek: 4,
      startPeriod: 3,
      endPeriod: 4,
      weekText: '1-15周(单)',
      location: '主楼D-206',
    });

    expect(sessions[2]).toMatchObject({
      dayOfWeek: 7,
      startPeriod: 9,
      endPeriod: 11,
      weekText: '2-16周(双)',
      location: '涵英楼5-2001',
    });
  });

  it('parses structured teachingTimeList from publicCourse.do', () => {
    const sessions = parseTeachingTimeList([
      {
        weekName: '1-16周',
        dayOfWeek: '3',
        beginSection: '9',
        endSection: '10',
        teachingPlace: '宪梓堂音乐厅',
      },
      {
        weekBin: '01010101',
        dayOfWeek: '星期五',
        section: '5-6',
        classroomName: '中2-1200',
      },
    ]);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      dayOfWeek: 3,
      startPeriod: 9,
      endPeriod: 10,
      location: '宪梓堂音乐厅',
    });
    expect(sessions[1]).toMatchObject({
      dayOfWeek: 5,
      startPeriod: 5,
      endPeriod: 6,
      weeks: [2, 4, 6, 8],
      weekText: '2-8周(双)',
      location: '中2-1200',
    });
  });

  it('parses complex XJTU time/location edge cases without truncating weeks or corrupting rooms', () => {
    // 1) 多段重复 "周" 的周次串（原正则会截断并把 ",7-9周,11周" 塞进教室）
    const multiWeek = parseTeachingPlaceString('1-5周,7-9周,11周星期二1-2节A-214');
    expect(multiWeek).toHaveLength(1);
    expect(multiWeek[0]).toMatchObject({
      dayOfWeek: 2,
      startPeriod: 1,
      endPeriod: 2,
      weeks: [1, 2, 3, 4, 5, 7, 8, 9, 11],
      location: 'A-214',
    });

    // 2) 单双周多种写法 + 尾部单双周继承 + 分段混合单双周
    expect(parseWeekString('1-7,9-15周(单)')).toEqual([1, 3, 5, 7, 9, 11, 13, 15]);
    expect(parseWeekString('1-8周,9-15周(单)')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 13, 15]);
    expect(parseWeekString('1-8周 10-16周')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16]);
    expect(parseWeekString('单周')).toEqual([1, 3, 5, 7, 9, 11, 13, 15]);

    const parityVariants = parseTeachingPlaceString(
      '1-15周(单周) 星期一 第1～2节 中2-1200(多媒体); 2-16周双 星期三 第3,4节 兴庆校区 主楼A-101; 1-15(单)周 星期五 5-6节 双创楼-201',
    );
    expect(parityVariants).toHaveLength(3);
    expect(parityVariants[0]).toMatchObject({
      dayOfWeek: 1,
      startPeriod: 1,
      endPeriod: 2,
      weekText: '1-15周(单)',
      location: '中2-1200(多媒体)', // 保留教室自带的平衡括号，不削掉右括号
    });
    expect(parityVariants[1]).toMatchObject({
      dayOfWeek: 3,
      startPeriod: 3,
      endPeriod: 4,
      weekText: '2-16周(双)',
      location: '兴庆校区 主楼A-101',
    });
    expect(parityVariants[2]).toMatchObject({
      dayOfWeek: 5,
      startPeriod: 5,
      endPeriod: 6,
      weekText: '1-15周(单)',
      location: '双创楼-201', // 不误吞教室名的 "双" 字
    });

    // 3) 空格或 <br> 分隔的多时间段（无逗号）
    const spaceSep = parseTeachingPlaceString(
      '1-16周 星期一 第1节-第2节 兴庆校区 中2-1200 1-16周 星期三 第1节-第2节 兴庆校区 中2-1200',
    );
    expect(spaceSep).toHaveLength(2);
    expect(spaceSep[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 1, endPeriod: 2, location: '兴庆校区 中2-1200' });
    expect(spaceSep[1]).toMatchObject({ dayOfWeek: 3, startPeriod: 1, endPeriod: 2, location: '兴庆校区 中2-1200' });

    const brSep = parseTeachingPlaceString(
      '1-8周 星期二 3-4节 涵英楼5-2001<br/>9-16周 星期四 5-6节 涵英楼5-2001',
    );
    expect(brSep).toHaveLength(2);
    expect(brSep[0]).toMatchObject({ dayOfWeek: 2, startPeriod: 3, endPeriod: 4, weekText: '1-8周', location: '涵英楼5-2001' });
    expect(brSep[1]).toMatchObject({ dayOfWeek: 4, startPeriod: 5, endPeriod: 6, weekText: '9-16周', location: '涵英楼5-2001' });

    // 4) 任意语序：星期+周次+节次+地点 / 星期+节次+周次+地点 / 星期+节次+地点(周次) / 地点前置空格分隔
    const dayWeekPeriod = parseTeachingPlaceString('星期一 1-12周 3-4节 主楼B-103');
    expect(dayWeekPeriod).toHaveLength(1);
    expect(dayWeekPeriod[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 3, endPeriod: 4, weekText: '1-12周', location: '主楼B-103' });

    const dayPeriodWeek = parseTeachingPlaceString(
      '星期一 第1-2节(1-8周,中2-1200), 星期三 第3-4节 主楼D-206(9-16周)',
    );
    expect(dayPeriodWeek).toHaveLength(2);
    expect(dayPeriodWeek[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 1, endPeriod: 2, weekText: '1-8周', location: '中2-1200' });
    expect(dayPeriodWeek[1]).toMatchObject({ dayOfWeek: 3, startPeriod: 3, endPeriod: 4, weekText: '9-16周', location: '主楼D-206' });

    const spaceTrailingWeek = parseTeachingPlaceString(
      '星期一 1-2节 中2-1200(1-8周) 星期三 3-4节 主楼D-206(9-16周)',
    );
    expect(spaceTrailingWeek).toHaveLength(2);
    expect(spaceTrailingWeek[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 1, endPeriod: 2, weekText: '1-8周', location: '中2-1200' });
    expect(spaceTrailingWeek[1]).toMatchObject({ dayOfWeek: 3, startPeriod: 3, endPeriod: 4, weekText: '9-16周', location: '主楼D-206' });

    const prefixLocSpace = parseTeachingPlaceString(
      '兴庆校区 中2-1200 1-16周 星期一 1-2节 兴庆校区 主楼B-103 1-16周 星期三 3-4节',
    );
    expect(prefixLocSpace).toHaveLength(2);
    expect(prefixLocSpace[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 1, endPeriod: 2, location: '兴庆校区 中2-1200' });
    expect(prefixLocSpace[1]).toMatchObject({ dayOfWeek: 3, startPeriod: 3, endPeriod: 4, location: '兴庆校区 主楼B-103' });

    // 5) 多天简写 + 后续缺省周次继承 + 同时间同教室多段周次自动合并（如多教师接力授课）
    const multiDay = parseTeachingPlaceString('1-8周 星期一、星期三 1-2节 东1东-312');
    expect(multiDay).toHaveLength(2);
    expect(multiDay[0]).toMatchObject({ dayOfWeek: 1, weekText: '1-8周', location: '东1东-312' });
    expect(multiDay[1]).toMatchObject({ dayOfWeek: 3, weekText: '1-8周', location: '东1东-312' });

    const relayTeachers = parseTeachingPlaceString(
      '1-8周 星期二 5-6节 教二-100, 9-16周 星期二 5-6节 教二-100',
    );
    expect(relayTeachers).toHaveLength(1);
    expect(relayTeachers[0]).toMatchObject({
      dayOfWeek: 2,
      startPeriod: 5,
      endPeriod: 6,
      weekText: '1-16周',
      location: '教二-100',
    });

    // 6) 无教室的时间串不应泄漏进 teachingPlace；结构化列表缺教室应自动从 teachingPlace 回填
    const noRoom = extractCourseSchedule({ teachingPlace: '1-16周 星期五 7-8节' });
    expect(noRoom.sessions).toHaveLength(1);
    expect(noRoom.sessions[0].location).toBe('');
    expect(noRoom.teachingPlace).toBe('');

    const backfilled = extractCourseSchedule({
      teachingTimeList: [
        { weekName: '1-16周', dayOfWeek: '1', beginSection: '1', endSection: '2', teachingPlace: '' },
        { weekName: '1-16周', dayOfWeek: '3', beginSection: '3', endSection: '4', teachingPlace: '' },
      ],
      teachingPlace: '1-16周 星期一 1-2节 中2-1200, 1-16周 星期三 3-4节 主楼B-103',
    });
    expect(backfilled.sessions).toHaveLength(2);
    expect(backfilled.sessions[0].location).toBe('中2-1200');
    expect(backfilled.sessions[1].location).toBe('主楼B-103');
    expect(backfilled.teachingPlace).toBe('中2-1200, 主楼B-103');
  });

  it('stays strictly linear O(N) on pathological unclosed period/week strings (no ReDoS) while keeping valid multi-period syntax', () => {
    // 确认合法多段节次写法仍完整兼容
    const validMulti = parseTeachingPlaceString('1-16周 星期一 1-2节,3-4节 中2-1200; 1-16周 星期二 第5节-第6节 主楼A-101; 1-16周 星期三 第1,2,3节 东1-101');
    expect(validMulti).toHaveLength(4);
    expect(validMulti[0]).toMatchObject({ dayOfWeek: 1, startPeriod: 1, endPeriod: 2, location: '中2-1200' });
    expect(validMulti[1]).toMatchObject({ dayOfWeek: 1, startPeriod: 3, endPeriod: 4, location: '中2-1200' });
    expect(validMulti[2]).toMatchObject({ dayOfWeek: 2, startPeriod: 5, endPeriod: 6, location: '主楼A-101' });
    expect(validMulti[3]).toMatchObject({ dayOfWeek: 3, startPeriod: 1, endPeriod: 3, location: '东1-101' });

    // 病态未闭合括号重复串（修复前 n=30 即超 106ms、n=45 超 7 分钟），修复后应为毫秒级线性完成
    const redosPayload = `星期一 (${'1节,'.repeat(60)}X`;
    const t0 = performance.now();
    parseTeachingPlaceString(redosPayload);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(30);

    // 超长恶意串入口截断保护
    const hugePayload = `1-16周 星期一 1-2节 ${'A'.repeat(20_000)}`;
    const t1 = performance.now();
    const res = parseTeachingPlaceString(hugePayload);
    expect(performance.now() - t1).toBeLessThan(30);
    expect(res).toHaveLength(1);
  });
});

describe('conflictEngine', () => {
  const demo = createDemoSnapshot();
  const byId = new Map(demo.courses.map((c) => [c.teachingClassId, c]));

  it('allows odd/even and split-half-semester courses on the same day & period with zero conflict', () => {
    // 计算机网络01: 单周周四3-4节; 数据库系统01: 双周周四3-4节 -> 错峰无冲突!
    const net = byId.get('202520262COMP302101')!;
    const db = byId.get('202520262COMP303501')!;
    const analysis = analyzePlan([net, db]);
    expect(analysis.conflicts).toHaveLength(0);

    // 分布式02: 1-8周 二/四 9-10节; 嵌入式FPGA01: 9-16周 二/四 9-10节 -> 前后半学期无冲突!
    const dist = byId.get('202520262COMP412502')!;
    const fpga = byId.get('202520262EELC322701')!;
    expect(analyzePlan([dist, fpga]).conflicts).toHaveLength(0);
  });

  it('detects exact overlapping weeks & periods for conflicting classes', () => {
    // 操作系统03: 周二/四 5-6节 1-16周; 量子计算01: 周二 5-6节 1-16周
    const os3 = byId.get('202520262COMP301203')!;
    const qc = byId.get('202520262PHYS320801')!;
    const analysis = analyzePlan([os3, qc]);
    expect(analysis.conflicts).toHaveLength(1);
    expect(analysis.conflicts[0].dayOfWeek).toBe(2);
    expect(analysis.conflicts[0].overlapPeriods).toEqual([5, 6]);
    expect(analysis.conflicts[0].overlapWeeks).toHaveLength(16);
  });

  it('detects adjacent cross-campus transitions with severity', () => {
    // 计算机网络01: 周一 5-6节 兴庆校区; 深度学习02: 周一 7-8节 创新港校区 (紧邻半天跨校区 -> high)
    const net = byId.get('202520262COMP302101')!;
    const dlPort = byId.get('202520262COMP411802')!;
    const warnings = findCrossCampusWarnings(net, dlPort);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0].severity).toBe('high');
    expect(warnings[0].campusA).toBe('兴庆校区');
    expect(warnings[0].campusB).toBe('创新港校区');
  });

  it('ignores same-course sibling when evaluating switch candidate', () => {
    const os1 = byId.get('202520262COMP301201')!;
    const os2 = byId.get('202520262COMP301202')!;
    const res = evaluateCandidateAgainstPlan(os2, [os1], true);
    expect(res.isSelected).toBe(false);
    expect(res.sameCourseSelectedId).toBe(os1.teachingClassId);
    expect(res.conflictsWith).toHaveLength(0);
  });

  it('checkSessionOverlap returns null for disjoint weeks', () => {
    const ov = checkSessionOverlap(
      { dayOfWeek: 1, startPeriod: 1, endPeriod: 2, weeks: [1, 2, 3, 4], weekText: '1-4周', location: '' },
      { dayOfWeek: 1, startPeriod: 1, endPeriod: 2, weeks: [5, 6, 7, 8], weekText: '5-8周', location: '' },
    );
    expect(ov).toBeNull();
  });

  it('countCrossCampusTransitions matches findCrossCampusWarnings length with zero allocation', () => {
    const net = byId.get('202520262COMP302101')!;
    const dlPort = byId.get('202520262COMP411802')!;
    expect(countCrossCampusTransitions(net, dlPort)).toBe(
      findCrossCampusWarnings(net, dlPort).length,
    );
  });

  it('layoutDayScheduleBlocks assigns uniform cluster totalCols to prevent chain-overlap collisions', () => {
    const laid = layoutDayScheduleBlocks([
      { id: 'A', startPeriod: 1, endPeriod: 2 },
      { id: 'B', startPeriod: 2, endPeriod: 3 },
      { id: 'C', startPeriod: 3, endPeriod: 4 },
      { id: 'D', startPeriod: 3, endPeriod: 4 },
      { id: 'E', startPeriod: 7, endPeriod: 8 },
    ]);

    const byKey = new Map(laid.map((x) => [x.id, x]));
    // A/B/C/D 构成连通重叠簇，统一按 3 列切分，确保 A 与 B 绝不横向遮挡
    for (const k of ['A', 'B', 'C', 'D']) {
      expect(byKey.get(k)!.totalCols).toBe(3);
    }
    expect(byKey.get('A')!.col).not.toBe(byKey.get('B')!.col);
    // 独立时段 E 占满整列
    expect(byKey.get('E')!.totalCols).toBe(1);
    expect(byKey.get('E')!.col).toBe(0);
  });
});

describe('autoScheduler', () => {
  const demo = createDemoSnapshot();
  const groupsMap = new Map<string, CourseGroup>();
  for (const c of demo.courses) {
    const g = groupsMap.get(c.courseKey);
    if (g) g.classes.push(c);
    else {
      groupsMap.set(c.courseKey, {
        courseKey: c.courseKey,
        courseNumber: c.courseNumber,
        courseName: c.courseName,
        credit: c.credit,
        classType: c.classType,
        courseTypeName: c.courseTypeName,
        courseNature: c.courseNature ?? 'unknown',
        departmentName: c.departmentName || '',
        classes: [c],
      });
    }
  }

  it('does not claim unknown-time classes are conflict-free', () => {
    const group = groupsMap.get('COMP3012::NO')!;
    const known = group.classes[0];
    const unknown = { ...known, teachingClassId: 'unknown-time', sessions: [] };
    const prefs = {
      avoidEarlyMorning: false, avoidEvening: false, minimizeCrossCampus: false,
      preferCompactDays: false, avoidFullClasses: false, maxResults: 3,
    };
    const mixed = solveSchedules([], [{ ...group, classes: [unknown, known] }], prefs);
    expect(mixed.solutions.length).toBeGreaterThan(0);
    expect(mixed.solutions.every(s => s.classes.every(c => c.teachingClassId !== 'unknown-time'))).toBe(true);
    const allUnknown = solveSchedules([], [{ ...group, classes: [unknown] }], prefs);
    expect(allUnknown.solutions).toHaveLength(0);
    expect(allUnknown.unsolvableReason).toContain('无法验证无冲突');
    const lockedUnknown = solveSchedules([unknown], [], prefs);
    expect(lockedUnknown.solutions).toHaveLength(0);
    expect(lockedUnknown.unsolvableReason).toContain('无法验证无冲突');
  });

  it('finds conflict-free schedules ranked by user preferences', () => {
    const targetGroups = [
      groupsMap.get('COMP3012::NO')!,
      groupsMap.get('COMP3021::NO')!,
      groupsMap.get('COMP3035::NO')!,
      groupsMap.get('MATH2041::NO')!,
      groupsMap.get('PE1004::TYKC')!,
    ];

    const res = solveSchedules([], targetGroups, {
      avoidEarlyMorning: true,
      avoidEvening: true,
      minimizeCrossCampus: true,
      preferCompactDays: true,
      avoidFullClasses: false,
      maxResults: 5,
    });

    expect(res.solutions.length).toBeGreaterThan(0);
    // 验证每个解都严格无冲突
    for (const sol of res.solutions) {
      expect(sol.classes).toHaveLength(5);
      expect(analyzePlan(sol.classes).conflicts).toHaveLength(0);
    }
    // 验证按评分降序排列
    for (let i = 1; i < res.solutions.length; i++) {
      expect(res.solutions[i - 1].score).toBeGreaterThanOrEqual(res.solutions[i].score);
    }
  });

  it('diagnoses unsolvable conflict pairs clearly', () => {
    const makeSingle = (id: string, name: string): CourseGroup => {
      const cls: CourseClass = {
        teachingClassId: id,
        courseNumber: id,
        courseKey: `${id}::NO`,
        courseName: name,
        teacherName: 'T',
        credit: 2,
        classType: 'FAWKC',
        courseTypeName: '跨选',
        campus: '1',
        campusName: '兴庆校区',
        teachingPlace: '主楼A-101',
        classTime: '1-16周 周一 1-2节',
        sessions: [
          {
            dayOfWeek: 1,
            startPeriod: 1,
            endPeriod: 2,
            weeks: [1, 2, 3, 4],
            weekText: '1-4周',
            location: '主楼A-101',
          },
        ],
      };
      return {
        courseKey: cls.courseKey,
        courseNumber: id,
        courseName: name,
        credit: 2,
        classType: 'FAWKC',
        courseTypeName: '跨选',
        courseNature: 'cross_elective',
        departmentName: '',
        classes: [cls],
      };
    };

    const res = solveSchedules(
      [],
      [makeSingle('C1', '冲突课甲'), makeSingle('C2', '冲突课乙')],
      {
        avoidEarlyMorning: true,
        avoidEvening: false,
        minimizeCrossCampus: true,
        preferCompactDays: false,
        avoidFullClasses: false,
        maxResults: 5,
      },
    );
    expect(res.solutions).toHaveLength(0);
    expect(res.conflictPairs).toEqual([{ courseA: '冲突课甲', courseB: '冲突课乙' }]);
  });

  it('deduplicates repeated teachingClassId and solves high-branching schedules rapidly via branch-and-bound', () => {
    const makeGroup = (idx: number): CourseGroup => {
      const classes: CourseClass[] = [];
      for (let s = 0; s < 4; s++) {
        const day = ((idx + s) % 5) + 1;
        const slot = (Math.floor(idx / 2) + s * 2) % 5;
        const start = slot * 2 + 1;
        classes.push({
          teachingClassId: `BENCH-C${idx}-S${s}`,
          courseNumber: `BENCH${idx}`,
          courseKey: `BENCH${idx}::NO`,
          courseName: `基准课${idx}`,
          teacherName: `教师${s}`,
          credit: 2,
          classType: 'FANKC',
          courseTypeName: '专业选修',
          campus: s % 2 === 0 ? '1' : '3',
          campusName: s % 2 === 0 ? '兴庆校区' : '创新港校区',
          teachingPlace: '主楼A-101',
          classTime: `1-16周 周${day} ${start}-${start + 1}节`,
          sessions: [
            {
              dayOfWeek: day,
              startPeriod: start,
              endPeriod: Math.min(11, start + 1),
              weeks: [1, 2, 3, 4, 5, 6, 7, 8],
              weekText: '1-8周',
              location: '主楼A-101',
            },
          ],
        });
      }
      // 故意塞入重复教学班检验去重
      classes.push(classes[0]);
      return {
        courseKey: `BENCH${idx}::NO`,
        courseNumber: `BENCH${idx}`,
        courseName: `基准课${idx}`,
        credit: 2,
        classType: 'FANKC',
        courseTypeName: '专业选修',
        courseNature: 'major_elective',
        departmentName: '',
        classes,
      };
    };

    const groups = Array.from({ length: 10 }, (_, i) => makeGroup(i));
    const t0 = performance.now();
    const res = solveSchedules([], groups, {
      avoidEarlyMorning: true,
      avoidEvening: true,
      minimizeCrossCampus: true,
      preferCompactDays: true,
      avoidFullClasses: false,
      maxResults: 6,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(200);
    expect(res.solutions.length).toBeGreaterThan(0);
    // 验证方案唯一且降序
    const sigs = new Set(
      res.solutions.map((s) => s.classes.map((c) => c.teachingClassId).sort().join(',')),
    );
    expect(sigs.size).toBe(res.solutions.length);
    for (let i = 1; i < res.solutions.length; i++) {
      expect(res.solutions[i - 1].score).toBeGreaterThanOrEqual(res.solutions[i].score);
    }
  });

  it('preserves high-level course diversity among tied optimal solutions instead of only varying the leaf PE class', () => {
    // 4 个不冲突且同为满分的主修班 + 10 个不冲突且同为满分的体育班
    const majorClasses: CourseClass[] = Array.from({ length: 4 }, (_, i) => ({
      teachingClassId: `MAJOR-${i + 1}`,
      courseNumber: 'COMP1001',
      courseKey: 'COMP1001::NO',
      courseName: '数据结构',
      teacherName: `主修师${i + 1}`,
      credit: 3,
      classType: 'TJKC',
      courseTypeName: '专业必修',
      campus: '1',
      campusName: '兴庆校区',
      teachingPlace: '中2-1200',
      classTime: `1-16周 周${i + 1} 3-4节`,
      sessions: [
        { dayOfWeek: i + 1, startPeriod: 3, endPeriod: 4, weeks: [1, 2, 3, 4], weekText: '1-4周', location: '中2-1200' },
      ],
    }));
    const peClasses: CourseClass[] = Array.from({ length: 10 }, (_, i) => ({
      teachingClassId: `PE-${i + 1}`,
      courseNumber: 'PHED109050',
      courseKey: 'PHED109050::TYKC',
      courseName: `体育-1-项目${i + 1}`,
      teacherName: `体育师${i + 1}`,
      credit: 0.5,
      classType: 'TYKC',
      courseTypeName: '公共体育必修',
      campus: '1',
      campusName: '兴庆校区',
      teachingPlace: '体育馆',
      classTime: '1-16周 周五 5-6节',
      sessions: [
        { dayOfWeek: 5, startPeriod: 5, endPeriod: 6, weeks: [1, 2, 3, 4], weekText: '1-4周', location: '体育馆' },
      ],
    }));

    const res = solveSchedules(
      [],
      [
        {
          courseKey: 'COMP1001::NO',
          courseNumber: 'COMP1001',
          courseName: '数据结构',
          credit: 3,
          classType: 'TJKC',
          courseTypeName: '专业必修',
          courseNature: 'major_required',
          departmentName: '',
          classes: majorClasses,
        },
        {
          courseKey: 'PHED109050::TYKC',
          courseNumber: 'PHED109050',
          courseName: '体育1',
          credit: 0.5,
          classType: 'TYKC',
          courseTypeName: '公共体育必修',
          courseNature: 'public_required',
          departmentName: '',
          classes: peClasses,
        },
      ],
      {
        avoidEarlyMorning: true,
        avoidEvening: true,
        minimizeCrossCampus: true,
        preferCompactDays: false,
        avoidFullClasses: false,
        maxResults: 4,
      },
    );

    expect(res.solutions).toHaveLength(4);
    const distinctMajors = new Set(
      res.solutions.map((s) => s.classes.find((c) => c.courseKey === 'COMP1001::NO')?.teachingClassId),
    );
    expect(distinctMajors.size).toBe(4);
  });
});

describe('exporters', () => {
  const demo = createDemoSnapshot();
  const map = new Map(demo.courses.map((c) => [c.teachingClassId, c]));

  it('exports valid RFC 5545 ICS calendar with VTIMEZONE, standalone CR escaping, and 75-octet UTF-8 line folding', () => {
    const db = map.get('202520262COMP303501')!;
    const ics = exportToICS('主选方案 A', [db], '2026-03-02', 'winter');
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('BEGIN:VTIMEZONE');
    expect(ics).toContain('TZID:Asia/Shanghai');
    expect(ics).toContain('END:VCALENDAR');
    expect(ics).toContain('SUMMARY:数据库系统');
    // 周三 5-6节 (14:00 - 15:50), 第1周周三 = 2026-03-04
    expect(ics).toContain('DTSTART;TZID=Asia/Shanghai:20260304T140000');
    expect(ics).toContain('DTEND;TZID=Asia/Shanghai:20260304T155000');

    // 验证独立 \r 回车符不会注入原始属性行，且长中文行按 <= 75 UTF-8 字节安全折叠
    const longCourse: CourseClass = {
      ...db,
      courseName: '计算机系统结构与超大规模分布式人工智能工程实践课程设计专题\rBEGIN:VALARM\rTRIGGER:-PT5M',
    };
    const safeIcs = exportToICS('方案\rINJECT', [longCourse], '2026-03-02', 'winter');
    expect(safeIcs).not.toMatch(/\r(?!\n)/);
    expect(safeIcs).not.toContain('\r\nBEGIN:VALARM');
    const encoder = new TextEncoder();
    for (const line of safeIcs.split('\r\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
    }
  });

  it('exports XJTU-Course-Genius compatible config.json with auto-computed delcourses', () => {
    const preOs1 = map.get('202520262COMP301201')!;
    const os2 = map.get('202520262COMP301202')!;
    const cfg = exportToCourseGeniusConfig(
      [{ teachingClassId: os2.teachingClassId, volunteerRank: '1' }],
      map,
      [preOs1],
    );
    expect(cfg.course).toHaveLength(1);
    expect(cfg.course[0][0]).toBe(os2.teachingClassId);
    expect(cfg.course[0][4]).toBe('TJKC');
    expect(cfg.course[0][6]).toBe('1');
    // 同门课的预置班应自动出现在 delcourses 中
    expect(cfg.delcourses[0]).toContain(preOs1.teachingClassId);
  });
});
