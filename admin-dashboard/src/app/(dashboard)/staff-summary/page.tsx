'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { cn } from '@/utils/cn';

/**
 * Staff Summary — attendance and MIS numbers on one page.
 * Backend: services/staffSummary.ts (combines Attendance + Circle Report, read-only).
 */
interface Row {
  employeeId: string;
  name: string;
  attendance: { present: number; late: number; halfDay: number; wfh: number; absent: number; leave: number; plannedLeave: number; unplannedLeave: number; cutDays: number; pct: number | null; noReport: number; today: string | null } | null;
  salary: { attendanceDays: number; misDays: number; totalDays: number };
  mis: { complete: number; incomplete: number; redCircles: number; pendingCircles: number; deductionDays: number; leaveOrOff: number; notChecked: number; lastDay: string | null; message: string } | null;
}
interface Data {
  month: string;
  title: string;
  today: string;
  lastMisDay: string | null;
  rows: Row[];
  totals: {
    people: number;
    presentToday: number | null;
    notPresentToday: string[] | null;
    reportsUploaded: number;
    workingDaysSoFar: number;
    absentDays: number;
    leaveDays: number;
    avgAttendancePct: number | null;
    misPeople: number;
    lastDayComplete: number | null;
    lastDayRed: number | null;
    redCircles: number;
    deductionDays: number;
    peopleWithDeduction: number;
    attendanceCutDays: number;
    totalCutDays: number;
    peopleWithAnyCut: number;
  };
  misStatus: { final: boolean; text: string };
  missingReports: string[];
}

type SortKey = 'name' | 'pct' | 'absent' | 'planned' | 'unplanned' | 'complete' | 'red' | 'total';
const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const TODAY_LABEL: Record<string, [string, string]> = {
  P: ['Present', 'text-emerald-600'],
  PL: ['Late', 'text-emerald-600'],
  PH: ['Half day', 'text-emerald-600'],
  PW: ['WFH', 'text-teal-600'],
  A: ['Absent', 'text-red-600 font-semibold'],
  OL: ['Planned leave', 'text-blue-600'],
  EL: ['Emergency leave', 'text-purple-600'],
  SO: ['Saturday off', 'text-gray-500'],
  OFF: ['Off', 'text-gray-400'],
  '?': ['Check', 'text-amber-600'],
};
const MIS_LABEL: Record<string, [string, string]> = {
  NC: ['Complete', 'text-emerald-600'],
  CM: ['Red circle', 'text-red-600 font-semibold'],
  IN: ['Incomplete', 'text-amber-600'],
  OL: ['Leave', 'text-blue-600'],
  EL: ['Leave', 'text-purple-600'],
  A: ['Absent', 'text-gray-600'],
  SO: ['Saturday off', 'text-gray-500'],
};

export default function StaffSummaryPage() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: 'name', desc: false });
  const q = useQuery({ queryKey: ['staff-summary', month], queryFn: async () => (await api.get<Data>('/mis/staff-summary', { params: { month } })).data });
  const dl = useMutation({
    mutationFn: async () => {
      const r = await api.get('/mis/staff-summary/export', { params: { month }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `STAFF SUMMARY ${month} (attendance + MIS).xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const d = q.data;
  const isThisMonth = d && d.today.slice(0, 7) === d.month;

  const rows = useMemo(() => {
    if (!d) return [];
    const val = (r: Row): number | string => {
      switch (sort.k) {
        case 'name':
          return r.name.toLowerCase();
        case 'pct':
          return r.attendance?.pct ?? -1;
        case 'absent':
          return r.attendance?.absent ?? -1;
        case 'planned':
          return r.attendance?.plannedLeave ?? -1;
        case 'unplanned':
          return r.attendance?.unplannedLeave ?? -1;
        case 'complete':
          return r.mis?.complete ?? -1;
        case 'red':
          return r.mis?.redCircles ?? -1;
        case 'total':
          return r.salary.totalDays;
      }
    };
    return [...d.rows].sort((a, b) => {
      const x = val(a);
      const y = val(b);
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -c : c;
    });
  }, [d, sort]);

  const Th = ({ k, children, className }: { k?: SortKey; children: React.ReactNode; className?: string }) => (
    <th className={cn('py-2 px-2 font-medium text-gray-500 text-center whitespace-nowrap', className)}>
      {k ? (
        <button onClick={() => setSort((s) => ({ k, desc: s.k === k ? !s.desc : k !== 'name' }))} className="inline-flex items-center gap-0.5 hover:text-gray-800 dark:hover:text-gray-200">
          {children}
          {sort.k === k && (sort.desc ? <ArrowDown className="w-3 h-3" /> : <ArrowUp className="w-3 h-3" />)}
        </button>
      ) : (
        children
      )}
    </th>
  );

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 max-w-[1400px]">
      <PageHeader
        eyebrow="Overview"
        title="Staff Summary"
        subtitle="Attendance and MIS for every person on one page. Attendance comes from the Daily Intimation Reports; MIS comes from the Circle Report."
        actions={
          <div className="flex items-center gap-2">
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm" />
            <button onClick={() => dl.mutate()} disabled={dl.isPending || !d} className="btn-secondary text-sm flex items-center gap-1.5">
              {dl.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Excel — attendance + MIS
            </button>
          </div>
        }
      />

      {!d ? (
        q.error ? (
          <p className="text-sm text-red-600">{(q.error as any)?.response?.data?.error ?? 'Could not load the summary.'}</p>
        ) : (
          <div className="glass-card p-8 flex justify-center">
            <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
          </div>
        )
      ) : (
        <>
          <div className="glass-card p-4 flex flex-wrap items-center gap-x-8 gap-y-2 ring-1 ring-red-200 dark:ring-red-900">
            <div>
              <div className="text-xs text-gray-500">TOTAL SALARY DAYS CUT — {d.title}</div>
              <div className="text-3xl font-bold text-red-700">{d.totals.totalCutDays}</div>
            </div>
            <div className="text-sm">
              <div>
                Attendance: <b>{d.totals.attendanceCutDays}</b> <span className="text-gray-500">(absent + unplanned leave)</span>
              </div>
              <div>
                MIS: <b>{d.totals.deductionDays}</b> <span className="text-gray-500">(5 red circles = 1 day)</span>
              </div>
            </div>
            <div className="text-sm text-gray-600 dark:text-gray-400">{d.totals.peopleWithAnyCut} people with a cut</div>
            <div className="text-xs text-gray-500 basis-full">Planned leave is not cut. To mark a day as planned leave, open Attendance and click that day.</div>
          </div>

          <div className="grid md:grid-cols-2 gap-4">
            <div className="glass-card p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-emerald-700 dark:text-emerald-400">ATTENDANCE</h2>
                <Link href="/attendance" className="text-xs text-primary hover:underline">
                  Open Attendance →
                </Link>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <Stat label={isThisMonth ? 'Present today' : 'Staff'} value={isThisMonth ? (d.totals.presentToday === null ? 'No report' : `${d.totals.presentToday} / ${d.totals.people}`) : d.totals.people} tone={isThisMonth && d.totals.presentToday === null ? 'amber' : 'green'} />
                <Stat label="Average attendance" value={d.totals.avgAttendancePct === null ? '—' : `${d.totals.avgAttendancePct}%`} />
                <Stat label="Absent days" value={d.totals.absentDays} tone={d.totals.absentDays ? 'red' : undefined} />
                <Stat label="Leave days" value={d.totals.leaveDays} />
                <Stat label="Reports uploaded" value={`${d.totals.reportsUploaded} / ${d.totals.workingDaysSoFar}`} tone={d.missingReports.length ? 'amber' : undefined} />
              </div>
              {isThisMonth && d.totals.notPresentToday && d.totals.notPresentToday.length > 0 && <p className="text-xs text-gray-600 dark:text-gray-400">Not present today: {d.totals.notPresentToday.join(', ')}</p>}
              {d.missingReports.length > 0 && <p className="text-xs text-amber-700 dark:text-amber-400">No report uploaded for {d.missingReports.map(short).join(', ')} — those days aren&apos;t counted.</p>}
            </div>
            <div className="glass-card p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-blue-700 dark:text-blue-400">MIS</h2>
                <Link href="/mis-circle" className="text-xs text-primary hover:underline">
                  Open Circle Report →
                </Link>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <Stat label={d.lastMisDay ? `Complete on ${short(d.lastMisDay)}` : 'People with MIS'} value={d.lastMisDay ? `${d.totals.lastDayComplete} / ${d.totals.misPeople}` : d.totals.misPeople} tone="green" />
                <Stat label={d.lastMisDay ? `Red on ${short(d.lastMisDay)}` : 'Red circles'} value={d.lastMisDay ? (d.totals.lastDayRed ?? 0) : d.totals.redCircles} tone={(d.lastMisDay ? d.totals.lastDayRed : d.totals.redCircles) ? 'red' : undefined} />
                <Stat label="Red circles (month)" value={d.totals.redCircles} tone={d.totals.redCircles ? 'red' : undefined} />
                <Stat label="Salary days cut" value={d.totals.deductionDays} tone={d.totals.deductionDays ? 'red' : undefined} />
                <Stat label="People with a cut" value={d.totals.peopleWithDeduction} />
              </div>
              <p className="text-xs text-gray-500">{d.misStatus.text}</p>
            </div>
          </div>

          <div className="glass-card p-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide">
                  <th />
                  <th colSpan={isThisMonth ? 9 : 8} className="py-1 text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 rounded-t">
                    Attendance
                  </th>
                  <th className="w-2" />
                  <th colSpan={isThisMonth && d.lastMisDay ? 4 : 3} className="py-1 text-blue-700 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/30 rounded-t">
                    MIS
                  </th>
                  <th className="w-2" />
                  <th colSpan={3} className="py-1 text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded-t">
                    Salary days cut
                  </th>
                </tr>
                <tr className="text-xs border-b border-gray-100 dark:border-gray-800">
                  <Th k="name" className="text-left">
                    Name
                  </Th>
                  {isThisMonth && <Th>Today</Th>}
                  <Th>Present</Th>
                  <Th>Late</Th>
                  <Th>½ day</Th>
                  <Th>WFH</Th>
                  <Th k="absent">Absent</Th>
                  <Th k="planned">Planned leave</Th>
                  <Th k="unplanned">Unplanned leave</Th>
                  <Th k="pct">%</Th>
                  <th />
                  {isThisMonth && d.lastMisDay && <Th>{short(d.lastMisDay)}</Th>}
                  <Th k="complete">Complete</Th>
                  <Th k="red">Red circles</Th>
                  <Th>Not checked</Th>
                  <th />
                  <Th>Attendance</Th>
                  <Th>MIS</Th>
                  <Th k="total">Total</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const a = r.attendance;
                  const m = r.mis;
                  const td = a?.today ? TODAY_LABEL[a.today] : null;
                  const md = m?.lastDay ? MIS_LABEL[m.lastDay] : null;
                  return (
                    <tr key={r.employeeId} className="border-b border-gray-50 dark:border-gray-900 text-center">
                      <td className="py-2 px-2 text-left font-medium whitespace-nowrap">{r.name}</td>
                      {isThisMonth && <td className={cn('px-2 text-xs whitespace-nowrap', td?.[1] ?? 'text-gray-400')}>{td?.[0] ?? (a ? '—' : '')}</td>}
                      <td className="px-2 font-semibold text-emerald-600">{a?.present ?? '—'}</td>
                      <td className="px-2">{a?.late || ''}</td>
                      <td className="px-2">{a?.halfDay || ''}</td>
                      <td className="px-2">{a?.wfh || ''}</td>
                      <td className={cn('px-2', a?.absent ? 'font-semibold text-red-600' : '')}>{a?.absent || ''}</td>
                      <td className="px-2 text-blue-600">{a?.plannedLeave || ''}</td>
                      <td className={cn('px-2', a?.unplannedLeave ? 'font-semibold text-purple-600' : '')}>{a?.unplannedLeave || ''}</td>
                      <td className={cn('px-2', a?.pct !== null && a?.pct !== undefined && a.pct < 80 ? 'text-red-600 font-semibold' : 'text-gray-700 dark:text-gray-300')}>{a?.pct === null || a?.pct === undefined ? '—' : `${a.pct}%`}</td>
                      <td />
                      {m ? (
                        <>
                          {isThisMonth && d.lastMisDay && <td className={cn('px-2 text-xs whitespace-nowrap', md?.[1] ?? 'text-gray-400')}>{md?.[0] ?? '—'}</td>}
                          <td className="px-2 font-semibold text-emerald-600">{m.complete}</td>
                          <td className={cn('px-2', m.redCircles ? 'font-semibold text-red-600' : '')} title={m.message}>
                            {m.redCircles || ''}
                            {m.pendingCircles ? <span className="text-[10px] text-amber-600"> ({m.pendingCircles} pending)</span> : null}
                          </td>
                          <td className="px-2 text-gray-500">{m.notChecked || ''}</td>
                        </>
                      ) : (
                        <td colSpan={isThisMonth && d.lastMisDay ? 4 : 3} className="px-2 text-xs text-gray-400">
                          No MIS file
                        </td>
                      )}
                      <td />
                      <td className={cn('px-2', r.salary.attendanceDays ? 'text-red-600' : 'text-gray-300')}>{r.salary.attendanceDays}</td>
                      <td className={cn('px-2', r.salary.misDays ? 'text-red-600' : 'text-gray-300')}>{r.salary.misDays}</td>
                      <td className="px-2">
                        <span className={cn('inline-block min-w-[2rem] rounded px-1.5 py-0.5 font-bold', r.salary.totalDays ? 'bg-red-600 text-white' : 'text-gray-300')}>{r.salary.totalDays}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-500">
            Attendance %: present ÷ (present + absent + leave). Late, half day and WFH count as present; days with no report aren&apos;t counted. MIS: every 5 red circles in a month = 1 day&apos;s salary. Salary: absent and unplanned leave = 1 day each; planned leave = no cut; total = attendance + MIS. Click a column heading to sort. The Excel has everything in one file: this summary, the day-by-day attendance and the full MIS Circle Report tabs.
          </p>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'green' | 'red' | 'amber' }) {
  return (
    <div className="rounded-lg bg-gray-50 dark:bg-white/5 p-2.5">
      <div className="text-[11px] text-gray-500">{label}</div>
      <div className={cn('text-lg font-bold', tone === 'green' && 'text-emerald-600', tone === 'red' && 'text-red-600', tone === 'amber' && 'text-amber-600 text-base')}>{value}</div>
    </div>
  );
}
