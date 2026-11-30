'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ExternalLink, Link2, Loader2, Play, Save, ShieldCheck, X } from 'lucide-react';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { cn } from '@/utils/cn';

/** Stuck-Task Red Flag — backend/src/services/misStuckJob.ts. */
type Mode = 'OFF' | 'PREVIEW' | 'WRITE';
type Status = 'PREVIEW' | 'WAITING' | 'WRITTEN' | 'ON_FLAGS_SHEET' | 'FAILED' | 'RESOLVED' | 'EXPIRED';

interface Task {
  id: string;
  employeeId: string;
  name: string;
  file: string;
  fileUrl: string | null;
  task: string;
  sinceDate: string;
  lastDate: string;
  days: number;
  lastText: string | null;
  lastCell: string | null;
  sheet: string;
  status: Status;
  targetDate: string | null;
  targetSheet: string | null;
  targetCell: string | null;
  flagsRow: number | null;
  note: string | null;
  emailedAt: string | null;
  resolvedAt: string | null;
  resolvedNote: string | null;
}
interface RunSummary {
  at: string;
  trigger: string;
  checkedFiles: number;
  found: number;
  written: number;
  onFlagsSheet: number;
  waiting: number;
  preview: number;
  resolved: number;
  emailed: number;
  errors: string[];
  note: string | null;
}
interface Data {
  settings: {
    mode: Mode;
    writeAll: boolean;
    writeFor: string[];
    threshold: number;
    phrases: string;
    defaultPhrases: string;
    emailEmployee: boolean;
    lastRunAt: string | null;
    lastRunSummary: RunSummary | null;
  };
  connection: { accountEmail: string; status: string; canWrite: boolean } | null;
  people: { employeeId: string; name: string }[];
  tasks: Task[];
}

const errText = (e: unknown, fallback: string) => (e as any)?.response?.data?.error ?? fallback;
const dmy = (d: string | null) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : '—');
const when = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });

const STATUS: Record<Status, { text: string; cls: string }> = {
  PREVIEW: { text: 'Test mode — not written', cls: 'bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-300' },
  WAITING: { text: 'Waiting for the box', cls: 'bg-amber-500/10 text-amber-700 dark:text-amber-300' },
  WRITTEN: { text: 'Red reminder written', cls: 'bg-red-500/10 text-red-700 dark:text-red-400' },
  ON_FLAGS_SHEET: { text: 'On "MailPilot Flags" sheet', cls: 'bg-red-500/10 text-red-700 dark:text-red-400' },
  FAILED: { text: 'Could not write', cls: 'bg-amber-500/10 text-amber-800 dark:text-amber-300' },
  RESOLVED: { text: 'Updated — resolved', cls: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  EXPIRED: { text: 'Closed', cls: 'bg-gray-100 dark:bg-gray-800 text-gray-500' },
};
const OPEN: Status[] = ['PREVIEW', 'WAITING', 'WRITTEN', 'ON_FLAGS_SHEET', 'FAILED'];

function where(t: Task): string {
  if (t.status === 'WRITTEN') return `${t.targetSheet}!${t.targetCell} (${dmy(t.targetDate)})`;
  if (t.status === 'ON_FLAGS_SHEET') return `"MailPilot Flags" sheet, row ${t.flagsRow}`;
  if (t.status === 'PREVIEW') return t.targetCell ? `Would write in ${t.targetSheet}!${t.targetCell} (${dmy(t.targetDate)})` : 'Would go on the "MailPilot Flags" sheet';
  return t.note ?? '—';
}

export default function StuckTasksPage() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery({ queryKey: ['mis-stuck'], queryFn: async () => (await api.get<Data>('/mis/stuck')).data });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [show, setShow] = useState<'open' | 'closed'>('open');

  // Back from Microsoft's "Allow writing" sign-in.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('mis') === 'connected') setMsg({ ok: true, text: `Connected ${q.get('account') ?? ''}. MailPilot can now write its reminders.` });
    else if (q.get('misError')) setMsg({ ok: false, text: `Microsoft sign-in failed: ${q.get('misError')}` });
    if (q.has('mis') || q.has('misError')) {
      window.history.replaceState(null, '', window.location.pathname);
      qc.invalidateQueries({ queryKey: ['mis-stuck'] });
    }
  }, [qc]);

  const run = useMutation({
    mutationFn: async () => (await api.post<Data & { summary: RunSummary }>('/mis/stuck/run')).data,
    onSuccess: (d) => {
      qc.setQueryData(['mis-stuck'], d);
      const s = d.summary;
      setMsg({
        ok: !s.errors.length,
        text: `Checked ${s.checkedFiles} file(s): ${s.found} stuck task(s) — ${s.written} written in the box, ${s.onFlagsSheet} on the flags sheet, ${s.waiting} waiting, ${s.preview} test-mode only, ${s.resolved} resolved.${s.note ? ` ${s.note}` : ''}${s.errors.length ? ` Problems: ${s.errors.slice(0, 3).join(' · ')}` : ''}`,
      });
    },
    onError: (e) => setMsg({ ok: false, text: errText(e, 'Could not run. Please try again.') }),
  });
  const close = useMutation({
    mutationFn: async (id: string) => (await api.post<Data>(`/mis/stuck/${id}/close`)).data,
    onSuccess: (d) => qc.setQueryData(['mis-stuck'], d),
    onError: (e) => setMsg({ ok: false, text: errText(e, 'Could not close it.') }),
  });

  const tasks = useMemo(() => (data?.tasks ?? []).filter((t) => (show === 'open' ? OPEN.includes(t.status) : !OPEN.includes(t.status))), [data, show]);
  const openCount = (data?.tasks ?? []).filter((t) => OPEN.includes(t.status)).length;

  const confirmRun = () => {
    const writing = data?.settings.mode === 'WRITE' && data.connection?.canWrite;
    if (!writing || window.confirm('Writing is ON: MailPilot will write red reminders into the MIS files now (and email the staff, if switched on). Continue?')) run.mutate();
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 max-w-[1200px]">
      <PageHeader
        eyebrow="MIS"
        title="Stuck Tasks"
        subtitle={'When someone writes "to be done" against the same task for several working days in a row, MailPilot writes a red reminder in that task\'s box for the next working day — at the 12:00 PM MIS deadline.'}
        actions={
          <button onClick={confirmRun} disabled={run.isPending || !data?.connection} className="btn-primary flex items-center gap-2">
            {run.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            Check now
          </button>
        }
      />

      {msg && (
        <div className={cn('glass-card p-3 text-sm flex items-start gap-2', msg.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400')}>
          {msg.ok ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" /> : <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />}
          <span className="flex-1">{msg.text}</span>
          <button onClick={() => setMsg(null)} className="text-gray-400 hover:text-gray-600">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {isLoading || !data ? (
        <div className="glass-card p-8 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
        </div>
      ) : (
        <>
          <PermissionCard data={data} />
          <SettingsCard data={data} onSaved={(d) => qc.setQueryData(['mis-stuck'], d)} />

          <div className="glass-card p-5 space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-semibold flex-1">Stuck tasks</h2>
              {data.settings.lastRunAt && <span className="text-xs text-gray-500">Last checked {when(data.settings.lastRunAt)}</span>}
              <div className="flex rounded-lg border border-gray-200 dark:border-gray-800 overflow-hidden text-sm">
                {(['open', 'closed'] as const).map((k) => (
                  <button key={k} onClick={() => setShow(k)} className={cn('px-3 py-1.5', show === k ? 'bg-primary text-white' : 'hover:bg-gray-50 dark:hover:bg-white/5')}>
                    {k === 'open' ? `Open (${openCount})` : 'Resolved (30 days)'}
                  </button>
                ))}
              </div>
            </div>

            {tasks.length === 0 ? (
              <p className="text-sm text-gray-500 py-6 text-center">
                {show === 'open' ? (data.settings.mode === 'OFF' ? 'Switched off. Choose "Test mode" below and click "Check now" to see what MailPilot would find.' : 'No stuck tasks right now.') : 'Nothing resolved in the last 30 days.'}
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-gray-500 border-b border-gray-100 dark:border-gray-800">
                      <th className="py-2 pr-3">Employee</th>
                      <th className="py-2 pr-3">Task</th>
                      <th className="py-2 pr-3">Pending since</th>
                      <th className="py-2 pr-3 text-center">Working days</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Where</th>
                      <th className="py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {tasks.map((t) => (
                      <tr key={t.id} className="border-b border-gray-50 dark:border-gray-900 align-top">
                        <td className="py-2.5 pr-3">
                          <div className="font-medium">{t.name}</div>
                          {t.fileUrl ? (
                            <a href={t.fileUrl} target="_blank" rel="noreferrer" className="text-xs text-primary inline-flex items-center gap-1 hover:underline">
                              {t.file} <ExternalLink className="w-3 h-3" />
                            </a>
                          ) : (
                            <div className="text-xs text-gray-500">{t.file}</div>
                          )}
                        </td>
                        <td className="py-2.5 pr-3 max-w-[280px]">
                          <div>{t.task}</div>
                          <div className="text-xs text-gray-500">
                            Last: <span className="text-red-600 dark:text-red-400">&quot;{t.lastText ?? 'pending'}&quot;</span> on {dmy(t.lastDate)} ({t.sheet}!{t.lastCell})
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap">{dmy(t.sinceDate)}</td>
                        <td className="py-2.5 pr-3 text-center font-semibold text-red-600 dark:text-red-400">{t.days}</td>
                        <td className="py-2.5 pr-3">
                          <span className={cn('px-2 py-0.5 rounded-full text-xs whitespace-nowrap', STATUS[t.status].cls)}>{STATUS[t.status].text}</span>
                          {t.emailedAt && <div className="text-[11px] text-gray-500 mt-1">Emailed {when(t.emailedAt)}</div>}
                        </td>
                        <td className="py-2.5 pr-3 text-xs text-gray-600 dark:text-gray-400 max-w-[300px]">
                          {OPEN.includes(t.status) ? where(t) : t.resolvedNote}
                          {t.status === 'PREVIEW' && t.note && <div className="text-gray-500 mt-0.5">{t.note.split('.')[0]}.</div>}
                        </td>
                        <td className="py-2.5 text-right">
                          {OPEN.includes(t.status) && (
                            <button
                              onClick={() => window.confirm(`Close "${t.task}" for ${t.name}? MailPilot's red reminder (if any) is removed from the file.`) && close.mutate(t.id)}
                              disabled={close.isPending}
                              className="btn-secondary text-xs px-2.5 py-1"
                            >
                              Close
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function PermissionCard({ data }: { data: Data }) {
  const start = useMutation({
    mutationFn: async () => (await api.post<{ authUrl: string }>('/mis/connection/start', { page: 'mis-stuck', write: true })).data.authUrl,
    onSuccess: (url) => {
      window.location.href = url;
    },
  });
  const c = data.connection;
  const ok = !!c && c.canWrite && c.status !== 'NEEDS_RECONNECT';
  return (
    <div className={cn('glass-card p-5 flex flex-wrap items-start gap-4', ok ? '' : 'ring-1 ring-amber-300 dark:ring-amber-700')}>
      {ok ? <ShieldCheck className="w-6 h-6 text-emerald-600 shrink-0" /> : <AlertTriangle className="w-6 h-6 text-amber-500 shrink-0" />}
      <div className="flex-1 min-w-[260px] text-sm">
        <p className="font-semibold">{!c ? 'Microsoft account not connected' : ok ? 'Allowed to write reminders' : 'Read-only — writing not allowed yet'}</p>
        <p className="text-gray-600 dark:text-gray-400 mt-0.5">
          {!c ? (
            'Connect the Microsoft 365 account that has the MIS files first (Employees → MIS staff).'
          ) : ok ? (
            <>
              MailPilot writes as <b>{c.accountEmail}</b>. It only writes in an <b>empty</b> box (or on its own &quot;MailPilot Flags&quot; sheet) — it never changes what staff typed.
            </>
          ) : (
            <>
              <b>{c.accountEmail}</b> can read the MIS files but not edit them. Click &quot;Allow writing&quot; and sign in as {c.accountEmail}; Microsoft will ask to &quot;Have full access to your files&quot; — accept it.
              Test mode works without this.
            </>
          )}
        </p>
        {start.isError && <p className="text-xs text-red-600 mt-1">{errText(start.error, 'Could not start Microsoft sign-in.')}</p>}
      </div>
      {c && !ok && (
        <button onClick={() => start.mutate()} disabled={start.isPending} className="btn-primary flex items-center gap-2">
          {start.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
          Allow writing
        </button>
      )}
    </div>
  );
}

function SettingsCard({ data, onSaved }: { data: Data; onSaved: (d: Data) => void }) {
  const s = data.settings;
  const [mode, setMode] = useState<Mode>(s.mode);
  const [writeAll, setWriteAll] = useState(s.writeAll);
  const [writeFor, setWriteFor] = useState<Set<string>>(new Set(s.writeFor));
  const [threshold, setThreshold] = useState(String(s.threshold));
  const [phrases, setPhrases] = useState(s.phrases);
  const [emailEmployee, setEmailEmployee] = useState(s.emailEmployee);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const save = useMutation({
    mutationFn: async () =>
      (
        await api.put<Data>('/mis/stuck/settings', {
          mode,
          writeAll,
          writeFor: [...writeFor],
          threshold: Number(threshold),
          phrases,
          emailEmployee,
        })
      ).data,
    onSuccess: (d) => {
      onSaved(d);
      setErr(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    },
    onError: (e) => setErr(errText(e, 'Could not save.')),
  });

  const MODES: { k: Mode; label: string; hint: string }[] = [
    { k: 'OFF', label: 'Off', hint: 'Nothing runs.' },
    { k: 'PREVIEW', label: 'Test mode', hint: 'Finds stuck tasks and shows the box it would write in. Writes nothing, emails nobody.' },
    { k: 'WRITE', label: 'Write', hint: 'Writes the red reminders (for the people chosen below) and emails them.' },
  ];
  const toggle = (id: string) =>
    setWriteFor((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const input = 'px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm';

  return (
    <div className="glass-card p-5 space-y-5">
      <h2 className="text-base font-semibold">Settings</h2>

      <div className="space-y-2">
        <p className="text-xs font-medium text-gray-600 dark:text-gray-400">Mode</p>
        <div className="flex flex-wrap gap-2">
          {MODES.map((m) => (
            <button
              key={m.k}
              onClick={() => setMode(m.k)}
              className={cn('px-3 py-1.5 rounded-full border text-sm', mode === m.k ? 'bg-primary text-white border-primary' : 'border-gray-200 dark:border-gray-800 hover:border-primary')}
            >
              {m.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-gray-500">{MODES.find((m) => m.k === mode)?.hint}</p>
      </div>

      {mode === 'WRITE' && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-gray-600 dark:text-gray-400">Write for</p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={writeAll} onChange={(e) => setWriteAll(e.target.checked)} /> Everyone
          </label>
          {!writeAll && (
            <>
              <p className="text-xs text-gray-500">Start with one or two people, check their files, then add more. Everyone else stays in test mode.</p>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-1.5 max-h-56 overflow-y-auto">
                {data.people.map((p) => (
                  <label key={p.employeeId} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={writeFor.has(p.employeeId)} onChange={() => toggle(p.employeeId)} /> {p.name}
                  </label>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-5">
        <div className="space-y-1">
          <label className="text-xs font-medium text-gray-600 dark:text-gray-400">Stuck after how many working days in a row?</label>
          <input type="number" min={2} max={20} value={threshold} onChange={(e) => setThreshold(e.target.value)} className={cn(input, 'w-28 block')} />
          <p className="text-xs text-gray-500">Sundays, holidays, Saturday-offs, leave and days not filled at all are skipped.</p>
        </div>
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={emailEmployee} onChange={(e) => setEmailEmployee(e.target.checked)} /> Email the employee when a reminder is written
          </label>
          <p className="text-xs text-gray-500">HR sees every stuck task in the 12:00 PM MIS Status Report. A stuck task is not a red circle.</p>
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-xs font-medium text-gray-600 dark:text-gray-400">Words that mean &quot;not done yet&quot; (one per line)</label>
        <textarea value={phrases} onChange={(e) => setPhrases(e.target.value)} rows={5} placeholder={s.defaultPhrases} className={cn(input, 'w-full font-mono text-xs')} />
        <p className="text-xs text-gray-500">Leave empty to use the list shown. Small spelling mistakes (&quot;to be don&quot;) are caught. Counts like &quot;5 pending&quot; and &quot;no pending&quot; are ignored.</p>
      </div>

      <div className="flex items-center gap-3">
        <button onClick={() => save.mutate()} disabled={save.isPending} className="btn-primary flex items-center gap-2">
          {save.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save
        </button>
        {saved && <span className="text-sm text-emerald-600">Saved.</span>}
        {err && <span className="text-sm text-red-600">{err}</span>}
      </div>
    </div>
  );
}
