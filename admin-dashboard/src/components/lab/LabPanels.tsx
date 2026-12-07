'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Loader2, Play, Save } from 'lucide-react';
import api from '@/services/api';
import { cn } from '@/utils/cn';
import { EmailPreview, ErrorBox, Loading, Panel, PersonPicker, SendTestButton, Table, dmy, errText, when, type LabSettings } from './labCommon';

/* The 9 December features, sandboxed. Backend: routes/lab.ts + services/lab/labService.ts. */

// ---------------------------------------------------------------- 1 Stuck tasks
export function StuckPanel({ s }: { s: LabSettings }) {
  const [id, setId] = useState('');
  const run = useMutation({ mutationFn: async () => (await api.get(`/lab/stuck`, { params: { employeeId: id } })).data as any });
  const d = run.data;
  return (
    <Panel
      title="1 · Stuck-Task Red Flag — dry run"
      live='Already live for the people ticked on the Stuck Tasks page. This tab only shows what it WOULD find for anyone — no record, no writing, no email.'
      actions={
        <>
          <PersonPicker people={s.people} value={id} onChange={setId} />
          <button onClick={() => run.mutate()} disabled={!id || run.isPending} className="btn-primary text-sm flex items-center gap-1.5">
            {run.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />} Check
          </button>
        </>
      }
    >
      {run.isPending && <Loading text="Reading the MIS file…" />}
      <ErrorBox error={run.error} />
      {d && (
        <div className="space-y-3 text-sm">
          <p className="text-xs text-gray-500">
            Live mode: <b>{d.liveMode}</b> · writing for: <b>{d.liveFor}</b> · stuck after <b>{d.threshold}</b> working days.
          </p>
          {d.files.map((f: any) => (
            <div key={f.file}>
              <p className="font-medium">{f.file}</p>
              {f.error ? (
                <p className="text-red-600 text-xs">{f.error}</p>
              ) : (
                <Table
                  head={['Task', 'Pending since', 'Days', 'Last entry', 'Would write in']}
                  rows={f.tasks.map((t: any) => [t.task, dmy(t.since), <b key="d" className="text-red-600">{t.days}</b>, `"${t.lastText}" (${t.lastCell})`, t.target ? `${t.target.sheet}!${t.target.cell} (${dmy(t.targetDate)})` : `"MailPilot Flags" sheet — ${t.noBoxReason}`])}
                  empty={`No stuck tasks as of ${dmy(f.endDate)}.`}
                />
              )}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 2 CEO digest
export function DigestPanel({ s }: { s: LabSettings }) {
  const q = useQuery({ queryKey: ['lab-digest'], queryFn: async () => (await api.get('/lab/digest')).data as any, staleTime: 60_000 });
  return (
    <Panel
      title="2 · CEO daily digest"
      live="One email to the CEO every working morning: yesterday's MIS, client mail unreplied 24h+, stuck tasks, today's leave and anything broken."
      actions={
        <>
          <button onClick={() => q.refetch()} className="btn-secondary text-sm">
            Refresh
          </button>
          <SendTestButton path="/lab/digest/send-test" testEmails={s.testEmails} />
        </>
      }
    >
      {q.isLoading ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : q.data && <EmailPreview subject={q.data.subject} html={q.data.html} />}
    </Panel>
  );
}

// ---------------------------------------------------------------- 3 Reply-time alerts
export function RepliesPanel({ s }: { s: LabSettings }) {
  const [hours, setHours] = useState(24);
  const q = useQuery({ queryKey: ['lab-replies', hours], queryFn: async () => (await api.get('/lab/replies', { params: { hours } })).data as any });
  return (
    <Panel
      title="3 · Reply-time alerts"
      live="When a client email waits longer than the set hours without a reply, the department head gets one email listing them."
      actions={
        <>
          <label className="text-sm flex items-center gap-2">
            Waiting more than
            <select value={hours} onChange={(e) => setHours(Number(e.target.value))} className="px-2 py-1.5 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm">
              {[4, 8, 24, 48, 72].map((h) => (
                <option key={h} value={h}>
                  {h} hours
                </option>
              ))}
            </select>
          </label>
          <SendTestButton path="/lab/replies/send-test" body={{ hours }} testEmails={s.testEmails} />
        </>
      }
    >
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm">
            <b>{q.data.total}</b> client email(s) waiting more than {q.data.hours} hours (last 30 days).
          </p>
          {q.data.groups.map((g: any) => (
            <div key={g.department + g.head}>
              <p className="text-sm font-medium">
                {g.department} → alert to <b>{g.head}</b>
                {g.headEmail ? ` (${g.headEmail})` : ''} · {g.mails.length}
              </p>
              <Table head={['Mailbox', 'From', 'Subject', 'Waiting']} rows={g.mails.slice(0, 15).map((m: any) => [`${m.owner}`, m.from, m.subject, `${m.hours} h`])} />
              {g.mails.length > 15 && <p className="text-xs text-gray-500">+{g.mails.length - 15} more</p>}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 4 11:00 AM reminder
export function NudgePanel({ s }: { s: LabSettings }) {
  const q = useQuery({ queryKey: ['lab-nudge'], queryFn: async () => (await api.get('/lab/nudge')).data as any });
  return (
    <Panel
      title="4 · Second MIS reminder at 11:00 AM"
      live="At 11:00 AM, one hour before the 12:00 PM deadline, anyone whose MIS is still incomplete gets a short final reminder (after the 9:30 MIS Alert)."
      actions={
        <>
          <button onClick={() => q.refetch()} className="btn-secondary text-sm">
            Refresh
          </button>
          <SendTestButton path="/lab/nudge/send-test" testEmails={s.testEmails} />
        </>
      }
    >
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <div className="grid lg:grid-cols-2 gap-4">
          <div>
            <p className="text-sm mb-2">
              MIS for <b>{dmy(q.data.misDay)}</b>, deadline {dmy(q.data.deadline)} 12:00 PM. If it ran now, <b>{q.data.wouldGet.length}</b> people would get it:
            </p>
            <Table head={['Name', 'Status', 'Blank boxes']} rows={q.data.wouldGet.map((p: any) => [p.name, p.status === 'MISSING' ? 'Not filled' : 'Incomplete', p.blanks])} empty="Nobody — everyone due is complete." />
          </div>
          <EmailPreview subject={q.data.preview.subject} html={q.data.preview.html} />
        </div>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 5 My Month
const CODE_CLS: Record<string, string> = {
  NC: 'bg-emerald-500 text-white',
  CM: 'bg-red-600 text-white',
  IN: 'bg-red-400 text-white',
  OL: 'bg-blue-500 text-white',
  EL: 'bg-purple-500 text-white',
  A: 'bg-gray-700 text-white',
};
export function MyMonthPanel({ s }: { s: LabSettings }) {
  const [id, setId] = useState('');
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const q = useQuery({ queryKey: ['lab-month', id, month], enabled: !!id, queryFn: async () => (await api.get('/lab/my-month', { params: { employeeId: id, month } })).data as any });
  const d = q.data;
  return (
    <Panel
      title='5 · Employee "My Month" view'
      live="Each employee sees this page in the staff portal: their own circles this month, how much salary will be cut so far, and their stuck tasks."
      actions={
        <>
          <PersonPicker people={s.people} value={id} onChange={setId} placeholder="See it as…" />
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm" />
        </>
      }
    >
      {!id ? (
        <p className="text-sm text-gray-500">Pick a person to see exactly what they would see.</p>
      ) : q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        d && (
          <div className="rounded-xl border border-gray-200 dark:border-gray-800 p-4 space-y-4 max-w-3xl">
            <div>
              <p className="text-lg font-semibold">Hi {d.name.split(' ')[0]} — your MIS in {new Date(`${d.month}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</p>
              <p className={cn('text-sm mt-1', d.summary.deductionDays ? 'text-red-600 font-medium' : 'text-gray-600 dark:text-gray-400')}>{d.summary.message}</p>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
              {[
                ['Complete', d.counts.complete, 'text-emerald-600'],
                ['Red circles', d.counts.red, 'text-red-600'],
                ['Leave', d.counts.leave, 'text-blue-600'],
                ['Salary days cut', d.summary.deductionDays, 'text-red-700'],
              ].map(([l, n, c]) => (
                <div key={l as string} className="rounded-lg bg-gray-50 dark:bg-white/5 p-3">
                  <div className={cn('text-2xl font-bold', c as string)}>{n as number}</div>
                  <div className="text-xs text-gray-500">{l as string}</div>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap gap-1">
              {d.days.map((x: any) => (
                <div
                  key={x.date}
                  title={`${dmy(x.date)} ${x.dow}${x.offName ? ` — ${x.offName}` : ''}${x.reason ? ` — ${x.reason}` : ''}`}
                  className={cn('w-10 h-12 rounded-md flex flex-col items-center justify-center text-[11px]', x.code ? CODE_CLS[x.code] ?? 'bg-gray-200 dark:bg-gray-700' : x.isOff ? 'bg-gray-100 dark:bg-gray-800 text-gray-400' : 'border border-dashed border-gray-300 text-gray-400')}
                >
                  <span className="font-semibold">{Number(x.date.slice(8))}</span>
                  <span>{x.code ?? (x.isOff ? 'off' : '—')}</span>
                </div>
              ))}
            </div>
            {d.stuck.length > 0 && (
              <div>
                <p className="text-sm font-medium text-red-600">Tasks still &quot;to be done&quot;</p>
                <ul className="text-sm list-disc ml-5">
                  {d.stuck.map((t: any) => (
                    <li key={t.task + t.since}>
                      {t.task} — since {dmy(t.since)} ({t.days} working days)
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 6 Payroll
export function PayrollPanel() {
  const prev = new Date();
  prev.setUTCDate(1);
  prev.setUTCMonth(prev.getUTCMonth() - 1);
  const [month, setMonth] = useState(prev.toISOString().slice(0, 7));
  const q = useQuery({ queryKey: ['lab-payroll', month], queryFn: async () => (await api.get('/lab/payroll', { params: { month } })).data as any });
  const dl = useMutation({
    mutationFn: async () => {
      const r = await api.get('/lab/payroll.xlsx', { params: { month }, responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `MIS PAYROLL ${month} (TEST).xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  return (
    <Panel
      title="6 · Monthly payroll export"
      live="On the 1st of each month, accounts gets an Excel of last month's salary days to cut (every 5 red circles = 1 day), with leave counts."
      actions={
        <>
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="px-2 py-1.5 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm" />
          <button onClick={() => dl.mutate()} disabled={dl.isPending} className="btn-primary text-sm flex items-center gap-1.5">
            {dl.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Download Excel
          </button>
        </>
      }
    >
      <ErrorBox error={dl.error} />
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <Table
          head={['Name', 'Red circles', 'Salary days to cut', 'Complete', 'Planned leave', 'Emergency leave', 'Absent']}
          rows={q.data.rows.map((r: any) => [r.name, r.redCircles, <b key="d" className={r.deductionDays ? 'text-red-600' : ''}>{r.deductionDays}</b>, r.complete, r.plannedLeave, r.emergencyLeave, r.absent])}
        />
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 7 Same as yesterday
export function CopiedPanel({ s }: { s: LabSettings }) {
  const [id, setId] = useState('');
  const run = useMutation({ mutationFn: async () => (await api.get('/lab/copied', { params: { employeeId: id || undefined } })).data as any });
  return (
    <Panel
      title="7 · Same-as-yesterday check"
      live='Flags an MIS where most written entries are word-for-word the same as the day before (routine answers like "Nil", "Done" and numbers are ignored). Report only — no red circle.'
      actions={
        <>
          <PersonPicker people={s.people} value={id} onChange={setId} placeholder="Everyone" />
          <button onClick={() => run.mutate()} disabled={run.isPending} className="btn-primary text-sm flex items-center gap-1.5">
            {run.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />} Check
          </button>
        </>
      }
    >
      {run.isPending && <Loading text={id ? 'Reading the file…' : 'Reading every MIS file — about 1–2 minutes…'} />}
      <ErrorBox error={run.error} />
      {run.data && (
        <Table
          head={['Name', 'Day vs day before', 'Same text', 'Examples']}
          rows={run.data.results.map((r: any) =>
            r.error
              ? [r.name, '—', <span key="e" className="text-red-600 text-xs">{r.error}</span>, '']
              : [
                  r.name,
                  `${dmy(r.result.date)} vs ${dmy(r.result.previous)}`,
                  <b key="p" className={r.result.flagged ? 'text-red-600' : 'text-gray-600'}>
                    {r.result.identical}/{r.result.compared} ({r.result.pct}%){r.result.flagged ? ' — flagged' : ''}
                  </b>,
                  <span key="x" className="text-xs text-gray-500">{r.result.examples.slice(0, 3).map((e: any) => `${e.task}: "${e.text.slice(0, 50)}"`).join(' · ')}</span>,
                ],
          )}
        />
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 8 Mailboxes
export function MailboxPanel({ s }: { s: LabSettings }) {
  const q = useQuery({ queryKey: ['lab-mailboxes'], queryFn: async () => (await api.get('/lab/mailboxes')).data as any });
  return (
    <Panel
      title="8 · Mailbox reconnect alert"
      live="As soon as a mailbox or the MIS account stops working (password changed, access lost, no sync for 6 hours), admins get an email saying which one and how to fix it."
      actions={
        <>
          <button onClick={() => q.refetch()} className="btn-secondary text-sm">
            Refresh
          </button>
          <SendTestButton path="/lab/mailboxes/send-test" testEmails={s.testEmails} />
        </>
      }
    >
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <div className="space-y-3">
          {q.data.misProblems.map((p: any) => (
            <p key={p.id} className="text-sm text-red-700 dark:text-red-400">
              <b>MIS account {q.data.misAccount}:</b> {p.title} — {p.action}
            </p>
          ))}
          <p className="text-sm">
            <b>{q.data.problems.length}</b> of {q.data.rows.length} mailboxes need attention.
          </p>
          <Table
            head={['Mailbox', 'Owner', 'Status', 'Last sync', 'Problem']}
            rows={q.data.rows.map((r: any) => [r.mailbox, r.owner, r.status, when(r.lastSyncedAt), r.problem ? <span key="p" className="text-red-600 text-xs">{r.problem}</span> : <span key="ok" className="text-emerald-600 text-xs">OK</span>])}
          />
        </div>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------- 9 Holidays 2027
const EFFECT: Record<string, string> = { WORKING_DAY_OFF: 'Weekday — office closed', SATURDAY: 'Working Saturday — office closed', SECOND_SATURDAY: '2nd Saturday — off anyway', SUNDAY: 'Sunday — off anyway' };
export function HolidaysPanel() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['lab-holidays'], queryFn: async () => (await api.get('/lab/holidays-2027')).data as any });
  const [text, setText] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => (await api.put('/lab/holidays-2027', { text: text ?? q.data.text })).data,
    onSuccess: (d) => {
      qc.setQueryData(['lab-holidays'], d);
      setText(null);
    },
  });
  const d = q.data;
  return (
    <Panel title="9 · 2027 holiday calendar (draft)" live="On 1 Jan 2027 these become MailPilot's holidays: no MIS due, no red circles, deadlines move to the next working day. This draft does NOT change the live calendar.">
      {q.isLoading ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : (
        <div className="grid lg:grid-cols-2 gap-5">
          <div className="space-y-2">
            <p className={cn('text-xs', d.isTentative ? 'text-amber-700 dark:text-amber-400' : 'text-gray-500')}>{d.isTentative ? `⚠ ${d.source}` : `Draft saved ${when(d.savedAt)}.`}</p>
            <textarea value={text ?? d.text} onChange={(e) => setText(e.target.value)} rows={20} className="w-full font-mono text-xs px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent" />
            <div className="flex items-center gap-3">
              <button onClick={() => save.mutate()} disabled={save.isPending || text === null} className="btn-primary text-sm flex items-center gap-1.5">
                {save.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save draft
              </button>
              {save.error && <span className="text-xs text-red-600">{errText(save.error)}</span>}
            </div>
            <p className="text-xs text-gray-500">One per line: &quot;2027-01-26 Republic Day&quot; or &quot;26/01/2027 Republic Day&quot;. Company holidays already added for 2027 in the live calendar: {d.liveCount}.</p>
          </div>
          <div className="space-y-2">
            <p className="text-sm">
              <b>{d.rows.length}</b> holidays · <b className="text-red-600">{d.workingDaysLost}</b> working days closed · <b>{d.workingDays}</b> working days in 2027 (Sundays and 2nd Saturdays off).
            </p>
            <Table head={['Date', 'Day', 'Holiday', 'For staff']} rows={d.rows.map((r: any) => [dmy(r.date), r.weekday, r.name, <span key="e" className={cn('text-xs', r.effect === 'WORKING_DAY_OFF' || r.effect === 'SATURDAY' ? 'text-red-600' : 'text-gray-500')}>{EFFECT[r.effect]}</span>])} />
          </div>
        </div>
      )}
    </Panel>
  );
}
