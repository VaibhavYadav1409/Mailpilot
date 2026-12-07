'use client';

import { useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2, Send } from 'lucide-react';
import api from '@/services/api';
import { cn } from '@/utils/cn';

export interface Person {
  employeeId: string;
  name: string;
}
export interface LabSettings {
  testEmails: string;
  sender: { from: string | null; canSend: boolean; problem: string | null } | null;
  people: Person[];
}

export const errText = (e: unknown, fallback = 'Something went wrong.') => (e as any)?.response?.data?.error ?? fallback;
export const dmy = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : '—');
export const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) : '—';

/** Card with the feature's name, what the live version would do, and a TEST badge. */
export function Panel({ title, live, children, actions }: { title: string; live: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="glass-card p-5 space-y-4">
      <div className="flex flex-wrap items-start gap-3">
        <div className="flex-1 min-w-[260px]">
          <h2 className="text-base font-semibold flex items-center gap-2">
            {title}
            <span className="text-[10px] font-bold tracking-wide px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">TEST</span>
          </h2>
          <p className="text-xs text-gray-500 mt-1">
            <b>When live:</b> {live}
          </p>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

export function Loading({ text = 'Working…' }: { text?: string }) {
  return (
    <div className="py-8 flex items-center justify-center gap-2 text-sm text-gray-500">
      <Loader2 className="w-4 h-4 animate-spin" /> {text}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="text-sm text-red-700 dark:text-red-400 flex items-start gap-2">
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {errText(error)}
    </div>
  );
}

export function PersonPicker({ people, value, onChange, placeholder = 'Pick a person' }: { people: Person[]; value: string; onChange: (id: string) => void; placeholder?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="px-3 py-2 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent text-sm min-w-[200px]">
      <option value="">{placeholder}</option>
      {people.map((p) => (
        <option key={p.employeeId} value={p.employeeId}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

/** "Send test to me" — only to the lab's test address. */
export function SendTestButton({ path, body, disabled, testEmails }: { path: string; body?: unknown; disabled?: boolean; testEmails: string }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const send = useMutation({
    mutationFn: async () => (await api.post<{ sentTo: string[] }>(path, body ?? {})).data,
    onSuccess: (d) => setMsg({ ok: true, text: `Test sent to ${d.sentTo.join(', ')}.` }),
    onError: (e) => setMsg({ ok: false, text: errText(e) }),
  });
  return (
    <span className="inline-flex items-center gap-2">
      <button onClick={() => send.mutate()} disabled={disabled || send.isPending || !testEmails} title={!testEmails ? 'Set a test email address first (top of the page).' : undefined} className="btn-secondary text-sm flex items-center gap-1.5 disabled:opacity-50">
        {send.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
        Send test to {testEmails ? testEmails.split(',')[0] : 'me'}
      </button>
      {msg && (
        <span className={cn('text-xs flex items-center gap-1', msg.ok ? 'text-emerald-600' : 'text-red-600')}>
          {msg.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />} {msg.text}
        </span>
      )}
    </span>
  );
}

/** Email preview in a sandboxed frame. */
export function EmailPreview({ subject, html }: { subject: string; html: string }) {
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-800 overflow-hidden">
      <div className="px-3 py-2 text-xs bg-gray-50 dark:bg-white/5 border-b border-gray-200 dark:border-gray-800">
        <span className="text-gray-500">Subject:</span> <b>{subject}</b>
      </div>
      <iframe title="Email preview" sandbox="" srcDoc={html} className="w-full h-[420px] bg-white" />
    </div>
  );
}

export function Table({ head, rows, empty = 'Nothing to show.' }: { head: string[]; rows: ReactNode[][]; empty?: string }) {
  if (!rows.length) return <p className="text-sm text-gray-500 py-4 text-center">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-gray-500 border-b border-gray-100 dark:border-gray-800">
            {head.map((h) => (
              <th key={h} className="py-2 pr-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-gray-50 dark:border-gray-900 align-top">
              {r.map((c, j) => (
                <td key={j} className="py-2 pr-3">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
