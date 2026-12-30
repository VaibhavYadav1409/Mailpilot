'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Mail } from 'lucide-react';
import api from '@/services/api';
import { errText, fullDate } from './salaryApi';

interface MailSettings {
  enabled: boolean;
  emails: string;
  saved: boolean;
  sendTime: string;
  nextDate: string;
  lastMonth: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  from: string | null;
  problem: string | null;
}

/** The salary sheet emailed to management on the last working day of every month. Backend: services/payrollEmail.ts. */
export function PayrollMail({ month, title }: { month: string; title: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['payroll-email'], queryFn: async () => (await api.get<MailSettings>('/mis/salary/email')).data });
  const s = q.data;
  const [emails, setEmails] = useState('');
  const [time, setTime] = useState('19:00');
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!s) return;
    setEmails(s.emails);
    setTime(s.sendTime);
  }, [s]);
  useEffect(() => setAsking(false), [month]);
  const save = useMutation({
    mutationFn: async (enabled: boolean) => api.put('/mis/salary/email', { enabled, emails, sendTime: time }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['payroll-email'] }),
  });
  const send = useMutation({
    mutationFn: async () => (await api.post<{ to: string[] }>('/mis/salary/email/send', { month })).data,
    onSuccess: () => setAsking(false),
  });
  if (!s) return q.error ? <p className="text-sm text-red-600">{errText(q.error, 'Could not load the month-end email.')}</p> : null;
  const changed = emails.trim() !== s.emails.trim() || time !== s.sendTime;
  return (
    <div className="glass-card p-4 text-sm space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Mail className="w-4 h-4 text-primary" />
        <p className="font-semibold">Email this salary sheet every month</p>
        <span className={s.enabled ? 'text-emerald-600 font-medium' : 'text-gray-500'}>{s.enabled ? `On. Next: ${fullDate(s.nextDate)}, ${s.sendTime}` : 'Off'}</span>
      </div>
      <p className="text-gray-500">On the last working day of every month, MailPilot makes the Excel and emails it by itself{s.from ? ` from ${s.from}` : ''}.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex-1 min-w-[280px] text-xs text-gray-500">
          Send to (comma between addresses)
          <input value={emails} onChange={(e) => setEmails(e.target.value)} className="mt-1 block w-full px-3 py-2 text-sm text-gray-900 dark:text-gray-100 border border-gray-200 dark:border-gray-700 rounded-lg bg-transparent" />
        </label>
        <label className="text-xs text-gray-500">
          Time (IST)
          <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className="mt-1 block px-3 py-2 text-sm text-gray-900 dark:text-gray-100 border border-gray-200 dark:border-gray-700 rounded-lg bg-transparent" />
        </label>
        {s.enabled ? (
          <>
            <button onClick={() => save.mutate(true)} disabled={save.isPending || !changed} className="btn-primary text-sm">
              Save
            </button>
            <button onClick={() => save.mutate(false)} disabled={save.isPending} className="btn-secondary text-sm">
              Turn off
            </button>
          </>
        ) : (
          <button onClick={() => save.mutate(true)} disabled={save.isPending || !emails.trim()} className="btn-primary text-sm">
            Turn on
          </button>
        )}
      </div>
      {s.saved && (
        <div className="flex flex-wrap items-center gap-3">
          {asking ? (
            <>
              <span>
                Send the {title} sheet now to <b>{s.emails}</b>?
              </span>
              <button onClick={() => send.mutate()} disabled={send.isPending} className="btn-primary text-xs flex items-center gap-1.5">
                {send.isPending && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Yes, send
              </button>
              <button onClick={() => setAsking(false)} disabled={send.isPending} className="btn-secondary text-xs">
                Cancel
              </button>
            </>
          ) : (
            <button
              onClick={() => {
                send.reset();
                setAsking(true);
              }}
              disabled={changed}
              className="btn-secondary text-xs"
            >
              Send {title} now
            </button>
          )}
          {send.isSuccess && <span className="text-emerald-600">Sent to {send.data.to.join(', ')}.</span>}
          {s.lastSentAt && (
            <span className="text-xs text-gray-500">
              Last month-end email: {s.lastMonth}, sent {new Date(s.lastSentAt).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
        </div>
      )}
      {(s.problem || s.lastError) && <p className="text-red-600">{s.problem ?? `The last try failed: ${s.lastError} MailPilot tries again every hour for 3 days.`}</p>}
      {(save.isError || send.isError) && <p className="text-red-600">{errText(save.error ?? send.error, 'Could not do that. Please try again.')}</p>}
    </div>
  );
}
