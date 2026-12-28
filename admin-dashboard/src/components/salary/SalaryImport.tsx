'use client';

import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, Loader2, Upload } from 'lucide-react';
import api from '@/services/api';
import { cn } from '@/utils/cn';
import { errText, rs } from './salaryApi';

interface PreviewRow {
  line: number;
  name: string;
  salary: number;
  nps: number | null;
  hold: number | null;
  advance: number | null;
  remarks: string | null;
  employeeId: string | null;
  check: boolean;
  include: boolean;
}
interface Preview {
  fileMonth: string | null;
  useHold: boolean;
  staff: { employeeId: string; name: string }[];
  rows: PreviewRow[];
}

function readFile(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(new Error('Could not read the file.'));
    r.readAsDataURL(f);
  });
}

/** Salary Excel → check who is who → save the salaries for this month. The file itself is not stored. */
export function SalaryImport({ month, title, onDone }: { month: string; title: string; onDone: () => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<PreviewRow[]>([]);
  const [useHold, setUseHold] = useState(false);

  const preview = useMutation({
    mutationFn: async (f: File) => (await api.post<Preview>('/mis/salary/import/preview', { month, file: { fileName: f.name, dataBase64: await readFile(f) } })).data,
    onSuccess: (p) => {
      setRows(p.rows);
      setUseHold(p.useHold);
    },
  });
  const chosen = rows.filter((r) => r.include);
  const apply = useMutation({
    mutationFn: async () =>
      api.post('/mis/salary/import/apply', { month, rows: chosen.map((r) => ({ name: r.name, employeeId: r.employeeId, salary: r.salary, nps: r.nps, otherDays: useHold ? r.hold : null })) }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['salary'] });
      onDone();
    },
  });
  const set = (i: number, p: Partial<PreviewRow>) => setRows((all) => all.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const holds = chosen.filter((r) => r.hold);

  return (
    <div className="glass-card p-5 space-y-4">
      <div className="flex items-start gap-3">
        <FileSpreadsheet className="w-5 h-5 text-primary shrink-0 mt-0.5" />
        <div className="text-sm flex-1">
          <p className="font-medium">Get salaries from the salary Excel</p>
          <p className="text-gray-500 text-xs mt-1">
            It needs a &quot;Staff Name&quot; and a &quot;Monthly Salary Amount&quot; column. Nothing is saved until you click Save. Salaries are used from {title} onwards, until you change them.
          </p>
        </div>
        <input
          ref={input}
          type="file"
          accept=".xlsx"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) preview.mutate(f);
            e.target.value = '';
          }}
        />
        <button onClick={() => input.current?.click()} disabled={preview.isPending} className="btn-secondary text-sm flex items-center gap-2">
          {preview.isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />} Choose Excel file
        </button>
      </div>
      {preview.isError && <p className="text-sm text-red-600">{errText(preview.error, 'Could not read the file.')}</p>}

      {rows.length > 0 && preview.data && (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-gray-500 border-b border-gray-100 dark:border-gray-800">
                  <th className="py-2 px-2 text-left font-medium">Save</th>
                  <th className="px-2 text-left font-medium">Name in the Excel</th>
                  <th className="px-2 text-left font-medium">Person in MailPilot</th>
                  <th className="px-2 text-right font-medium">Salary</th>
                  <th className="px-2 text-right font-medium">NPS</th>
                  <th className="px-2 text-right font-medium">Held days</th>
                  <th className="px-2 text-left font-medium">On that sheet</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.line} className={cn('border-b border-gray-50 dark:border-gray-900', !r.include && 'opacity-50')}>
                    <td className="py-1.5 px-2">
                      <input type="checkbox" checked={r.include} aria-label={`Save ${r.name}`} onChange={(e) => set(i, { include: e.target.checked })} />
                    </td>
                    <td className="px-2 font-medium">{r.name}</td>
                    <td className="px-2">
                      <select
                        value={r.employeeId ?? ''}
                        aria-label={`Person in MailPilot for ${r.name}`}
                        onChange={(e) => set(i, { employeeId: e.target.value || null, check: false })}
                        className={cn('rounded-md border px-2 py-1 bg-white dark:bg-gray-900 text-sm', r.check || !r.employeeId ? 'border-amber-400' : 'border-gray-200 dark:border-gray-700')}
                      >
                        <option value="">Not in MailPilot</option>
                        {preview.data.staff.map((s) => (
                          <option key={s.employeeId} value={s.employeeId}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                      {r.check && <span className="ml-2 text-xs text-amber-700 dark:text-amber-400">Similar name — please check</span>}
                    </td>
                    <td className="px-2 text-right tabular-nums">{rs(r.salary)}</td>
                    <td className="px-2 text-right tabular-nums">{r.nps ? rs(r.nps) : ''}</td>
                    <td className="px-2 text-right tabular-nums">{r.hold ?? ''}</td>
                    <td className="px-2 text-xs text-gray-500">{[r.advance ? `advance cut ${rs(r.advance)}` : null, r.remarks].filter(Boolean).join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {holds.length > 0 && (
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={useHold} onChange={(e) => setUseHold(e.target.checked)} className="mt-1" />
              <span>
                Cut the held days in {title}: {holds.map((r) => `${r.name} ${r.hold}`).join(', ')}
              </span>
            </label>
          )}
          <p className="text-xs text-gray-500">People marked &quot;Not in MailPilot&quot; are saved too, but have no attendance or MIS, so no days are cut automatically. Advances are not copied — type this month&apos;s in the table.</p>
          <div className="flex items-center gap-3">
            <button onClick={() => apply.mutate()} disabled={apply.isPending || !chosen.length} className="btn-primary text-sm flex items-center gap-2">
              {apply.isPending && <Loader2 className="w-4 h-4 animate-spin" />} Save {chosen.length} salaries for {title}
            </button>
            {apply.isError && <span className="text-sm text-red-600">{errText(apply.error, 'Could not save.')}</span>}
          </div>
        </>
      )}
    </div>
  );
}
