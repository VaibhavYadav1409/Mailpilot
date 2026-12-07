'use client';

import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertOctagon, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import api from '@/services/api';
import { useAuthStore } from '@/store/authStore';

/**
 * Red banner on every admin page when something silently stops MailPilot:
 * MIS files that can't be opened, MIS emails failing or not going out, days
 * with no MIS result. Backend: services/misHealth.ts.
 */
interface Problem {
  id: string;
  title: string;
  detail: string;
  action: string;
  days?: string[];
}
const ROLE_RANK: Record<string, number> = { EMPLOYEE: 0, MANAGER: 1, ADMIN: 2, COO: 3, CEO: 4 };

export function HealthBanner() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = !!user && ROLE_RANK[user.role] >= ROLE_RANK.ADMIN;
  const { data } = useQuery({
    queryKey: ['mis-health'],
    queryFn: async () => (await api.get<{ ok: boolean; account: string | null; problems: Problem[] }>('/mis/health')).data,
    enabled: isAdmin,
    refetchInterval: 5 * 60_000,
    staleTime: 60_000,
  });
  const [started, setStarted] = useState<string | null>(null);
  const recheck = useMutation({
    mutationFn: async (days: string[]) => (await api.post('/mis/health/recheck-days', { days })).data,
    onSuccess: (_d, days) => setStarted(`Re-checking ${days.length} day(s) in the background — it takes a few minutes. The Circle Report fills in as each day is done.`),
    onError: (e: any) => setStarted(e?.response?.data?.error ?? 'Could not start the re-check.'),
  });

  if (!isAdmin || !data || data.ok) return null;
  const filesBroken = data.problems.some((p) => p.id === 'FILES' || p.id === 'CONNECTION');
  return (
    <div className="mx-4 sm:mx-6 lg:mx-8 mt-4 rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-4 text-sm space-y-3">
      {data.problems.map((p) => (
        <div key={p.id} className="flex items-start gap-3">
          <AlertOctagon className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="font-semibold text-red-800 dark:text-red-300">{p.title}</p>
            <p className="text-red-700/90 dark:text-red-300/80">{p.detail}</p>
            <p className="text-red-900 dark:text-red-200 mt-0.5">
              <b>Fix:</b> {p.action}
            </p>
            {p.id === 'MISSED_DAYS' && p.days?.length ? (
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button
                  onClick={() => recheck.mutate(p.days!)}
                  disabled={recheck.isPending || filesBroken || !!started}
                  title={filesBroken ? 'Fix the Microsoft account first — the files must open.' : undefined}
                  className="btn-primary text-xs px-3 py-1.5 flex items-center gap-1.5 disabled:opacity-50"
                >
                  {recheck.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  Re-check these days
                </button>
                {started && (
                  <span className="text-xs text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {started}
                  </span>
                )}
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}
