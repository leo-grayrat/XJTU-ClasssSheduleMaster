import { useRef, useState } from 'react';
import {
  Calendar,
  Download,
  FileJson,
  GitMerge,
  ImageDown,
  Rocket,
  RotateCcw,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import type {
  CatalogSnapshot,
  CourseClass,
  SchedulePlan,
  SeasonSchedule,
} from '@shared/types';
import {
  exportToCourseGeniusConfig,
  exportToICS,
  sanitizeFilename,
  sanitizeSnapshotForSharing,
  validateCatalogSnapshot,
} from '@shared/exporters';
import { sanitizeWorkspaceData, type PersistedWorkspace } from '../lib/storage';

const MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB 安全上限

interface ImportExportModalProps {
  open: boolean;
  workspace: PersistedWorkspace;
  activePlan: SchedulePlan;
  activeClasses: CourseClass[];
  courseMap: Map<string, CourseClass>;
  onClose: () => void;
  onExportPng: () => void;
  onUpdateTermStartMonday: (date: string) => void;
  onImportSnapshot: (snapshot: CatalogSnapshot) => void;
  onMergeCrossSnapshot: (snapshot: CatalogSnapshot) => void;
  onImportWorkspace: (ws: PersistedWorkspace) => void;
  onResetToDemo: () => void;
}

function downloadTextFile(filename: string, content: string, mime = 'application/json') {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // 延迟释放 Object URL，避免 Safari / Firefox 或大体积存档尚未开始读取 Blob 时提前失效
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function ImportExportModal({
  open,
  workspace,
  activePlan,
  activeClasses,
  courseMap,
  onClose,
  onExportPng,
  onUpdateTermStartMonday,
  onImportSnapshot,
  onMergeCrossSnapshot,
  onImportWorkspace,
  onResetToDemo,
}: ImportExportModalProps) {
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [anonymizeSnapshot, setAnonymizeSnapshot] = useState(true);
  const [anonymizeWorkspace, setAnonymizeWorkspace] = useState(false);
  const snapshotInputRef = useRef<HTMLInputElement>(null);
  const mergeCrossInputRef = useRef<HTMLInputElement>(null);
  const workspaceInputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const preselectedClasses = workspace.catalog.selectedIds
    .map((id) => courseMap.get(id))
    .filter((c): c is CourseClass => Boolean(c));

  const handleExportICS = () => {
    const ics = exportToICS(
      activePlan.name,
      activeClasses,
      workspace.termStartMonday,
      workspace.season as SeasonSchedule,
    );
    const fname = `${sanitizeFilename(activePlan.name, 'schedule')}.ics`;
    downloadTextFile(fname, ics, 'text/calendar');
    setFeedback({ type: 'ok', text: `已导出「${fname}」，可直接导入系统日历或 WakeUp 课程表` });
  };

  const handleExportCourseGenius = () => {
    const cfg = exportToCourseGeniusConfig(
      activePlan.selections,
      courseMap,
      preselectedClasses,
    );
    downloadTextFile('config.json', JSON.stringify(cfg, null, 2));
    setFeedback({
      type: 'ok',
      text: `已导出 XJTU-Course-Genius 兼容配置（${cfg.course.length} 门待选课，已自动计算需退冲突课）`,
    });
  };

  const handleExportSnapshot = () => {
    const payload = anonymizeSnapshot
      ? sanitizeSnapshotForSharing(workspace.catalog)
      : workspace.catalog;
    const fname = `xjtu-catalog-${sanitizeFilename(workspace.catalog.batchCode || 'snapshot')}.json`;
    downloadTextFile(fname, JSON.stringify(payload, null, 2));
    setFeedback({
      type: 'ok',
      text: anonymizeSnapshot
        ? `已脱敏导出离线课程池快照（共 ${payload.courses.length} 个教学班，已隐藏学号与个人已选）`
        : `已导出离线课程池快照（共 ${payload.courses.length} 个教学班）`,
    });
  };

  const handleExportWorkspace = () => {
    const payload: PersistedWorkspace = anonymizeWorkspace
      ? {
          ...workspace,
          catalog: sanitizeSnapshotForSharing(workspace.catalog),
        }
      : workspace;
    downloadTextFile(
      `xjtu-schedule-backup-${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(payload, null, 2),
    );
    setFeedback({
      type: 'ok',
      text: anonymizeWorkspace
        ? '已脱敏导出完整工作区存档（已隐藏学号、系统预选与个人行政班指纹，保留全部多套方案与培养计划）'
        : '已导出完整工作区存档（含所有多套模拟方案、跨选候选与培养计划）',
    });
  };

  const readJsonFileSafely = async (file: File): Promise<unknown> => {
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      throw new Error('导入文件过大（超过 20MB 安全限制）');
    }
    const text = await file.text();
    return JSON.parse(text);
  };

  const handleReadSnapshot = async (
    e: React.ChangeEvent<HTMLInputElement>,
    mode: 'replace' | 'merge-cross',
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = await readJsonFileSafely(file);
      const snapshot = validateCatalogSnapshot(parsed);
      if (mode === 'merge-cross') {
        onMergeCrossSnapshot(snapshot);
        setFeedback({
          type: 'ok',
          text: `已将快照「${snapshot.termLabel}」中的课程合并为跨选候选（不影响本专业原目录与已排课表）`,
        });
      } else {
        onImportSnapshot(snapshot);
        setFeedback({
          type: 'ok',
          text: `成功导入课程快照「${snapshot.termLabel}」（共 ${snapshot.courses.length} 个教学班）`,
        });
      }
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : '导入快照失败',
      });
    } finally {
      e.target.value = '';
    }
  };

  const handleReadWorkspace = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = await readJsonFileSafely(file);
      const safeWs = sanitizeWorkspaceData(parsed);
      onImportWorkspace(safeWs);
      setFeedback({ type: 'ok', text: `成功恢复工作区备份（包含 ${safeWs.plans.length} 套方案）` });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : '导入工作区备份失败',
      });
    } finally {
      e.target.value = '';
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-900">导入与导出中心</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              导出高清课表图 / 系统日历 / 抢课配置，或保存与合并离线课程快照
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
          {feedback && (
            <div
              className={`px-3.5 py-2.5 rounded-xl text-xs border ${
                feedback.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-rose-50 border-rose-200 text-rose-700'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* 课表导出 */}
          <div className="space-y-2">
            <div className="text-xs font-bold text-slate-700">当前方案导出（{activePlan.name}）</div>
            <div className="grid sm:grid-cols-2 gap-2.5">
              <button
                onClick={onExportPng}
                className="p-3.5 rounded-xl border border-slate-200 hover:border-blue-400 hover:bg-blue-50/40 text-left transition cursor-pointer"
              >
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900">
                  <ImageDown className="w-4 h-4 text-blue-600" />
                  <span>导出高清课表 PNG</span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  2x Retina 分辨率，含作息时间、周次与分类图例
                </p>
              </button>

              <button
                onClick={handleExportCourseGenius}
                className="p-3.5 rounded-xl border border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/40 text-left transition cursor-pointer"
              >
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900">
                  <Rocket className="w-4 h-4 text-indigo-600" />
                  <span>导出 Course-Genius 配置</span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  兼容 XJTU-Course-Genius 的 config.json，自动填入志愿与冲突退课列表
                </p>
              </button>
            </div>

            {/* ICS 日历导出（带开学周一配置） */}
            <div className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/60 flex items-center justify-between gap-3 flex-wrap">
              <div>
                <div className="flex items-center gap-2 text-xs font-bold text-slate-900">
                  <Calendar className="w-4 h-4 text-emerald-600" />
                  <span>导出标准日历 (.ics)</span>
                </div>
                <div className="flex items-center gap-2 mt-1.5 text-[11px] text-slate-600">
                  <span>第 1 周周一日期：</span>
                  <input
                    type="date"
                    value={workspace.termStartMonday}
                    onChange={(e) => onUpdateTermStartMonday(e.target.value)}
                    className="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-xs outline-none"
                  />
                </div>
              </div>
              <button
                onClick={handleExportICS}
                className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer"
              >
                下载 .ics
              </button>
            </div>
          </div>

          {/* 离线课程快照与跨专业拼课合并 */}
          <div className="space-y-2 pt-2 border-t border-slate-100">
            <div className="text-xs font-bold text-slate-700">离线课程池快照 & 跨专业快照拼课</div>
            <div className="grid sm:grid-cols-2 gap-2.5">
              <div className="p-3.5 rounded-xl border border-slate-200 space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                  <FileJson className="w-4 h-4 text-amber-600" />
                  <span>课程池快照 JSON</span>
                </div>
                <p className="text-[11px] text-slate-500">
                  保存课表快照离线排课，或将其他专业同学的快照「合并为跨选候选」
                </p>
                <label className="flex items-center gap-1.5 text-[11px] text-emerald-800 bg-emerald-50/70 px-2 py-1 rounded-md border border-emerald-200/70 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={anonymizeSnapshot}
                    onChange={(e) => setAnonymizeSnapshot(e.target.checked)}
                    className="rounded border-emerald-300 text-emerald-600"
                  />
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>导出脱敏（隐藏学号与个人已选）</span>
                </label>
                <div className="flex gap-1.5">
                  <button
                    onClick={handleExportSnapshot}
                    className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    导出
                  </button>
                  <button
                    onClick={() => snapshotInputRef.current?.click()}
                    className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-xs font-semibold text-blue-700 cursor-pointer"
                    title="用新快照替换当前主目录"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    导入替换
                  </button>
                </div>
                <button
                  onClick={() => mergeCrossInputRef.current?.click()}
                  className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-xs font-semibold text-amber-800 cursor-pointer"
                  title="把其他专业同学分享的快照课程追加到方案外跨选池，不覆盖你的本专业课表"
                >
                  <GitMerge className="w-3.5 h-3.5" />
                  <span>合并同学快照为跨选候选</span>
                </button>
                <input
                  ref={snapshotInputRef}
                  type="file"
                  accept=".json"
                  className="hidden"
                  onChange={(e) => void handleReadSnapshot(e, 'replace')}
                />
                <input
                  ref={mergeCrossInputRef}
                  type="file"
                  accept=".json"
                  className="hidden"
                  onChange={(e) => void handleReadSnapshot(e, 'merge-cross')}
                />
              </div>

              <div className="p-3.5 rounded-xl border border-slate-200 space-y-2 flex flex-col justify-between">
                <div className="space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <FileJson className="w-4 h-4 text-blue-600" />
                    <span>完整规划存档</span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    包含全部多套模拟方案、志愿标注、教务跨选候选、手动性质标注与培养计划清单
                  </p>
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-700 bg-slate-50 px-2 py-1 rounded-md border border-slate-200/80 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={anonymizeWorkspace}
                      onChange={(e) => setAnonymizeWorkspace(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600"
                    />
                    <ShieldCheck className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <span>备份时隐藏学号（外发分享时勾选）</span>
                  </label>
                </div>
                <div className="flex gap-2 pt-2">
                  <button
                    onClick={handleExportWorkspace}
                    className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    备份存档
                  </button>
                  <button
                    onClick={() => workspaceInputRef.current?.click()}
                    className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-xs font-semibold text-blue-700 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    恢复存档
                  </button>
                  <input
                    ref={workspaceInputRef}
                    type="file"
                    accept=".json"
                    className="hidden"
                    onChange={(e) => void handleReadWorkspace(e)}
                  />
                </div>
              </div>
            </div>
          </div>

          {/* 恢复演示数据 */}
          <div className="pt-2 border-t border-slate-100 flex items-center justify-between">
            <span className="text-xs text-slate-500">需要重新体验默认示例数据？</span>
            <button
              onClick={() => {
                onResetToDemo();
                setFeedback({ type: 'ok', text: '已重置为内置西交选课演示数据集' });
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-rose-700 hover:bg-rose-50 border border-slate-200 transition cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重置为演示数据</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
