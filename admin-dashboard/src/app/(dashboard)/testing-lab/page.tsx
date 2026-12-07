'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FlaskConical, Loader2, Save } from 'lucide-react';
import api from '@/services/api';
import { PageHeader } from '@/components/layout/PageHeader';
import { cn } from '@/utils/cn';
import { Loading, errText, type LabSettings } from '@/components/lab/labCommon';
import { CopiedPanel, DigestPanel, HolidaysPanel, MailboxPanel, MyMonthPanel, NudgePanel, PayrollPanel, RepliesPanel, StuckPanel } from '@/components/lab/LabPanels';

/**
 * Testing Lab — the 9 December features, sandboxed: everything here reads the
 * live data but changes nothing, and its emails go only to the test address.
 */
const TABS = [
  { k: 'stuck', label: 'Stuck tasks' },
  { k: 'digest', label: 'CEO digest' },
  { k: 'replies', label: 'Reply alerts' },
  { k: 'nudge', label: '11 AM reminder' },
  { k: 'month', label: 'My Month' },
  { k: 'payroll', label: 'Payroll export' },
  { k: 'copied', label: 'Same as yesterday' },
  { k: 'mailboxes', label: 'Mailbox alerts' },
  { k: 'holidays', label: '2027 holidays' },
] as const;
type Tab = (typeof TABS)[number]['k'];

export default function TestingLabPage() {
  const [tab, setTab] = useState<Tab>('stuck');
  const q = useQuery({ queryKey: ['lab-settings'], queryFn: async () => (await api.get<LabSettings>('/lab/settings')).data });

  useEffect(() => {
    const h = window.location.hash.slice(1) as Tab;
    if (TABS.some((t) => t.k === h)) setTab(h);
  }, []);
  const pick = (k: Tab) => {
    setTab(k);
    window.history.replaceState(null, '', `#${k}`);
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-6 max-w-[1300px]">
      <PageHeader
        eyebrow="Testing"
        title="Testing Lab"
        subtitle="The 9 December features, ready to try. Everything here reads the real data but changes nothing: no employee is emailed, no MIS file, circle, leave or holiday is touched. Test emails go only to the address below."
      />

      {!q.data ? q.isLoading ? <Loading /> : <p className="text-sm text-red-600">{errText(q.error)}</p> : <TestAddress s={q.data} />}

      <div className="flex flex-wrap gap-1.5 border-b border-gray-200 dark:border-gray-800 pb-2">
        {TABS.map((t, i) => (
          <button
            key={t.k}
            onClick={() => pick(t.k)}
            className={cn('px-3 py-1.5 rounded-lg text-sm flex items-center gap-1.5', tab === t.k ? 'bg-primary text-white' : 'hover:bg-gray-100 dark:hover:bg-white/5 text-gray-700 dark:text-gray-300')}
          >
            <span className={cn('text-[10px] font-bold', tab === t.k ? 'text-white/80' : 'text-gray-400')}>{i + 1}</span>
            {t.label}
          </button>
        ))}
      </div>

      {q.data && (
        <>
          {tab === 'stuck' && <StuckPanel s={q.data} />}
          {tab === 'digest' && <DigestPanel s={q.data} />}
          {tab === 'replies' && <RepliesPanel s={q.data} />}
          {tab === 'nudge' && <NudgePanel s={q.data} />}
          {tab === 'month' && <MyMonthPanel s={q.data} />}
          {tab === 'payroll' && <PayrollPanel />}
          {tab === 'copied' && <CopiedPanel s={q.data} />}
          {tab === 'mailboxes' && <MailboxPanel s={q.data} />}
          {tab === 'holidays' && <HolidaysPanel />}
        </>
      )}
    </div>
  );
}

function TestAddress({ s }: { s: LabSettings }) {
  const qc = useQueryClient();
  const [value, setValue] = useState(s.testEmails);
  const save = useMutation({
    mutationFn: async () => (await api.put<LabSettings>('/lab/settings', { testEmails: value })).data,
    onSuccess: (d) => qc.setQueryData(['lab-settings'], d),
  });
  return (
    <div className="glass-card p-4 flex flex-wrap items-center gap-3 text-sm">
      <FlaskConical className="w-5 h-5 text-amber-600" />
      <span className="font-medium">Test emails go to:</span>
      <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="your-own@email.com" className="px-3 py-1.5 border border-gray-200 dark:border-gray-800 rounded-lg bg-transparent min-w-[260px]" />
      <button onClick={() => save.mutate()} disabled={save.isPending || value === s.testEmails} className="btn-primary text-sm flex items-center gap-1.5 disabled:opacity-50">
        {save.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save
      </button>
      {save.error && <span className="text-xs text-red-600">{errText(save.error)}</span>}
      <span className="text-xs text-gray-500 basis-full">
        Up to 3 addresses. An MIS staff member&apos;s address is refused, so a test can never reach staff.
        {s.sender && !s.sender.canSend && (
          <span className="text-red-600 inline-flex items-center gap-1 ml-1">
            <AlertTriangle className="w-3.5 h-3.5" /> Sending isn&apos;t working: {s.sender.problem}
          </span>
        )}
        {s.sender?.from && <> Sent from {s.sender.from}.</>}
      </span>
    </div>
  );
}
