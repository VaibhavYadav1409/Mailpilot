'use client';

import { Fragment, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, Download, Loader2, Plus, Upload } from 'lucide-react';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { DayStrip } from '@/components/salary/DayStrip';
import { EditCell } from '@/components/salary/EditCell';
import { SalaryImport } from '@/components/salary/SalaryImport';
import { errText, keyOf, rs, type EntryPatch, type SalaryData, type SalaryRow } from '@/components/salary/salaryApi';
import { cn } from '@/utils/cn';

/**
 * Salary — attendance + MIS → days cut → salary to pay, for one month.
 * Every number HR may change is a box in the table. Backend: services/salary.ts.
 */
export default function SalaryPage() {
  const qc = useQueryClient();
  const [month, setMonth] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7));
  const [showImport, setShowImport] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);

  const q = useQuery({ queryKey: ['salary', month], enabled: !!month, queryFn: async () => (await api.get<SalaryData>('/mis/salary', { params: { month } })).data });
  const d = q.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ['salary'] });

  const save = async (r: SalaryRow, patch: EntryPatch) => {
    setSaveError(null);
    try {
      await api.put('/mis/salary/entry', { month, personId: r.personId, employeeId: r.employeeId, patch });
    } catch (e) {
      setSaveError(`${r.name}: ${errText(e, 'could not save. Please try again.')}`);
      throw e;
    }
    await refresh();
  };
  const hide = useMutation({
    mutationFn: async (v: { personId?: string | null; employeeId?: string | null; hidden: boolean }) => api.put('/mis/salary/hidden', v),
    onSuccess: refresh,
  });
  const add = useMutation({
    mutationFn: async () => api.post('/mis/salary/person', { name: newName }),
    onSuccess: async () => {
      setNewName('');
      await refresh();
    },
  });
  const dl = useMutation({
    mutationFn: async () => {
      const r = await api.get('/mis/salary/export', { params: { month }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `SALARY ${month}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  const toCheck = d?.rows.filter((r) => r.toCheck > 0) ?? [];
  const num = (v: number | string | null) => v as number | null;

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6">
      <PageHeader
        eyebrow="Payroll"
        title="Salary"
        subtitle="Salary to pay after the days cut for attendance and MIS. Any box can be changed; it saves by itself."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <input type="month" value={month} aria-label="Month" onChange={(e) => e.target.value && setMonth(e.target.value)} className="px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm" />
            <button onClick={() => dl.mutate()} disabled={dl.isPending || !d} className="btn-secondary text-sm flex items-center gap-1.5">
              {dl.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Excel
            </button>
            <button onClick={() => setShowImport((v) => !v)} className="btn-primary text-sm flex items-center gap-1.5">
              <Upload className="w-4 h-4" /> {showImport ? 'Hide upload' : 'Upload salary Excel'}
            </button>
          </div>
        }
      />
      {dl.isError && <p className="text-sm text-red-600">Could not make the Excel file. Please try again.</p>}

      {!d ? (
        q.error ? (
          <p className="text-sm text-red-600">{errText(q.error, 'Could not load salaries.')}</p>
        ) : (
          <div className="glass-card p-8 flex justify-center">
            <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
          </div>
        )
      ) : (
        <>
          {showImport && <SalaryImport key={month} month={month} title={d.title} onDone={() => setShowImport(false)} />}

          <div className="glass-card p-4 flex flex-wrap gap-x-10 gap-y-3">
            <Stat label={`Salary to pay — ${d.title}`} value={rs(d.totals.net)} big />
            <Stat label="Total monthly salary" value={rs(d.totals.salary)} />
            <Stat label="Days cut" value={d.totals.daysCut} red />
            <Stat label="Amount cut for days" value={rs(d.totals.cutAmount)} red />
            <Stat label="Paid leave days" value={d.totals.paidLeave} />
            <Stat label="NPS + advance" value={rs(d.totals.nps + d.totals.advance)} />
          </div>

          {(d.isRunning || d.totals.withoutSalary > 0 || toCheck.length > 0 || d.missingReports.length > 0) && (
            <div className="glass-card p-4 text-sm space-y-1.5 ring-1 ring-amber-300 dark:ring-amber-700">
              {d.isRunning && <Warn>The month is not finished. These amounts will change until the last day&apos;s attendance and MIS are in.</Warn>}
              {d.totals.withoutSalary > 0 && (
                <Warn>
                  {d.totals.withoutSalary} without a salary: {d.rows.filter((r) => r.salary === null).map((r) => r.name).join(', ')}. Type it, or open the person and take them off the list.
                </Warn>
              )}
              {toCheck.length > 0 && <Warn>Attendance to check (yellow &quot;?&quot;, not cut now): {toCheck.map((r) => `${r.name} (${r.toCheck})`).join(', ')}. Open the person and click the day.</Warn>}
              {d.missingReports.length > 0 && <Warn>No Intimation Report for {d.missingReports.map((x) => Number(x.slice(8))).join(', ')} {d.title} — nothing is cut for those days.</Warn>}
            </div>
          )}
          {saveError && <p className="text-sm text-red-600">{saveError}</p>}

          <div className="glass-card p-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-gray-500 border-b border-gray-100 dark:border-gray-800">
                  {(
                    [
                      ['Name', 'text-left sticky left-0 z-10 bg-white dark:bg-gray-950'],
                      ['Monthly salary', 'text-right'],
                      ['Leave / absent', 'text-center'],
                      ['Paid leave', 'text-right'],
                      ['Attendance cut', 'text-center'],
                      ['MIS cut', 'text-center'],
                      ['Other days', 'text-right'],
                      ['Days to cut', 'text-right text-red-700 dark:text-red-400'],
                      ['Salary to pay', 'text-right text-emerald-700 dark:text-emerald-400'],
                      ['Amount cut', 'text-right'],
                      ['NPS', 'text-right'],
                      ['Advance', 'text-right'],
                      ['Present', 'text-center'],
                      ['Note', 'text-left'],
                    ] as const
                  ).map(([h, c]) => (
                    <th key={h} className={cn('py-2 px-2 font-medium align-bottom leading-tight', c)}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r) => {
                  const k = keyOf(r);
                  const x = r.result;
                  const isOpen = open === k;
                  return (
                    <Fragment key={r.employeeId ?? r.personId}>
                      <tr className="border-b border-gray-50 dark:border-gray-900">
                        <td className="py-1.5 px-2 sticky left-0 z-10 min-w-[175px] bg-white dark:bg-gray-950">
                          <button onClick={() => setOpen(isOpen ? null : k)} aria-expanded={isOpen} className="flex items-center gap-1 max-w-[190px] text-left font-medium hover:text-primary">
                            {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />} {r.name}
                          </button>
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.salary} label={`Monthly salary of ${r.name}`} placeholder="Not set" onSave={(v) => save(r, { salary: num(v) })} className={cn('w-24', r.salary === null && 'border-amber-400')} />
                        </td>
                        <td className="px-2 text-center whitespace-nowrap text-xs">
                          {r.cells ? (
                            <>
                              {r.planned > 0 && <span className="text-blue-600">{r.planned} planned </span>}
                              {r.unplanned > 0 && <span className="text-purple-600">{r.unplanned} unplanned </span>}
                              {r.absent > 0 && <span className="text-red-600">{r.absent} absent</span>}
                            </>
                          ) : (
                            <span className="text-gray-400">not in MailPilot</span>
                          )}
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.paidLeave} auto={r.planned} edited={r.edited.paidLeave} label={`Paid leave days of ${r.name}`} onSave={(v) => save(r, { paidLeave: num(v) })} className="w-14" />
                        </td>
                        <td className="px-2 text-center">{x.attendanceDays || ''}</td>
                        <td className="px-2 text-center whitespace-nowrap">
                          {r.misDays || ''}
                          {r.redCircles > 0 && <span className="block text-[11px] leading-tight text-red-600">{r.redCircles} red</span>}
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.otherDays} label={`Other days to cut for ${r.name}`} onSave={(v) => save(r, { otherDays: num(v) })} className="w-14" />
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.daysCut} auto={x.autoDays} edited={r.edited.daysCut} label={`Days to cut for ${r.name}`} onSave={(v) => save(r, { daysCut: num(v) })} className={cn('w-14', x.daysCut > 0 && 'text-red-600 font-bold')} />
                        </td>
                        <td className={cn('px-2 text-right tabular-nums font-bold', (x.net ?? 0) < 0 ? 'text-red-600' : 'text-emerald-700 dark:text-emerald-400')}>{rs(x.net)}</td>
                        <td className="px-2 text-right tabular-nums">{x.cutAmount ? rs(x.cutAmount) : ''}</td>
                        <td className="px-2 text-right">
                          <EditCell value={r.nps || null} label={`NPS of ${r.name}`} onSave={(v) => save(r, { nps: num(v) ?? 0 })} className="w-20" />
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.advance} label={`Advance to deduct from ${r.name}`} onSave={(v) => save(r, { advance: num(v) })} className="w-20" />
                        </td>
                        <td className="px-2 text-center">{r.present ?? '—'}</td>
                        <td className="px-2">
                          <EditCell text value={r.note} label={`Note for ${r.name}`} onSave={(v) => save(r, { note: v as string | null })} className="w-44" />
                        </td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-gray-100 dark:border-gray-800">
                          <td colSpan={14} className="px-4 py-4 bg-gray-50 dark:bg-white/5 space-y-3">
                            <DayStrip row={r} today={d.today} />
                            <button onClick={() => hide.mutate({ personId: r.personId, employeeId: r.employeeId, hidden: true })} disabled={hide.isPending} className="text-xs text-gray-500 underline">
                              Take {r.name} off the salary list
                            </button>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-start justify-between gap-6 text-sm">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (newName.trim()) add.mutate();
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Name of someone not in MailPilot" aria-label="New person's name" className="px-3 py-2 w-64 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent" />
              <button disabled={add.isPending || !newName.trim()} className="btn-secondary flex items-center gap-1.5">
                <Plus className="w-4 h-4" /> Add person
              </button>
              {add.isError && <span className="text-red-600">{errText(add.error, 'Could not add.')}</span>}
            </form>
            {d.hidden.length > 0 && (
              <div className="text-gray-500">
                Not on the salary list:{' '}
                {d.hidden.map((h) => (
                  <button key={h.personId} onClick={() => hide.mutate({ personId: h.personId, hidden: false })} disabled={hide.isPending} title="Put back on the list" className="underline mr-2">
                    {h.name}
                  </button>
                ))}
                (click to put back)
              </div>
            )}
          </div>
          {hide.isError && <p className="text-sm text-red-600">{errText(hide.error, 'Could not save.')}</p>}

          <p className="text-xs text-gray-500">
            Attendance cut = planned + unplanned + absent − paid leave. Paid leave starts as the planned leave. MIS cut = 1 day for every 5 red circles. One day = monthly salary ÷ {d.dayDivisor}. A blue box was typed by you:
            clear it to go back to the automatic number.
          </p>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, big, red }: { label: string; value: string | number; big?: boolean; red?: boolean }) {
  return (
    <div>
      <div className="text-xs text-gray-500">{label}</div>
      <div className={cn('font-bold tabular-nums', big ? 'text-2xl text-emerald-700 dark:text-emerald-400' : 'text-lg leading-8', red && 'text-red-600')}>{value}</div>
    </div>
  );
}

function Warn({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
