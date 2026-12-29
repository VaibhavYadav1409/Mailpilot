'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import api from '@/services/api';
import { cn } from '@/utils/cn';
import { errText, type SalaryRow } from './salaryApi';

const ATT: Record<string, [string, string, string]> = {
  P: ['P', 'Present', 'bg-emerald-500 text-white'],
  PL: ['L', 'Present — late', 'bg-emerald-500 text-white ring-2 ring-amber-400'],
  PH: ['½', 'Present — half day', 'bg-emerald-300 text-emerald-900'],
  PW: ['W', 'Work from home', 'bg-teal-500 text-white'],
  A: ['A', 'Absent', 'bg-red-600 text-white'],
  OL: ['PL', 'Paid leave', 'bg-blue-500 text-white'],
  EL: ['LV', 'Leave — salary cut', 'bg-purple-500 text-white'],
  SO: ['SO', 'Saturday off', 'bg-gray-300 text-gray-700 dark:bg-gray-700 dark:text-gray-300'],
  OFF: ['', 'Off day', 'bg-gray-100 dark:bg-gray-800'],
  '?': ['?', 'Check', 'bg-amber-400 text-amber-950'],
  NR: ['·', 'No report uploaded', 'border border-dashed border-gray-300 dark:border-gray-700 text-gray-400'],
};
const MIS: Record<string, [string, string]> = {
  NC: ['Complete', 'bg-emerald-500'],
  CM: ['Red circle', 'bg-red-600'],
  IN: ['Incomplete', 'bg-amber-400'],
};
const DECISIONS = [
  ['PRESENT', 'Present', 'bg-emerald-500'],
  ['PLANNED', 'Paid leave', 'bg-blue-500'],
  ['EMERGENCY', 'Leave (cut)', 'bg-purple-500'],
  ['ABSENT', 'Absent', 'bg-red-600'],
] as const;

/** One person's month, day by day: attendance (click to mark) and the MIS circle under it. */
export function DayStrip({ row, today }: { row: SalaryRow; today: string }) {
  const qc = useQueryClient();
  const [date, setDate] = useState<string | null>(null);
  const mark = useMutation({
    mutationFn: async (decision: string) => api.post('/mis/attendance/day', { employeeId: row.employeeId, date, decision }),
    onSuccess: async () => {
      await Promise.all(['salary', 'attendance', 'staff-summary', 'mis-circle', 'mis-leaves'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      setDate(null);
    },
  });
  if (!row.cells) return <p className="text-sm text-gray-500">No attendance for this line. Type the number of days in &quot;Days to cut&quot; if something should be cut.</p>;
  const picked = row.cells.find((c) => c.date === date);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-0.5">
        {row.cells.map((c) => {
          const a = c.att ? ATT[c.att] : null;
          const m = c.mis ? MIS[c.mis] : null;
          const can = !!row.employeeId && c.att !== 'OFF' && c.date <= today;
          const cutOff = row.weeklyOffDates.includes(c.date);
          return (
            <button
              key={c.date}
              disabled={!can}
              onClick={() => setDate(c.date === date ? null : c.date)}
              title={`${c.date.slice(8)}: ${cutOff ? 'Weekly off inside continuous leave — cut' : (a?.[1] ?? '—')}${c.note ? ` — ${c.note}` : ''}${m ? `\nMIS: ${m[0]}` : ''}`}
              className={cn('w-8 rounded-md pt-0.5 pb-1 text-center', c.date === date && 'ring-2 ring-primary', can && 'hover:bg-gray-100 dark:hover:bg-white/5')}
            >
              <span className="block text-[10px] text-gray-500">{Number(c.date.slice(8))}</span>
              <span className={cn('mx-auto flex h-6 w-7 items-center justify-center rounded text-[10px] font-semibold', a?.[2], cutOff && '!bg-red-100 text-red-700')}>{cutOff ? '−1' : a?.[0]}</span>
              <span className={cn('mx-auto mt-1 block h-2 w-2 rounded-full', m?.[1])} />
            </button>
          );
        })}
      </div>
      {picked ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            <b>{new Date(`${picked.date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}</b> — {picked.att ? ATT[picked.att]?.[1] : 'not marked'}
            {picked.note && <span className="text-gray-500"> ({picked.note})</span>}. Mark as:
          </span>
          {DECISIONS.map(([k, label, dot]) => (
            <button key={k} disabled={mark.isPending} onClick={() => mark.mutate(k)} className="btn-secondary text-xs flex items-center gap-1.5">
              <span className={cn('h-2.5 w-2.5 rounded-full', dot)} /> {label}
            </button>
          ))}
          <button disabled={mark.isPending} onClick={() => mark.mutate('CLEAR')} className="text-xs text-gray-500 underline">
            Remove my change
          </button>
          {mark.isPending && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
          {mark.isError && <span className="text-xs text-red-600">{errText(mark.error, 'Could not save.')}</span>}
        </div>
      ) : (
        <p className="text-xs text-gray-500">{row.employeeId ? 'Click a day to mark attendance. ' : 'From the Intimation Reports (no MailPilot login). '}The dot under each day is the MIS: green = complete, red = red circle.</p>
      )}
    </div>
  );
}
