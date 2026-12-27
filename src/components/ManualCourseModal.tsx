import { ModalDialog } from './ModalDialog';
import { useState } from 'react';
import { Plus, Trash2, X } from 'lucide-react';
import type { CampusInfo, CourseClass, CourseNature, CoursePoolType } from '@shared/types';
import { COURSE_NATURE_META } from '@shared/types';
import {
  DAY_LABELS,
  formatLocationsSummary,
  formatSessionsSummary,
  formatWeeks,
  parseWeekString,
} from '@shared/scheduleParser';

interface ManualCourseModalProps {
  open: boolean;
  campuses: CampusInfo[];
  onClose: () => void;
  onAddManualCourse: (cls: CourseClass, addToPlan: boolean) => void;
}

interface SessionDraft {
  dayOfWeek: number;
  startPeriod: number;
  endPeriod: number;
  weekInput: string;
  location: string;
}

export function ManualCourseModal({
  open,
  campuses,
  onClose,
  onAddManualCourse,
}: ManualCourseModalProps) {
  const [courseName, setCourseName] = useState('');
  const [courseNumber, setCourseNumber] = useState('');
  const [teacherName, setTeacherName] = useState('');
  const [credit, setCredit] = useState('2.0');
  const [classType, setClassType] = useState<CoursePoolType>('MANUAL');
  const [courseNature, setCourseNature] = useState<CourseNature>('cross_elective');
  const [campus, setCampus] = useState(campuses[0]?.code || '1');
  const [addToPlan, setAddToPlan] = useState(true);
  const [sessions, setSessions] = useState<SessionDraft[]>([
    { dayOfWeek: 1, startPeriod: 3, endPeriod: 4, weekInput: '1-16周', location: '中2-1200' },
  ]);

  if (!open) return null;

  const updateSession = (idx: number, patch: Partial<SessionDraft>) => {
    setSessions((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!courseName.trim()) return;

    const parsedSessions = sessions.map((s) => {
      const weeks = parseWeekString(s.weekInput);
      const startP = Math.max(1, Math.min(11, s.startPeriod));
      const endP = Math.max(startP, Math.min(11, s.endPeriod));
      return {
        dayOfWeek: s.dayOfWeek,
        startPeriod: startP,
        endPeriod: endP,
        weeks,
        weekText: formatWeeks(weeks),
        location: s.location.trim(),
      };
    });

    const campusObj = campuses.find((c) => c.code === campus);
    const id = `MANUAL-${Date.now()}`;
    const num = courseNumber.trim() || id;

    const cls: CourseClass = {
      teachingClassId: id,
      courseNumber: courseNumber.trim(),
      courseKey: `${num}::${classType}`,
      courseName: courseName.trim(),
      teacherName: teacherName.trim() || '自定义教师',
      credit: Number(credit) || 2,
      classType,
      courseTypeName: COURSE_NATURE_META[courseNature].label,
      courseNature,
      courseNatureSource: 'manual',
      rawNatureLabel: COURSE_NATURE_META[courseNature].label,
      dataSource: 'manual',
      campus,
      campusName: campusObj?.name || '兴庆校区',
      teachingPlace: formatLocationsSummary(parsedSessions),
      classTime: formatSessionsSummary(parsedSessions),
      sessions: parsedSessions,
    };

    onAddManualCourse(cls, addToPlan);
    setCourseName('');
    setCourseNumber('');
    setTeacherName('');
    onClose();
  };

  return (
    <ModalDialog label="自定义课程" className="max-w-lg" onClose={onClose}>
      <div
        className="w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-900">手动添加模拟课程</h2>
            <p className="text-xs text-slate-500 mt-0.5">
              用于添加尚未开放查询的跨选课、辅修课或科研实践时间占位
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-3.5 max-h-[80vh] overflow-y-auto">
          <div className="grid grid-cols-3 gap-2.5">
            <div className="col-span-2">
              <label className="block text-xs font-semibold text-slate-700 mb-1">课程名称 *</label>
              <input
                required
                value={courseName}
                onChange={(e) => setCourseName(e.target.value)}
                placeholder="例如：随机过程 / 大语言模型专题"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">学分</label>
              <input
                type="number"
                step="0.5"
                min="0"
                max="12"
                value={credit}
                onChange={(e) => setCredit(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg outline-none focus:border-blue-500 tabular-nums"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">授课教师</label>
              <input
                value={teacherName}
                onChange={(e) => setTeacherName(e.target.value)}
                placeholder="选填"
                className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">选课池</label>
              <select
                value={classType}
                onChange={(e) => setClassType(e.target.value as CoursePoolType)}
                className="w-full px-2 py-2 text-xs border border-slate-200 rounded-lg bg-white outline-none"
              >
                <option value="MANUAL">自定义课程</option>
                <option value="TJKC">主修推荐</option>
                <option value="FANKC">方案内跨选</option>
                <option value="FAWKC">跨专业跨选（方案外）</option>
                <option value="XGXK">基础通识</option>
                <option value="TYKC">体育专项</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">课程性质</label>
              <select
                value={courseNature}
                onChange={(e) => setCourseNature(e.target.value as CourseNature)}
                className="w-full px-2 py-2 text-xs border border-slate-200 rounded-lg bg-white outline-none"
              >
                <option value="major_required">专业必修</option>
                <option value="major_elective">专业选修</option>
                <option value="general_core">通识核心</option>
                <option value="general_elective">通识选修</option>
                <option value="public_required">公共/体育必修</option>
                <option value="cross_elective">跨专业选修</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">校区</label>
              <select
                value={campus}
                onChange={(e) => setCampus(e.target.value)}
                className="w-full px-2 py-2 text-xs border border-slate-200 rounded-lg bg-white outline-none"
              >
                {(campuses.length > 0
                  ? campuses
                  : [
                      { code: '1', name: '兴庆校区' },
                      { code: '2', name: '雁塔校区' },
                      { code: '3', name: '创新港校区' },
                    ]
                ).map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">课程号（选填，同课程号自动归为平行班）</label>
            <input
              value={courseNumber}
              onChange={(e) => setCourseNumber(e.target.value)}
              placeholder="如 MATH3012"
              className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg outline-none focus:border-blue-500 font-mono"
            />
          </div>

          {/* 上课时间段列表 */}
          <div className="space-y-2 pt-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-slate-700">上课时间安排</span>
              <button
                type="button"
                onClick={() =>
                  setSessions((prev) => [
                    ...prev,
                    {
                      dayOfWeek: 3,
                      startPeriod: 3,
                      endPeriod: 4,
                      weekInput: '1-16周',
                      location: '',
                    },
                  ])
                }
                className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>添加时间段</span>
              </button>
            </div>

            {sessions.map((s, idx) => {
              const previewWeeks = formatWeeks(parseWeekString(s.weekInput));
              return (
                <div
                  key={idx}
                  className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2"
                >
                  <div className="grid grid-cols-12 gap-2 items-center">
                    <select
                      value={s.dayOfWeek}
                      onChange={(e) => updateSession(idx, { dayOfWeek: Number(e.target.value) })}
                      className="col-span-3 px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg outline-none"
                    >
                      {DAY_LABELS.map((label, dIdx) => (
                        <option key={dIdx} value={dIdx + 1}>
                          {label}
                        </option>
                      ))}
                    </select>

                    <div className="col-span-5 flex items-center gap-1 text-xs">
                      <span className="text-slate-500">第</span>
                      <input
                        type="number"
                        min={1}
                        max={11}
                        value={s.startPeriod}
                        onChange={(e) =>
                          updateSession(idx, { startPeriod: Number(e.target.value) })
                        }
                        className="w-12 px-1.5 py-1.5 text-center bg-white border border-slate-200 rounded-lg tabular-nums"
                      />
                      <span className="text-slate-500">-</span>
                      <input
                        type="number"
                        min={1}
                        max={11}
                        value={s.endPeriod}
                        onChange={(e) =>
                          updateSession(idx, { endPeriod: Number(e.target.value) })
                        }
                        className="w-12 px-1.5 py-1.5 text-center bg-white border border-slate-200 rounded-lg tabular-nums"
                      />
                      <span className="text-slate-500">节</span>
                    </div>

                    <input
                      value={s.weekInput}
                      onChange={(e) => updateSession(idx, { weekInput: e.target.value })}
                      placeholder="1-16周(单)"
                      className="col-span-3 px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg outline-none"
                    />

                    <div className="col-span-1 flex justify-end">
                      {sessions.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setSessions((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <input
                      value={s.location}
                      onChange={(e) => updateSession(idx, { location: e.target.value })}
                      placeholder="上课教室（如 主楼B-103）"
                      className="flex-1 px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-lg outline-none"
                    />
                    <span className="text-[11px] text-blue-700 bg-blue-50 px-2 py-1 rounded-md shrink-0">
                      解析：{previewWeeks}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={addToPlan}
              onChange={(e) => setAddToPlan(e.target.checked)}
              className="rounded border-slate-300 text-blue-600"
            />
            <span>添加后立即排入当前模拟课表</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer"
            >
              保存并添加
            </button>
          </div>
        </form>
      </div>
    </ModalDialog>
  );
}
