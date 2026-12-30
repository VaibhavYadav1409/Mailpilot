'use client';

import { useEffect, useId, useState } from 'react';
import { cn } from '@/utils/cn';

/**
 * A number (or text) typed straight in the table. Saves on Enter or when you
 * leave the box; empty = back to automatic / not set; Esc = undo.
 */
export function EditCell({
  value,
  auto,
  edited,
  text,
  negative,
  whole,
  max,
  date,
  list,
  label,
  placeholder,
  onSave,
  className,
}: {
  value: number | string | null;
  /** The automatic number, shown when nothing is typed. */
  auto?: number;
  edited?: boolean;
  text?: boolean;
  /** Numbers below zero are allowed. */
  negative?: boolean;
  /** No halves (circles). */
  whole?: boolean;
  /** The most that makes sense here. */
  max?: number;
  /** A day, as YYYY-MM-DD. */
  date?: boolean;
  /** Suggestions while typing. */
  list?: string[];
  label: string;
  placeholder?: string;
  onSave: (v: number | string | null) => Promise<unknown>;
  className?: string;
}) {
  const shown = value !== null ? String(value) : auto !== undefined ? String(auto) : '';
  const listId = useId();
  const [v, setV] = useState(shown);
  const [state, setState] = useState<'idle' | 'saving' | 'bad'>('idle');
  useEffect(() => {
    setV(shown);
    setState('idle');
  }, [shown]);

  const save = async () => {
    const t = v.trim();
    if (t === shown) return;
    const n = text || date ? t || null : t === '' ? null : Number(t.replace(/[₹,\s]/g, '').replace('−', '-'));
    if (typeof n === 'number' && (!Number.isFinite(n) || (n < 0 && !negative) || (whole && !Number.isInteger(n)) || (max !== undefined && n > max))) return setState('bad');
    setState('saving');
    try {
      await onSave(n);
      setState('idle');
      if (n === null) setV(auto !== undefined ? String(auto) : '');
    } catch {
      setState('bad');
    }
  };

  return (
    <>
    {list && <datalist id={listId}>{list.map((x) => <option key={x} value={x} />)}</datalist>}
    <input
      list={list ? listId : undefined}
      type={date ? 'date' : 'text'}
      value={v}
      aria-label={label}
      title={state === 'bad' && !text && !date ? `Not saved. Type a ${whole ? 'whole ' : ''}number${negative ? '' : ', 0 or more'}${max !== undefined ? `, not above ${max}` : ''}.` : edited && auto !== undefined ? `Typed by you. Automatic: ${auto}. Clear the box to go back.` : label}
      inputMode={text || date || negative ? undefined : 'decimal'}
      placeholder={placeholder}
      onChange={(e) => setV(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          setV(shown);
          setState('idle');
        }
      }}
      className={cn(
        'rounded-md border px-2 py-1 text-sm bg-transparent focus:outline-none focus:ring-2 focus:ring-primary/40',
        text || date ? 'text-left' : 'text-right tabular-nums',
        edited ? 'border-blue-400 bg-blue-50 dark:bg-blue-950/40 font-semibold' : 'border-gray-200 dark:border-gray-700',
        state === 'saving' && 'opacity-50',
        state === 'bad' && 'border-red-500 ring-1 ring-red-400',
        className,
      )}
    />
    </>
  );
}
