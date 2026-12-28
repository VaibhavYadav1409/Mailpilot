'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronUp, Download, Loader2, UserCheck, X } from 'lucide-react';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { IntimationReportCard } from '@/components/mis/IntimationReportCard';
import { cn } from '@/utils/cn';

/**
 * Attendance — separate from MIS. Built from the Daily Intimation Reports:
 * anyone not named on a day's report is present; late / half day / WFH are
 * present. Backend: services/attendance.ts.
 */
type Code = 'P' | 'PL' | 'PH' | 'PW' | 'A' | 'OL' | 'EL' | 'SO' | 'OFF' | '?' | 'NR';
interface Cell {
  code: Code | null;
  note: string | null;
}
interface Summary {
  present: number;
  late: number;
  halfDay: number;
  wfh: number;
  absent: number;
  leave: number;
  plannedLeave: number;
  unplannedLeave: number;
  cutDays: number;
  saturdayOff: number;
  toCheck: number;
  noReport: number;
  counted: number;
  pct: number | null;
}
interface Data {
  month: string;
  title: string;
  today: string;
  days: { date: string; day: number; dow: string; isOff: boolean; offName: string | null; hasReport: boolean }[];
  rows: { employeeId: string; name: string; cells: Record<string, Cell>; summary: Summary }[];
  codes: { code: Code; label: string }[];
  missingReports: string[];
  unmatched: { date: string; name: string; text: string }[];
  totals: { people: number; workingDaysSoFar: number; reportsUploaded: number; absentDays: number; cutDays: number; leaveDays: number; presentToday: number | null };
  rules: string[];
}

const CLS: Record<Code, string> = {
  P: 'bg-emerald-500 text-white',
  PL: 'bg-emerald-500 text-white ring-2 ring-amber-400',
  PH: 'bg-emerald-300 text-emerald-900',
  PW: 'bg-teal-500 text-white',
  A: 'bg-red-600 text-white',
  OL: 'bg-blue-500 text-white',
  EL: 'bg-purple-500 text-white',
  SO: 'bg-gray-300 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  OFF: 'bg-gray-100 text-gray-400 dark:bg-gray-800 dark:text-gray-500',
  '?': 'bg-amber-400 text-amber-950',
  NR: 'border border-dashed border-gray-300 dark:border-gray-700 text-gray-400',
};
const SHORT: Record<Code, string> = { P: 'P', PL: 'L', PH: '½', PW: 'W', A: 'A', OL: 'OL', EL: 'EL', SO: 'SO', OFF: '', '?': '?', NR: '·' };
const dmy = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export default function AttendancePage() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [showUpload, setShowUpload] = useState(false);
  const [showRules, setShowRules] = useState(false);
  const [pick, setPick] = useState<{ employeeId: string; name: string; date: string; code: Code | null; note: string | null } | null>(null);
  const qc = useQueryClient();
  const setDay = useMutation({
    mutationFn: async (decision: 'PRESENT' | 'PLANNED' | 'EMERGENCY' | 'ABSENT' | 'CLEAR') => api.post('/mis/attendance/day', { employeeId: pick!.employeeId, date: pick!.date, decision }),
    onSuccess: () => {
      setPick(null);
      for (const k of ['attendance', 'salary', 'staff-summary', 'mis-circle', 'mis-leaves']) qc.invalidateQueries({ queryKey: [k] });
    },
  });
  const q = useQuery({ queryKey: ['attendance', month], queryFn: async () => (await api.get<Data>('/mis/attendance', { params: { month } })).data });
  const dl = useMutation({
    mutationFn: async () => {
      const r = await api.get('/mis/attendance/export', { params: { month }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ATTENDANCE ${month}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const d = q.data;
  const todayAbsent = useMemo(() => (d ? d.rows.filter((r) => ['A', 'OL', 'EL'].includes(r.cells[d.today]?.code ?? '')) : []), [d]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6">
      <PageHeader
        eyebrow="Attendance"
        title="Attendance"
        subtitle="Separate from MIS. Built from the Daily Intimation Report: anyone not named on a day's report is present; late, half day and work from home count as present."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm" />
            <button onClick={() => dl.mutate()} disabled={dl.isPending || !d} className="btn-secondary text-sm flex items-center gap-1.5">
              {dl.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Excel
            </button>
            <button onClick={() => setShowUpload((v) => !v)} className="btn-primary text-sm flex items-center gap-1.5">
              <UserCheck className="w-4 h-4" /> {showUpload ? 'Hide upload' : "Upload today's report"}
            </button>
          </div>
        }
      />

      {showUpload && <IntimationReportCard canEdit />}

      {q.isLoading || !d ? (
        q.error ? (
          <p className="text-sm text-red-600">{(q.error as any)?.response?.data?.error ?? 'Could not load attendance.'}</p>
        ) : (
          <div className="glass-card p-8 flex justify-center">
            <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
          </div>
        )
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              ['Staff', d.totals.people, ''],
              [d.totals.presentToday === null ? "Today's report" : 'Present today', d.totals.presentToday === null ? 'Not uploaded' : `${d.totals.presentToday} / ${d.totals.people}`, d.totals.presentToday === null ? 'text-amber-600 text-base' : 'text-emerald-600'],
              ['Salary days cut (attendance)', d.totals.cutDays, 'text-red-600'],
              ['Reports uploaded', `${d.totals.reportsUploaded} / ${d.totals.workingDaysSoFar} working days`, 'text-base'],
            ].map(([l, v, c]) => (
              <div key={l as string} className="glass-card p-4">
                <div className="text-xs text-gray-500">{l as string}</div>
                <div className={cn('text-2xl font-bold mt-1', c as string)}>{v as string | number}</div>
              </div>
            ))}
          </div>

          {d.totals.presentToday !== null && todayAbsent.length > 0 && (
            <div className="glass-card p-4 text-sm">
              <b>Not present today ({short(d.today)}):</b> {todayAbsent.map((r) => `${r.name} (${r.cells[d.today].code})`).join(', ')}
            </div>
          )}

          {(d.missingReports.length > 0 || d.unmatched.length > 0) && (
            <div className="glass-card p-4 text-sm space-y-2 ring-1 ring-amber-300 dark:ring-amber-700">
              {d.missingReports.length > 0 && (
                <p className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                  <span>
                    <b>No report uploaded for {d.missingReports.length} working day{d.missingReports.length === 1 ? '' : 's'}:</b> {d.missingReports.map(short).join(', ')}. Those days show
                    &quot;·&quot; and aren&apos;t counted — upload the report for each to fill them in.
                  </span>
                </p>
              )}
              {d.unmatched.length > 0 && (
                <p className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                  <span>
                    <b>Names on the reports that match nobody in MailPilot</b> (they are not on the sheet): {[...new Set(d.unmatched.map((u) => u.name))].join(', ')}. Add the person as staff, or check the
                    spelling on the report.
                  </span>
                </p>
              )}
            </div>
          )}

          <div className="glass-card p-4 overflow-x-auto">
            <table className="text-xs border-separate border-spacing-0.5">
              <thead>
                <tr>
                  <th className="sticky left-0 z-10 bg-white dark:bg-gray-950 text-left pr-3 font-medium text-gray-500 min-w-[150px]">{d.title}</th>
                  {d.days.map((x) => (
                    <th key={x.date} title={x.offName ?? (x.hasReport ? 'Report uploaded' : x.isOff ? '' : 'No report')} className={cn('w-8 text-center font-normal', x.isOff ? 'text-gray-300 dark:text-gray-600' : 'text-gray-500', x.date === d.today && 'text-primary font-bold')}>
                      <div>{x.day}</div>
                      <div className="text-[9px]">{x.dow.slice(0, 2)}</div>
                    </th>
                  ))}
                  {['Present', 'Late', '½', 'WFH', 'Absent', 'Planned leave', 'Unplanned leave', 'Days cut', '%'].map((h) => (
                    <th key={h} className="px-1.5 text-center font-medium text-gray-500">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r) => (
                  <tr key={r.employeeId}>
                    <td className="sticky left-0 z-10 bg-white dark:bg-gray-950 pr-3 font-medium whitespace-nowrap text-sm">{r.name}</td>
                    {d.days.map((x) => {
                      const c = r.cells[x.date];
                      return (
                        <td key={x.date} title={c.code ? `${dmy(x.date)} — ${d.codes.find((k) => k.code === c.code)?.label ?? c.code}${c.note ? `\n${c.note}` : ''}${c.code !== 'OFF' ? '\nClick to change' : ''}` : undefined}>
                          <button
                            type="button"
                            disabled={c.code === 'OFF' || x.date > d.today}
                            onClick={() => setPick({ employeeId: r.employeeId, name: r.name, date: x.date, code: c.code, note: c.note })}
                            className={cn('w-8 h-7 rounded flex items-center justify-center text-[10px] font-semibold', c.code ? CLS[c.code] : '', c.code !== 'OFF' && x.date <= d.today && 'hover:ring-2 hover:ring-primary cursor-pointer')}
                          >
                            {c.code ? SHORT[c.code] : ''}
                          </button>
                        </td>
                      );
                    })}
                    <td className="text-center font-semibold text-emerald-600">{r.summary.present}</td>
                    <td className="text-center">{r.summary.late || ''}</td>
                    <td className="text-center">{r.summary.halfDay || ''}</td>
                    <td className="text-center">{r.summary.wfh || ''}</td>
                    <td className={cn('text-center', r.summary.absent && 'font-semibold text-red-600')}>{r.summary.absent || ''}</td>
                    <td className="text-center text-blue-600">{r.summary.plannedLeave || ''}</td>
                    <td className={cn('text-center', r.summary.unplannedLeave && 'font-semibold text-purple-600')}>{r.summary.unplannedLeave || ''}</td>
                    <td className={cn('text-center', r.summary.cutDays && 'font-bold text-red-700')}>{r.summary.cutDays || ''}</td>
                    <td className="text-center text-gray-600">{r.summary.pct === null ? '—' : `${r.summary.pct}%`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {pick && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => !setDay.isPending && setPick(null)}>
              <div className="glass-card bg-white dark:bg-gray-900 p-5 w-full max-w-sm space-y-3" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-start gap-2">
                  <div className="flex-1">
                    <p className="font-semibold">{pick.name}</p>
                    <p className="text-sm text-gray-500">
                      {new Date(`${pick.date}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })} — now:{' '}
                      <b>{pick.code ? d.codes.find((k) => k.code === pick.code)?.label : '—'}</b>
                    </p>
                    {pick.note && <p className="text-xs text-gray-500 mt-1">{pick.note}</p>}
                  </div>
                  <button onClick={() => setPick(null)} className="text-gray-400 hover:text-gray-600">
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="grid gap-2">
                  {(
                    [
                      ['PRESENT', 'Present', 'No salary cut', 'bg-emerald-500'],
                      ['PLANNED', 'Planned leave', 'No salary cut', 'bg-blue-500'],
                      ['EMERGENCY', 'Unplanned leave', '1 day salary cut', 'bg-purple-500'],
                      ['ABSENT', 'Absent', '1 day salary cut', 'bg-red-600'],
                    ] as const
                  ).map(([k, label, hint, dot]) => (
                    <button key={k} onClick={() => setDay.mutate(k)} disabled={setDay.isPending} className="btn-secondary text-sm flex items-center gap-2 justify-start">
                      <span className={cn('w-3 h-3 rounded-full', dot)} />
                      <span className="font-medium">{label}</span>
                      <span className="text-xs text-gray-500 ml-auto">{hint}</span>
                    </button>
                  ))}
                  <button onClick={() => setDay.mutate('CLEAR')} disabled={setDay.isPending} className="text-xs text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 text-left">
                    Remove my change (go back to the Intimation Report / leave form)
                  </button>
                </div>
                {setDay.isPending && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
                {setDay.error && <p className="text-xs text-red-600">{(setDay.error as any)?.response?.data?.error ?? 'Could not save.'}</p>}
                <p className="text-[11px] text-gray-500">Your choice beats the report for this day and also shows on the MIS Circle Report.</p>
              </div>
            </div>
          )}

          <div className="glass-card p-4 text-xs space-y-3">
            <div className="flex flex-wrap gap-3">
              {d.codes.map((c) => (
                <span key={c.code} className="flex items-center gap-1.5">
                  <span className={cn('w-6 h-5 rounded flex items-center justify-center text-[10px] font-semibold', CLS[c.code])}>{SHORT[c.code]}</span>
                  {c.label}
                </span>
              ))}
            </div>
            <button onClick={() => setShowRules((v) => !v)} className="text-primary flex items-center gap-1">
              How attendance is worked out {showRules ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
            {showRules && (
              <ul className="list-disc ml-5 space-y-1 text-gray-600 dark:text-gray-400">
                {d.rules.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
