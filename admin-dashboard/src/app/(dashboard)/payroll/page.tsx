'use client';

import { Fragment, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, Download, Loader2, Plus, Upload } from 'lucide-react';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { EditCell } from '@/components/salary/EditCell';
import { PayrollMail } from '@/components/salary/PayrollMail';
import { PersonPanel } from '@/components/salary/PersonPanel';
import { SalaryImport } from '@/components/salary/SalaryImport';
import { dayText, errText, fullDate, keyOf, rs, type EntryPatch, type SalaryData, type SalaryRow } from '@/components/salary/salaryApi';
import { cn } from '@/utils/cn';

const GROUPS: [string, number, string][] = [
  ['', 2, ''],
  ['ADVANCE', 5, 'bg-violet-50 text-violet-800 dark:bg-violet-950/40 dark:text-violet-300'],
  ['SALARY', 2, 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'],
  ['DAYS', 5, 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'],
  ['MIS', 5, 'bg-blue-50 text-blue-800 dark:bg-blue-950/40 dark:text-blue-300'],
  ['SMALL LATE CIRCLES', 4, 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300'],
  ['BIG LATE CIRCLES', 4, 'bg-orange-50 text-orange-800 dark:bg-orange-950/40 dark:text-orange-300'],
  ['LEAVE', 3, 'bg-rose-50 text-rose-800 dark:bg-rose-950/40 dark:text-rose-300'],
  ['LEAVE BALANCE & HOLD', 7, 'bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300'],
  ['OTHER', 2, 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300'],
  ['LINKS', 2, 'bg-sky-50 text-sky-800 dark:bg-sky-950/40 dark:text-sky-300'],
  ['ACTUAL SALARY', 3, 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900/50 dark:text-emerald-200'],
];
const COLS = GROUPS.reduce((n, g) => n + g[1], 0);
/** The last column stays in view while the table scrolls. */
const LAST = 'pr-4 sticky right-0 z-10 bg-white dark:bg-gray-950 border-l border-gray-200 dark:border-gray-700';
/** First column of each group gets a line on its left. */
const EDGE = 'border-l border-gray-200 dark:border-gray-700';

/**
 * Payroll — attendance, MIS, late circles, advances and the salary to pay on one
 * page (replaces Staff Summary and Salary). Backend: services/salary.ts.
 */
export default function PayrollPage() {
  const qc = useQueryClient();
  const [month, setMonth] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7));
  const [showImport, setShowImport] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);

  const q = useQuery({ queryKey: ['salary', month], enabled: !!month, queryFn: async () => (await api.get<SalaryData>('/mis/salary', { params: { month } })).data });
  const d = q.data;
  const refresh = () => Promise.all(['salary', 'mis-circle'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const put = async (r: SalaryRow, url: string, body: object) => {
    setSaveError(null);
    try {
      await api.put(url, { month, personId: r.personId, employeeId: r.employeeId, ...body });
    } catch (e) {
      setSaveError(`${r.name}: ${errText(e, 'could not save. Please try again.')}`);
      throw e;
    }
    await refresh();
  };
  const save = (r: SalaryRow, patch: EntryPatch) => put(r, '/mis/salary/entry', { patch });
  const saveAdvance = (r: SalaryRow, patch: { amount?: number | null; pending?: number | null; givenOn?: string | null }) => put(r, '/mis/salary/advance', patch);
  const saveLinks = async (links: { misLink?: string | null; queryLink?: string | null }) => {
    setSaveError(null);
    try {
      await api.put('/mis/salary/links', { month, ...links });
    } catch (e) {
      setSaveError(errText(e, 'Could not save the link.'));
      throw e;
    }
    await refresh();
  };
  const hide = useMutation({
    mutationFn: async (v: { personId?: string | null; employeeId?: string | null; hidden: boolean }) => api.put('/mis/salary/hidden', v),
    onSuccess: refresh,
  });
  const clearOther = useMutation({ mutationFn: async () => api.post('/mis/salary/clear-other-days', { month }), onSuccess: refresh });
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
      a.download = `PAYROLL ${month}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  const toCheck = d?.rows.filter((r) => r.toCheck > 0) ?? [];
  const others = d?.rows.filter((r) => (r.otherDays ?? 0) > 0) ?? [];
  const total = (f: (r: SalaryRow) => number) => d?.rows.reduce((n, r) => n + f(r), 0) ?? 0;
  const names = (f: (r: SalaryRow) => boolean) => d?.rows.filter(f).map((r) => r.name).join(', ');
  const noDeduction = names((r) => r.advanceLedger.open > 0 && !r.advanceLedger.deduct);
  const bigHold = names((r) => (r.holdDays ?? 0) > r.result.allDays);
  const noAmount = names((r) => r.advance > 0 && !r.advanceLedger.amount);
  const num = (v: number | string | null) => v as number | null;

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6">
      <PageHeader
        eyebrow="Payroll"
        title="Payroll"
        subtitle="Attendance, MIS, late circles, advances and the actual salary, one line per person. Any box can be changed; it saves by itself."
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
          <p className="text-sm text-red-600">{errText(q.error, 'Could not load the payroll.')}</p>
        ) : (
          <div className="glass-card p-8 flex justify-center">
            <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
          </div>
        )
      ) : (
        <>
          {showImport && <SalaryImport key={month} month={month} title={d.title} onDone={() => setShowImport(false)} />}

          <div className="glass-card p-4 flex flex-wrap gap-x-9 gap-y-3">
            <Stat label={`Actual salary — ${d.title}`} value={rs(d.totals.net)} big />
            <Stat label="Total monthly salary" value={rs(d.totals.salary)} />
            <Stat label="Unpaid leave (days cut)" value={d.totals.daysCut} red />
            <Stat label="Amount cut for days" value={rs(d.totals.cutAmount)} red />
            <Stat label="NPS + advance" value={rs(d.totals.nps + d.totals.advance)} />
            <Stat label={`Advance balance (${d.totals.advancePeople} ${d.totals.advancePeople === 1 ? 'person' : 'people'})`} value={rs(d.totals.advanceBalance)} />
            <Stat label="Approved leave days" value={d.totals.approvedLeave} />
            <Stat label="Absent days" value={d.totals.absent} />
            <Stat label="MIS red circles" value={d.totals.redCircles} />
            {d.isRunning && d.totals.presentToday !== null && <Stat label="Present today" value={d.totals.presentToday} />}
          </div>

          <div className="glass-card p-4 grid gap-4 md:grid-cols-2 text-sm">
            <LinkBox label={`MIS sheet — ${d.title}`} hint="The month's MIS and circle sheet (small and big circles). Attach a new link every month." href={d.links.mis} onSave={(v) => saveLinks({ misLink: v })} />
            <LinkBox label="Query form" hint="Google Form or sheet for corrections, e.g. leave was intimated but the person came. Stays for the next months." href={d.links.query} onSave={(v) => saveLinks({ queryLink: v })} />
          </div>

          <div className="glass-card p-4 text-sm space-y-1.5">
            <p className="text-base font-semibold">
              Salary period: {fullDate(d.period.from)} to {fullDate(d.period.to)}
            </p>
            <p>
              Late circles counted: {fullDate(d.circlePeriod.from)} to {fullDate(d.circlePeriod.to)}. One day&apos;s salary = monthly salary ÷ <b>{d.dayDivisor}</b> (days in {d.title}).
              {!!d.totals.notPresentToday?.length && ` Not present today: ${d.totals.notPresentToday.join(', ')}.`}
            </p>
            {d.isRunning && <Warn>The month is not finished. These amounts will change until the last day&apos;s attendance and MIS are in.</Warn>}
            {d.openHolidays.length > 0 && (
              <Warn>
                {d.openHolidays.map(dayText).join(', ')} is a market holiday, but a report naming people was uploaded for it. Nothing is cut for that day. If the office was open, go to Leave Records → Days off → &quot;Make working day&quot;.
              </Warn>
            )}
            {toCheck.length > 0 && <Warn>Attendance to check (yellow &quot;?&quot;, not cut now): {toCheck.map((r) => `${r.name} (${r.toCheck})`).join(', ')}. Open the person and click the day.</Warn>}
            {others.length > 0 && (
              <Warn>
                Other days (held from last month, or typed by hand) are cut on top of the rules: {others.map((r) => `${r.name} ${r.otherDays}`).join(', ')}. If you typed these for leave that is now cut automatically, they are counted twice.{' '}
                <button onClick={() => clearOther.mutate()} disabled={clearOther.isPending} className="underline font-medium">
                  Clear them all
                </button>
              </Warn>
            )}
            {bigHold && <Warn>Hold is more than the days to cut this month: {bigHold}. All the days typed will be cut next month, so please check the number.</Warn>}
            {noDeduction && <Warn>Advance with no deduction this month: {noDeduction}. Type &quot;Deduct each month&quot;.</Warn>}
            {noAmount && <Warn>Deduction typed but no advance amount: {noAmount}. It is cut this month only. Type &quot;Original advance&quot; to carry it on.</Warn>}
            {d.totals.withoutSalary > 0 && <Warn>No salary typed: {d.rows.filter((r) => r.salary === null && !r.contract).map((r) => r.name).join(', ')}.</Warn>}
            {d.unmatched.length > 0 && <Warn>Names on the reports that match nobody: {d.unmatched.join(', ')}. Open the right person and add it under &quot;Other names on the report&quot;.</Warn>}
            {d.missingReports.length > 0 && <Warn>No Intimation Report for {d.missingReports.map(dayText).join(', ')} — nothing is cut for those days.</Warn>}
          </div>
          {(saveError || clearOther.isError) && <p className="text-sm text-red-600">{saveError ?? errText(clearOther.error, 'Could not clear.')}</p>}

          <div className="glass-card py-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[11px] font-semibold text-center">
                  {GROUPS.map(([g, n, c], i) => (
                    <th key={i} colSpan={n} className={cn('py-1.5', i === 0 && 'sticky left-0', c)}>
                      {g}
                    </th>
                  ))}
                </tr>
                <tr className="text-xs text-gray-500 border-b border-gray-100 dark:border-gray-800">
                  {(
                    [
                      ['Sl. No', 'text-center pl-4 sticky left-0 z-20 w-14 min-w-[3.5rem] bg-white dark:bg-gray-950'],
                      ['Name', 'text-left sticky left-14 z-20 bg-white dark:bg-gray-950'],
                      ['Original advance', cn('text-right', EDGE)],
                      ['Advance date', 'text-left'],
                      ['Advance pending', 'text-right'],
                      ['Deduct each month', 'text-right'],
                      ['Balance', 'text-right'],
                      ['NPS', cn('text-right', EDGE)],
                      ['Monthly salary', 'text-right'],
                      ['Total working days', cn('text-center', EDGE)],
                      ['Payable days', 'text-center'],
                      ['Unpaid leave (total days cut)', 'text-right text-red-700 dark:text-red-400'],
                      ['Approved leave', 'text-right'],
                      ['Absent', 'text-center'],
                      ['Approved', cn('text-center', EDGE)],
                      ['Not approved (red)', 'text-center'],
                      ['Brought fwd', 'text-right'],
                      ['Cut', 'text-center'],
                      ['Carry fwd', 'text-center'],
                      ['Brought fwd', cn('text-right', EDGE)],
                      [d.circleMonth, 'text-right'],
                      ['Cut', 'text-center'],
                      ['Carry fwd', 'text-center'],
                      ['Brought fwd', cn('text-right', EDGE)],
                      [d.circleMonth, 'text-right'],
                      ['Cut', 'text-center'],
                      ['Carry fwd', 'text-center'],
                      ['Concession (free leave)', cn('text-right', EDGE)],
                      ['Cut', 'text-center'],
                      ['Weekly off cut', 'text-center'],
                      ['Opening', cn('text-right', EDGE)],
                      ['Available this month', 'text-center'],
                      ['Used', 'text-right'],
                      ['Earned', 'text-center'],
                      ['Closing balance', 'text-center'],
                      ['Hold from last month', 'text-center'],
                      ['Hold (cut next month)', 'text-right'],
                      ['Other days', cn('text-right', EDGE)],
                      ['Note', 'text-left'],
                      ['MIS sheet', cn('text-center', EDGE)],
                      ['Query form', 'text-center'],
                      [`One day's salary (÷ ${d.dayDivisor})`, cn('text-right', EDGE)],
                      ['Amount cut', 'text-right'],
                      ['Actual salary', cn('text-right text-emerald-700 dark:text-emerald-400', LAST)],
                    ] as const
                  ).map(([h, c], i) => (
                    <th key={i} className={cn('py-2 px-2 font-medium align-bottom leading-tight', c)}>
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
                  const running = r.advanceLedger.items.filter((i) => i.active);
                  const cut = (n: number) => <span className={cn(n > 0 && 'font-semibold text-red-600')}>{n || ''}</span>;
                  return (
                    <Fragment key={k}>
                      {r.sl === 1 && (
                        <tr className="bg-gray-50 dark:bg-gray-900">
                          <td colSpan={COLS} className="py-1.5 text-xs font-semibold text-gray-700 dark:text-gray-300">
                            <span className="sticky left-4">
                              {r.company} <span className="font-normal text-gray-500">— {((n) => `${n} ${n === 1 ? 'person' : 'people'}`)(d.rows.filter((x) => x.company === r.company).length)}</span>
                            </span>
                          </td>
                        </tr>
                      )}
                      <tr className="border-b border-gray-50 dark:border-gray-900">
                        <td className="pl-4 px-2 text-center tabular-nums text-gray-500 sticky left-0 z-10 bg-white dark:bg-gray-950">{r.sl}</td>
                        <td className="py-1.5 px-2 sticky left-14 z-10 min-w-[170px] bg-white dark:bg-gray-950">
                          <button onClick={() => setOpen(isOpen ? null : k)} aria-expanded={isOpen} className="flex items-center gap-1 max-w-[190px] text-left font-medium hover:text-primary">
                            {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />} {r.name}
                          </button>
                        </td>
                        <td className={cn('px-2 text-right', EDGE)}>
                          <EditCell value={r.advanceLedger.amount || null} label={`Original advance of ${r.name}`} onSave={(v) => saveAdvance(r, { amount: num(v) })} className="w-20" />
                        </td>
                        <td className="px-2">
                          {running.length === 1 && <EditCell date value={running[0].givenOn} label={`Advance date of ${r.name}`} onSave={(v) => saveAdvance(r, { givenOn: v as string | null })} className="w-[8.5rem]" />}
                          {running.length > 1 && <span className="text-xs text-gray-500">{running.length} advances</span>}
                        </td>
                        <td className="px-2 text-right">
                          {running.length > 0 && <EditCell value={r.advanceLedger.open} label={`Advance pending of ${r.name}`} onSave={(v) => saveAdvance(r, { pending: num(v) })} className="w-20" />}
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.typed.advance} auto={r.advanceLedger.planned || undefined} label={`Advance to deduct each month from ${r.name}`} onSave={(v) => save(r, { advance: num(v) })} className={cn('w-20', r.advanceLedger.open > 0 && !r.advanceLedger.deduct && 'border-amber-400')} />
                        </td>
                        <td className="px-2 text-right tabular-nums">{running.length ? rs(r.advanceLedger.left) : ''}</td>
                        <td className={cn('px-2 text-right', EDGE)}>
                          <EditCell value={r.nps || null} label={`NPS of ${r.name}`} onSave={(v) => save(r, { nps: num(v) ?? 0 })} className="w-16" />
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.salary} label={`Monthly salary of ${r.name}`} placeholder="Not set" onSave={(v) => save(r, { salary: num(v) })} className={cn('w-20', r.salary === null && !r.contract && 'border-amber-400')} />
                        </td>
                        <td className={cn('px-2 text-center', EDGE)}>{r.payableDays === null ? '—' : d.workingDays}</td>
                        <td className="px-2 text-center font-medium" title={r.attendancePct !== null ? `Attendance ${r.attendancePct}% · late ${r.late} · work from home ${r.wfh} · half day ${r.halfDays}` : undefined}>
                          {r.payableDays ?? '—'}
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.daysCut} auto={x.autoDays} edited={r.daysCut !== null} label={`Unpaid leave of ${r.name}`} onSave={(v) => save(r, { daysCut: num(v) })} className={cn('w-14', x.daysCut > 0 && 'text-red-600 font-bold')} />
                        </td>
                        <td className="px-2 text-right">
                          <EditCell value={r.paidLeave} auto={r.paidAuto} edited={r.paidLeave !== null} label={`Approved leave days of ${r.name}`} onSave={(v) => save(r, { paidLeave: num(v) })} className="w-12" />
                        </td>
                        <td className="px-2 text-center" title={[r.absent > 0 && `${r.absent} absent`, r.unpaidLeave > 0 && `${r.unpaidLeave} leave without an advance application`, r.halfDays > 0 && `${r.halfDays} half day`].filter(Boolean).join(' · ') || undefined}>
                          {x.absentDays || ''}
                        </td>

                        <td className={cn('px-2 text-center', EDGE)} title={r.misNotChecked ? `${r.misNotChecked} not checked yet` : undefined}>
                          {r.offMis ? <span className="text-xs text-gray-400">off MIS</span> : r.hasMis ? r.misComplete : ''}
                        </td>
                        <td className="px-2 text-center">{r.offMis ? '' : r.redCircles || ''}</td>
                        <td className="px-2 text-right">
                          {r.hasMis && !r.offMis && (
                            <EditCell value={r.typed.cfMis} auto={r.misBroughtForward} label={`MIS red circles brought forward for ${r.name}`} onSave={(v) => save(r, { cfMis: num(v) })} className="w-12" />
                          )}
                        </td>
                        <td className="px-2 text-center">{cut(r.misDays)}</td>
                        <td className="px-2 text-center">{r.misCarryForward || ''}</td>

                        {(['small', 'big'] as const).map((s) => {
                          const c = r.circles[s];
                          const [cfField, curField] = s === 'small' ? (['cfSmall', 'smallCircles'] as const) : (['cfBig', 'bigCircles'] as const);
                          return (
                            <Fragment key={s}>
                              <td className={cn('px-2 text-right', EDGE)}>
                                <EditCell value={r.typed[cfField]} auto={c.cf} edited={false} label={`${s} circles brought forward for ${r.name}`} onSave={(v) => save(r, { [cfField]: num(v) })} className="w-12" />
                              </td>
                              <td className="px-2 text-right">
                                <EditCell value={r.typed[curField]} label={`${s} circles of ${r.name}`} onSave={(v) => save(r, { [curField]: num(v) })} className="w-12" />
                              </td>
                              <td className="px-2 text-center">{cut(c.days)}</td>
                              <td className="px-2 text-center" title={`${c.cf} + ${c.current}${c.adjusted ? ` − ${c.adjusted} early` : ''} − ${c.waived} waived`}>
                                {c.next || ''}
                              </td>
                            </Fragment>
                          );
                        })}

                        <td className={cn('px-2 text-right', EDGE)}>
                          <EditCell value={r.freeLeave} auto={x.freeLeave} edited={r.freeLeave !== null} label={`Free leave of ${r.name}`} onSave={(v) => save(r, { freeLeave: num(v) })} className="w-12" />
                        </td>
                        <td className="px-2 text-center">{cut(x.attendanceDays)}</td>
                        <td className="px-2 text-center" title={r.weeklyOffDates.map(dayText).join(', ')}>
                          {cut(r.weeklyOffs)}
                        </td>
                        <td className={cn('px-2 text-right', EDGE)}>
                          <EditCell negative value={r.typed.cfLeave} auto={r.leave?.open} label={`Opening leave balance of ${r.name}`} onSave={(v) => save(r, { cfLeave: num(v) })} className="w-12" />
                        </td>
                        <td className="px-2 text-center">{r.leave?.available ?? ''}</td>
                        <td className="px-2 text-right">
                          <EditCell value={r.typed.fromBalance} auto={r.leave?.auto} edited={r.typed.fromBalance !== null} label={`Leave balance used by ${r.name}`} onSave={(v) => save(r, { fromBalance: num(v) })} className="w-12" />
                        </td>
                        <td className="px-2 text-center" title={r.leave?.earned ? `Came on every working day${d.isRunning ? ' so far' : ''}` : undefined}>
                          {r.leave?.earned || ''}
                        </td>
                        <td className="px-2 text-center font-semibold">{r.leave?.close ?? ''}</td>
                        <td className="px-2 text-center">{cut(r.heldBefore)}</td>
                        <td className="px-2 text-right">
                          <EditCell value={r.holdDays} label={`Days on hold for ${r.name}`} onSave={(v) => save(r, { holdDays: num(v) })} className={cn('w-12', (r.holdDays ?? 0) > x.allDays && 'border-amber-400')} />
                        </td>

                        <td className={cn('px-2 text-right', EDGE)}>
                          <EditCell value={r.otherDays} label={`Other days to cut for ${r.name}`} onSave={(v) => save(r, { otherDays: num(v) })} className="w-12" />
                        </td>
                        <td className="px-2">
                          <EditCell text value={r.note} label={`Note for ${r.name}`} onSave={(v) => save(r, { note: v as string | null })} className="w-44" />
                        </td>
                        <td className={cn('px-2 text-center', EDGE)}>
                          <Open href={d.links.mis} />
                        </td>
                        <td className="px-2 text-center">
                          <Open href={d.links.query} />
                        </td>
                        <td className={cn('px-2 text-right tabular-nums', EDGE)}>{r.dayRate === null ? '—' : rs(r.dayRate)}</td>
                        <td className="px-2 text-right tabular-nums text-red-600">{x.cutAmount ? rs(x.cutAmount) : ''}</td>
                        <td className={cn('px-2 text-right tabular-nums font-bold', LAST, (x.net ?? 0) < 0 ? 'text-red-600' : 'text-emerald-700 dark:text-emerald-400')}>{rs(x.net)}</td>
                      </tr>
                      {isOpen && (
                        <tr className="border-b border-gray-100 dark:border-gray-800">
                          <td colSpan={COLS} className="px-4 py-4 bg-gray-50 dark:bg-white/5">
                            <div className="sticky left-4 w-fit max-w-[1100px]">
                              <PersonPanel r={r} d={d} save={save} onHide={() => hide.mutate({ personId: r.personId, employeeId: r.employeeId, hidden: true })} />
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="font-bold tabular-nums text-right">
                  <td colSpan={2} className="py-2.5 pl-4 pr-2 text-left sticky left-0 z-10 bg-white dark:bg-gray-950">Total</td>
                  <td className="px-2">{rs(total((r) => r.advanceLedger.amount))}</td>
                  <td className="px-2 text-left">
                    {d.totals.advancePeople} {d.totals.advancePeople === 1 ? 'person' : 'people'}
                  </td>
                  <td className="px-2">{rs(d.totals.advancePending)}</td>
                  <td className="px-2">{rs(d.totals.advance)}</td>
                  <td className="px-2">{rs(d.totals.advanceBalance)}</td>
                  <td className="px-2">{rs(d.totals.nps)}</td>
                  <td className="px-2">{rs(d.totals.salary)}</td>
                  <td colSpan={2} />
                  <td className="px-2 text-red-600">{d.totals.daysCut}</td>
                  <td className="px-2">{d.totals.approvedLeave}</td>
                  <td className="px-2 text-center">{d.totals.absent}</td>
                  <td colSpan={COLS - 16} />
                  <td className="px-2 text-red-600">{rs(d.totals.cutAmount)}</td>
                  <td className={cn('px-2 text-emerald-700 dark:text-emerald-400', LAST)}>{rs(d.totals.net)}</td>
                </tr>
              </tfoot>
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
                Not on the payroll:{' '}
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

          <PayrollMail month={month} title={d.title} />

          <div className="glass-card p-5 text-sm">
            <p className="font-semibold mb-2">What each column means</p>
            <dl className="grid sm:grid-cols-[13rem_1fr] gap-x-6 gap-y-1.5">
              {d.columns.map(([name, text]) => (
                <Fragment key={name}>
                  <dt className="font-medium">{name}</dt>
                  <dd className="text-gray-600 dark:text-gray-400 mb-1 sm:mb-0">{text}</dd>
                </Fragment>
              ))}
            </dl>
          </div>

          <div className="glass-card p-5 text-sm">
            <p className="font-semibold mb-2">Rules</p>
            <ol className="list-decimal pl-5 space-y-1 text-gray-600 dark:text-gray-400">
              {d.rules.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ol>
            <p className="mt-3 text-xs text-gray-500">A blue box was typed by you: clear it to go back to the automatic number.</p>
          </div>
        </>
      )}
    </div>
  );
}

/** The month's link in each person's line. */
function Open({ href }: { href: string | null }) {
  return href ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline text-xs">
      Open
    </a>
  ) : (
    <span className="text-xs text-gray-400">Not attached</span>
  );
}

function LinkBox({ label, hint, href, onSave }: { label: string; hint: string; href: string | null; onSave: (v: string | null) => Promise<unknown> }) {
  return (
    <div className="space-y-1">
      <p className="font-semibold">{label}</p>
      <div className="flex items-center gap-3">
        <EditCell text value={href} label={`${label} link`} placeholder="Paste the link and press Enter" onSave={(v) => onSave(v as string | null)} className="flex-1 min-w-0" />
        <Open href={href} />
      </div>
      <p className="text-xs text-gray-500">{hint}</p>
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
