'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import api from '@/services/api';
import { DayStrip } from './DayStrip';
import { EditCell } from './EditCell';
import { cn } from '@/utils/cn';
import { dayText, errText, fullDate, monthEnd, monthYear, rs, type EntryPatch, type SalaryData, type SalaryRow } from './salaryApi';

const num = (v: number | string | null) => v as number | null;

/** Everything about one person that doesn't need a column of its own. */
export function PersonPanel({ r, d, save, onHide }: { r: SalaryRow; d: SalaryData; save: (r: SalaryRow, p: EntryPatch) => Promise<void>; onHide: () => void }) {
  const qc = useQueryClient();
  const done = () => Promise.all(['salary', 'mis-circle'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
  const key = { personId: r.personId, employeeId: r.employeeId };
  const info = async (p: { aliases?: string | null; shift?: string | null; firm?: string | null }) => {
    await api.put('/mis/salary/person-info', { ...key, ...p });
    await done();
  };
  const mis = useMutation({ mutationFn: async (needed: boolean) => api.put('/mis/salary/mis-needed', { employeeId: r.employeeId, needed }), onSuccess: done });
  const c = r.circles;

  return (
    <div className="space-y-5 text-sm">
      <Working r={r} d={d} />
      <DayStrip row={r} today={d.today} />

      <div className="flex flex-wrap gap-x-10 gap-y-5">
        <section className="space-y-2">
          <h4 className="font-semibold">Coming early (approved)</h4>
          <Line label="Early-coming days brought forward">
            {d.firstMonth ? <EditCell value={r.typed.cfEarly} auto={c.early.cf} edited={r.typed.cfEarly !== null} label={`Early-coming days brought forward for ${r.name}`} onSave={(v) => save(r, { cfEarly: num(v) })} className="w-16" /> : <b>{c.early.cf}</b>}
          </Line>
          <Line label={`Early-coming days in ${d.circleMonth}`}>
            <EditCell value={r.typed.earlyComing} label={`Early-coming days of ${r.name}`} onSave={(v) => save(r, { earlyComing: num(v) })} className="w-16" />
          </Line>
          <Line label="Small circles to remove">
            <EditCell value={r.typed.adjSmall} label={`Small circles removed for ${r.name}`} onSave={(v) => save(r, { adjSmall: num(v) })} className="w-16" />
          </Line>
          <Line label="Big circles to remove">
            <EditCell value={r.typed.adjBig} label={`Big circles removed for ${r.name}`} onSave={(v) => save(r, { adjBig: num(v) })} className="w-16" />
          </Line>
          <p className="text-xs text-gray-500">Early-coming days left for next month: {c.early.next}</p>
        </section>

        <Advances r={r} d={d} onDone={done} />

        <section className="space-y-2">
          <h4 className="font-semibold">Corrections (only if needed)</h4>
          <Line label="Hold: days to cut next month instead">
            <EditCell value={r.holdDays} max={31} label={`Days on hold for ${r.name}`} onSave={(v) => save(r, { holdDays: num(v) })} className="w-16" />
          </Line>
          <Line label="Other days to cut">
            <EditCell value={r.otherDays} max={31} label={`Other days to cut for ${r.name}`} onSave={(v) => save(r, { otherDays: num(v) })} className="w-16" />
          </Line>
          <Line label="Total unpaid leave: your own number">
            <EditCell value={r.daysCut} max={31} edited={r.daysCut !== null} label={`Unpaid leave of ${r.name}`} onSave={(v) => save(r, { daysCut: num(v) })} className="w-16" />
          </Line>
          <p className="text-xs text-gray-500">Wrong attendance? Click the day above and mark it. The leave columns follow by themselves.</p>
        </section>

        <section className="space-y-2">
          <h4 className="font-semibold">Details</h4>
          <Line label="Office time">
            <EditCell text value={r.shift} label={`Office time of ${r.name}`} onSave={(v) => info({ shift: v as string | null })} className="w-56" />
          </Line>
          <Line label="Company">
            <EditCell text value={r.firm} label={`Company of ${r.name}`} list={[...new Set(d.rows.map((x) => x.firm).filter((x): x is string => !!x))]} onSave={(v) => info({ firm: v as string | null })} className="w-56" />
          </Line>
          <Line label="Other names on the report">
            <EditCell text value={r.aliases} label={`Other names of ${r.name}`} placeholder="comma between names" onSave={(v) => info({ aliases: v as string | null })} className="w-56" />
          </Line>
          <Line label="Early leaving (ED)">
            <EditCell value={r.earlyLeaving} label={`Early leaving of ${r.name}`} onSave={(v) => save(r, { earlyLeaving: num(v) })} className="w-16" />
          </Line>
        </section>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {r.employeeId && (
          <button onClick={() => mis.mutate(r.offMis)} disabled={mis.isPending} className="btn-secondary text-xs">
            {r.offMis ? `Put ${r.name} back on MIS` : `Remove ${r.name} from MIS`}
          </button>
        )}
        <button onClick={onHide} className="btn-secondary text-xs">
          Take {r.name} off the payroll
        </button>
        {mis.isError && <span className="text-xs text-red-600">{errText(mis.error, 'Could not save.')}</span>}
      </div>
    </div>
  );
}

/** The salary worked out step by step, with this person's own numbers. */
function Working({ r, d }: { r: SalaryRow; d: SalaryData }) {
  const x = r.result;
  const n = (v: number, one: string) => `${v} ${one}${Math.abs(v) === 1 ? '' : 's'}`;
  const parts: [string, number, string][] = [
    ...(r.leaveCut !== null ? ([['Leave deduction', r.leaveCut, `typed by you (automatic: ${x.autoLeaveCut})`]] as [string, number, string][]) : ([['Leave', x.attendanceDays, `${x.approved} approved + ${x.absentDays} absent − ${x.freeLeave} free day${x.fromBalance ? ` − ${x.fromBalance} from leave balance` : ''}`],
    ['Weekly off inside leave', r.weeklyOffs, r.weeklyOffDates.map(dayText).join(', ')],
    ['Opening balance below zero', x.owed, `opening leave balance −${x.owed}, cut this month`]] as [string, number, string][])),
    ['MIS', r.misDays, `${r.misBroughtForward} brought forward + ${n(r.redCircles, 'red circle')}, 5 = 1 day, ${r.misCarryForward} carried forward`],
    ...(['small', 'big'] as const).map((k): [string, number, string] => {
      const c = r.circles[k];
      return [`${k === 'small' ? 'Small' : 'Big'} late circles`, c.days, `${c.cf} brought forward + ${c.current} in ${d.circleMonth}${c.adjusted ? ` − ${c.adjusted} early` : ''} − ${c.waived} waived, ${k === 'small' ? 5 : 3} = 1 day, ${c.next} carried forward`];
    }),
    ['Other days', r.otherDays ?? 0, 'typed by you'],
    ['Hold from last month', r.heldBefore, 'put on hold last month, cut now'],
    ['Hold', -Math.min(x.allDays, r.holdDays ?? 0), 'not cut now, cut next month'],
  ];
  const used = parts.filter((p) => p[1] !== 0);
  const typed = r.daysCut !== null;
  return (
    <section className="space-y-2">
      <h4 className="font-semibold">How the actual salary is made</h4>
      <table className="text-sm">
        <tbody>
          {used.map(([label, days, why]) => (
            <tr key={label} className={cn(typed && 'text-gray-400')}>
              <td className="pr-6 py-0.5">{label}</td>
              <td className="pr-6 text-right tabular-nums">{n(days, 'day')}</td>
              <td className="text-xs text-gray-500">{why}</td>
            </tr>
          ))}
          <tr className="border-t border-gray-200 dark:border-gray-700 font-semibold">
            <td className="pr-6 py-1">Unpaid leave (total days cut)</td>
            <td className="pr-6 text-right tabular-nums">{n(x.daysCut, 'day')}</td>
            <td className="text-xs font-normal text-gray-500">{typed ? `typed by you (automatic: ${x.autoDays})` : used.length ? 'total of the lines above' : 'nothing to cut'}</td>
          </tr>
          {r.salary !== null && (
            <>
              <Money label="Monthly salary" v={r.salary} />
              <Money label="Amount cut" v={-(x.cutAmount ?? 0)} why={`${rs(r.salary)} ÷ ${d.dayDivisor} × ${n(x.daysCut, 'day')}`} />
              <Money label="NPS" v={-(r.nps ?? 0)} />
              <Money label="Advance deduction" v={-r.advance} why={r.advanceLedger.amount ? `${rs(r.advanceLedger.left)} left of ${rs(r.advanceLedger.amount)}` : undefined} />
              <tr className="border-t border-gray-200 dark:border-gray-700 font-bold text-emerald-700 dark:text-emerald-400">
                <td className="pr-6 py-1">Actual salary</td>
                <td className="pr-6 text-right tabular-nums">{rs(x.net)}</td>
                <td />
              </tr>
            </>
          )}
        </tbody>
      </table>
    </section>
  );
}

function Money({ label, v, why }: { label: string; v: number; why?: string }) {
  return (
    <tr>
      <td className="pr-6 py-0.5">{label}</td>
      <td className="pr-6 text-right tabular-nums">{v < 0 ? `− ${rs(-v)}` : rs(v + 0)}</td>
      <td className="text-xs text-gray-500">{why}</td>
    </tr>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-gray-600 dark:text-gray-400">{label}</span>
      {children}
    </div>
  );
}

function Advances({ r, d, onDone }: { r: SalaryRow; d: SalaryData; onDone: () => Promise<unknown> }) {
  const empty = { amount: '', monthly: '', startMonth: d.month, givenOn: '', department: '', approvedBy: '' };
  const [f, setF] = useState(empty);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = r.advanceLedger.items.filter((i) => i.active);
  const change = async (patch: { amount?: number | null; givenOn?: string | null }) => {
    setError(null);
    try {
      await api.put('/mis/salary/advance', { month: d.month, personId: r.personId, employeeId: r.employeeId, ...patch });
    } catch (e) {
      setError(errText(e, 'Could not save.'));
      throw e;
    }
    await onDone();
  };
  const add = useMutation({
    mutationFn: async () => api.post('/mis/salary/advance', { personId: r.personId, employeeId: r.employeeId, ...f, amount: Number(f.amount), monthly: Number(f.monthly) }),
    onSuccess: async () => {
      setF(empty);
      setAdding(false);
      await onDone();
    },
  });
  const remove = useMutation({ mutationFn: async (id: string) => api.delete(`/mis/salary/advance/${id}`), onSuccess: onDone });
  const field = (k: keyof typeof f, label: string, type = 'text', w = 'w-28') => (
    <label className="text-xs text-gray-500">
      {label}
      <input type={type} min={type === 'number' ? 1 : undefined} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} className={`block mt-0.5 ${w} px-2 py-1 text-sm text-gray-900 dark:text-gray-100 border border-gray-200 dark:border-gray-700 rounded-md bg-transparent`} />
    </label>
  );
  return (
    <section className="space-y-2">
      <h4 className="font-semibold">Advance recovery</h4>
      {r.advanceLedger.items.map((i) => (
        <p key={i.id} className="flex items-center gap-2">
          <span>
            {rs(i.amount)}{i.monthly > 0 && `, ${rs(i.monthly)} a month`} from {i.startMonth}
            {i.givenOn && ` · given on ${fullDate(i.givenOn)}`}
            {i.recovered > 0 && ` · ${rs(i.recovered)} paid back earlier`}
            {i.department && ` · ${i.department}`}
            {i.approvedBy && ` · approved by ${i.approvedBy}`}
          </span>
          {removing === i.id ? (
            <>
              <button onClick={() => remove.mutate(i.id)} disabled={remove.isPending} className="text-xs font-medium text-red-600 underline">
                Yes, remove it
              </button>
              <button onClick={() => setRemoving(null)} className="text-xs text-gray-500 underline">
                Keep
              </button>
            </>
          ) : (
            <button onClick={() => setRemoving(i.id)} aria-label={`Remove this advance of ${r.name}`} className="text-gray-400 hover:text-red-600">
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </p>
      ))}
      {running.length === 1 && (
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <Line label="Original advance">
            <EditCell value={running[0].amount} label={`Original advance of ${r.name}`} onSave={(v) => change({ amount: num(v) })} className="w-24" />
          </Line>
          <Line label="Advance date">
            <EditCell date value={running[0].givenOn} label={`Advance date of ${r.name}`} onSave={(v) => change({ givenOn: v as string | null })} className="w-36" />
          </Line>
        </div>
      )}
      {r.advanceLedger.history.length > 0 && (
        <table className="text-sm">
          <thead>
            <tr className="text-xs text-gray-500">
              {['Date', 'Pending', 'Deducted', 'Balance'].map((h, i) => (
                <th key={h} className={cn('font-medium pr-6 pb-1', i ? 'text-right' : 'text-left')}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {r.advanceLedger.history.map((h) => (
              <tr key={h.month}>
                <td className="pr-6 py-0.5">{fullDate(monthEnd(h.month))}</td>
                <td className="pr-6 text-right">{rs(h.open)}</td>
                <td className="pr-6 text-right text-red-600">{rs(h.deduct)}</td>
                <td className="pr-6 text-right font-semibold">{rs(h.left)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {r.advanceLedger.finish && <p className="text-xs text-gray-500">At this deduction it is fully paid back in the {monthYear(r.advanceLedger.finish)} salary.</p>}
      {running.length > 0 && !adding ? (
        <button onClick={() => setAdding(true)} className="text-xs text-gray-500 underline">
          Add another advance
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
          className="flex flex-wrap items-end gap-2 max-w-md"
        >
          {field('amount', 'Advance ₹', 'number', 'w-24')}
          {field('monthly', 'Cut a month ₹', 'number', 'w-24')}
          {field('givenOn', 'Advance date', 'date', 'w-36')}
          {field('startMonth', 'Cut from', 'month', 'w-36')}
          {field('department', 'Department')}
          {field('approvedBy', 'Approved by')}
          <button disabled={add.isPending || !f.amount || !f.monthly} className="btn-secondary text-xs">
            Add advance
          </button>
        </form>
      )}
      {(error || add.isError || remove.isError) && <p className="text-xs text-red-600">{error ?? errText(add.error ?? remove.error, 'Could not save.')}</p>}
    </section>
  );
}
