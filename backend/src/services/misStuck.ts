/**
 * Stuck-task red flag — pure spreadsheet logic (no I/O, unit-tested).
 *
 * A task is STUCK when an employee keeps writing "to be done" (or "pending",
 * "WIP", …) against the SAME task on several working days in a row. MailPilot
 * then writes a red reminder into that task's box for the next working day
 * (misStuckJob.ts does the writing).
 *
 * Example: "to be done" against "Client margin file" from Tue 1 to Sat
 * 5 Dec 2026 → 5 working days. Sun 6 Dec is off, so the reminder goes in the
 * Mon 7 Dec box: "⚠ MailPilot: pending since 01-12-2026 (5 working days) —
 * please update".
 *
 * Counting the streak, going back from the last day that says "pending":
 *   - pending text on a working day ............ counts (+1)
 *   - an off day (Sunday, holiday, 2nd Saturday,
 *     Saturday off) or a day on approved leave ... skipped, does not break it
 *   - a day that isn't filled AT ALL (no column,
 *     or every box blank — e.g. absent) ......... skipped, does not break it
 *   - anything else (the task box blank on a day
 *     that was filled, or real work written) .... ends the streak
 *
 * The same three MIS layouts as misSheet.ts are understood:
 *   DAY_COLUMNS — the task is a row; the reminder goes in the same row under
 *                 the next working day's date column.
 *   DAY_BLOCKS  — the task is a cell of the day's block; the reminder goes in
 *                 the same row/column of the next day's block.
 *   DAY_ROWS    — the task is a table row with a Date column; there is no box
 *                 for a day not typed yet, so the reminder goes on the
 *                 "MailPilot Flags" sheet.
 */
import {
  MAILPILOT_MARK,
  NOT_STAFF_ROWS,
  OPTIONAL_BY_DEFAULT,
  a1,
  blockCells,
  findBlockLayout,
  findColumnLayout,
  findRowLayout,
  fixOutOfOrder,
  isBlank,
  isMailPilotNote,
  looksLikeHeading,
  looseKey,
  normHeader,
  parseMisDate,
  rowLabel,
  sheetForDate,
  type BlockLayout,
  type ColumnLayout,
  type MisSheetInput,
  type RowLayout,
} from "./misSheet";

// ---------------------------------------------------------------------------
// "Is this cell saying the task is still pending?"
// ---------------------------------------------------------------------------

/** Default words and phrases that mean "not done yet". Admin can replace the list. */
export const DEFAULT_PENDING_PHRASES = [
  "to be done",
  "yet to be done",
  "yet to do",
  "tbd",
  "pending",
  "in process",
  "in progress",
  "under process",
  "under processing",
  "will be done",
  "will do",
  "wip",
  "not done",
  "not yet done",
  "baki",
  "baaki",
];

/** "No pending", "Pending: NIL", "0 pending", "5 pending", "Pending - 12 cases": a count or a nil, not a stuck task. */
const NOT_A_PENDING_TASK = [
  /\b(no|nil|nothing|zero|none|not any)\b[\s\w]{0,12}\b(pending|due|left)\b/i,
  /\b(pending|pendency|due)\b\s*[:\-=]?\s*(nil+|na|n\/a|none|no|zero|0)\b/i,
  /\d+\s*(cases?|nos?\.?|items?|files?|clients?|accounts?|entries)?\s*(are|is)?\s*pending/i,
  /pending\s*[:\-=]?\s*\(?\s*\d+/i,
];

const compact = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

function editDist(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The phrase list ready to match (lower case, compact form). */
export function pendingMatcher(phrases: string[] | null | undefined) {
  const list = (phrases?.length ? phrases : DEFAULT_PENDING_PHRASES)
    .map((p) => normHeader(p).toLowerCase())
    .filter((p) => compact(p).length >= 2);
  return list.map((p) => ({ text: p, compact: compact(p), short: compact(p).length <= 4 }));
}
export type PendingMatcher = ReturnType<typeof pendingMatcher>;

/**
 * true when a cell says the task is not done yet: "to be done", "To Be Done.",
 * "tobe done", "to be don", "TBD", "WIP", "pending", "work in progress" …
 * Counts ("5 pending"), nils ("no pending", "pending: nil"), long sentences
 * and MailPilot's own reminders are not.
 */
export function isPendingText(v: unknown, m: PendingMatcher = pendingMatcher(null)): boolean {
  if (typeof v !== "string" || isMailPilotNote(v)) return false;
  const s = normHeader(v).toLowerCase();
  if (!s || s.length > 80) return false; // a paragraph of work done, not a status
  if (NOT_A_PENDING_TASK.some((re) => re.test(s))) return false;
  const c = compact(s);
  for (const p of m) {
    if (p.short) {
      // Short words only as whole words ("wip" — not "wipro", "tbd" — not inside a code).
      const re = new RegExp(`(^|[^a-z])${p.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z]|$)`, "i");
      if (re.test(s)) return true;
      continue;
    }
    if (c.includes(p.compact)) return true;
    // One letter off for the whole cell: "to be don", "tobe dne", "pendng".
    if (p.compact.length >= 6 && Math.abs(c.length - p.compact.length) <= 1 && editDist(c, p.compact) <= 1) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Tasks across days
// ---------------------------------------------------------------------------

export interface StuckOptions {
  /** The last working day whose MIS is final (its deadline has passed), "YYYY-MM-DD". */
  endDate: string;
  /** The working day after endDate — where the reminder is written. */
  targetDate: string;
  /** Working days in a row before a task counts as stuck (default 3). */
  threshold: number;
  phrases?: string[] | null;
  /** Off days and days on approved leave: skipped, never break a streak. */
  isSkipDay: (date: string) => boolean;
  /** Only this worksheet (the MIS source's sheet setting). */
  sheetName?: string | null;
  /** DAY_ROWS: header of the date column. */
  dateColumn?: string | null;
}

/** Where MailPilot can write the reminder. */
export interface StuckTarget {
  sheet: string;
  /** A1 address, e.g. "N12". */
  cell: string;
}

export interface StuckTask {
  layout: "DAY_COLUMNS" | "DAY_BLOCKS" | "DAY_ROWS";
  sheet: string;
  /** Stable id of the task within the file (same every day). */
  taskKey: string;
  /** The task's name as the employee wrote it (row label / description). */
  task: string;
  /** What they wrote on the last day, e.g. "to be done". */
  lastText: string;
  /** First and last day of the streak. */
  since: string;
  lastDate: string;
  /** Working days with "pending" written. */
  days: number;
  /** The cell on endDate (A1) that said pending. */
  lastCell: string;
  /** The working day the reminder is for. */
  targetDate: string;
  /** The next working day's box for this task, when it exists and is empty. Null → flags sheet. */
  target: StuckTarget | null;
  /** Why there is no box to write in (when target is null). */
  noBoxReason: string | null;
}

/** One task's value on each day it appears, plus which days are filled at all. */
interface TaskSeries {
  layout: StuckTask["layout"];
  sheet: string;
  key: string;
  label: string;
  /** date -> { text, cell } */
  byDate: Map<string, { v: unknown; cell: string }>;
}

const DAY_MS = 86400000;
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** How far back a streak is followed. */
const MAX_LOOKBACK_DAYS = 90;

function cellText(v: unknown): string {
  return isBlank(v) ? "" : normHeader(v);
}

// --- DAY_COLUMNS ----------------------------------------------------------

function columnSeries(layouts: ColumnLayout[], dates: string[]): { series: TaskSeries[]; filled: Set<string> } {
  const byKey = new Map<string, TaskSeries>();
  const filled = new Set<string>();
  for (const date of dates) {
    const owner = sheetForDate(layouts, date);
    if (!owner) continue;
    const l = owner.layout;
    for (const row of l.rows) {
      if (NOT_STAFF_ROWS.test(row.label)) continue;
      let v: unknown = undefined;
      let col = owner.cols[0];
      for (const c of owner.cols) {
        const x = l.sheet.values[row.index]?.[c];
        if (!isBlank(x)) {
          v = x;
          col = c;
          break;
        }
      }
      if (v !== undefined) filled.add(date);
      if (looksLikeHeading(row.label)) continue;
      let s = byKey.get(row.key);
      if (!s) byKey.set(row.key, (s = { layout: "DAY_COLUMNS", sheet: l.sheet.name, key: `C:${row.key}`, label: row.label, byDate: new Map() }));
      s.byDate.set(date, { v, cell: a1(l.sheet, row.index, col) });
      s.sheet = l.sheet.name;
    }
  }
  return { series: [...byKey.values()], filled };
}

function columnTarget(layouts: ColumnLayout[], key: string, date: string): { target: StuckTarget | null; reason: string | null } {
  const owner = sheetForDate(layouts, date);
  if (!owner) return { target: null, reason: "The next working day's date column isn't in the sheet yet." };
  const rowKey = key.slice(2);
  const row = owner.layout.rows.find((r) => r.key === rowKey);
  if (!row) return { target: null, reason: "The task's row isn't on the sheet that has the next working day." };
  const c = owner.cols[0];
  const v = owner.layout.sheet.values[row.index]?.[c];
  if (!isBlank(v) && !isMailPilotNote(v)) return { target: null, reason: "The next working day's box for this task already has the employee's text." };
  return { target: { sheet: owner.layout.sheet.name, cell: a1(owner.layout.sheet, row.index, c) }, reason: null };
}

// --- DAY_BLOCKS -----------------------------------------------------------

function blocksFor(layouts: BlockLayout[], date: string) {
  for (const l of layouts) for (const b of l.blocks) if (b.date === date) return { l, b };
  return null;
}

function blockSeries(layouts: BlockLayout[], dates: string[]): { series: TaskSeries[]; filled: Set<string> } {
  const byKey = new Map<string, TaskSeries>();
  // Every cell of every day's block, to tell which days were filled at all.
  const perDay = new Map<string, Map<string, unknown>>();
  for (const date of dates) {
    const owner = blocksFor(layouts, date);
    if (!owner) continue;
    const cells = blockCells(owner.l, owner.b);
    const values = new Map<string, unknown>();
    perDay.set(date, values);
    for (const [k, x] of cells) {
      const rk = k.split("|")[0];
      // The row's own name (label column) is never a task box.
      if (!isBlank(x.v) && rk.startsWith("L:") && looseKey(x.v) === rk.slice(2).split("#")[0]) continue;
      values.set(k, x.v);
      if (!rk.startsWith("L:")) continue; // only labelled rows are tasks we can name
      let s = byKey.get(k);
      const label = rowLabel(owner.l.sheet.values[x.r] ?? []) ?? rk.slice(2);
      if (!s) byKey.set(k, (s = { layout: "DAY_BLOCKS", sheet: owner.l.sheet.name, key: `B:${k}`, label, byDate: new Map() }));
      s.byDate.set(date, { v: x.v, cell: a1(owner.l.sheet, x.r, x.c) });
    }
  }
  // Text that is the same in every block (client codes, fixed labels) doesn't show a day was filled.
  const fixed = new Set<string>();
  if (perDay.size >= 3) {
    const keys = new Set([...perDay.values()].flatMap((m) => [...m.keys()]));
    for (const k of keys) {
      const texts = [...perDay.values()].map((m) => cellText(m.get(k)));
      if (texts.every((x) => x && x === texts[0])) fixed.add(k);
    }
  }
  const filled = new Set<string>();
  for (const [date, values] of perDay) for (const [k, v] of values) if (!fixed.has(k) && !isBlank(v)) filled.add(date);
  return { series: [...byKey.values()], filled };
}

function blockTarget(layouts: BlockLayout[], key: string, date: string): { target: StuckTarget | null; reason: string | null } {
  const owner = blocksFor(layouts, date);
  if (!owner) return { target: null, reason: "The next working day's block (DATE: …) isn't in the sheet yet." };
  const k = key.slice(2);
  const x = blockCells(owner.l, owner.b).get(k);
  if (!x) return { target: null, reason: "The task's row isn't in the next working day's block." };
  if (!isBlank(x.v) && !isMailPilotNote(x.v)) return { target: null, reason: "The next working day's box for this task already has the employee's text." };
  return { target: { sheet: owner.l.sheet.name, cell: a1(owner.l.sheet, x.r, x.c) }, reason: null };
}

// --- DAY_ROWS -------------------------------------------------------------

const STATUSY = /^(status|remarks?|comments?|progress|stage|state)$/i;

function rowSeries(layouts: RowLayout[], m: PendingMatcher, near: string): { series: TaskSeries[]; filled: Set<string> } {
  const byKey = new Map<string, TaskSeries>();
  const filled = new Set<string>();
  for (const l of layouts) {
    const typed: { col: number; date: string }[] = [];
    for (let r = l.headerIndex + 1; r < l.sheet.values.length; r++) {
      const raw = l.sheet.values[r]?.[l.dateIndex];
      const d = isBlank(raw) ? null : parseMisDate(raw, near);
      if (d) typed.push({ col: r, date: d });
    }
    const fixed = new Map(fixOutOfOrder(typed).map((c) => [c.col, c.date]));
    const descCols = l.columns.filter((c) => c.idx !== l.dateIndex && !OPTIONAL_BY_DEFAULT.some((re) => re.test(c.name)) && !STATUSY.test(c.name));
    let carried: string | null = null;
    for (let r = l.headerIndex + 1; r < l.sheet.values.length; r++) {
      const row = l.sheet.values[r] ?? [];
      const raw = row[l.dateIndex];
      const others = l.columns.filter((c) => c.idx !== l.dateIndex);
      const hasData = others.some((c) => !isBlank(row[c.idx]));
      const date = !isBlank(raw) ? (carried = fixed.get(r) ?? null) : hasData ? carried : null;
      if (!date || !hasData) continue;
      filled.add(date);
      const pendingCol = others.find((c) => isPendingText(row[c.idx], m));
      // The task's name: the first descriptive text that isn't the status itself.
      const desc = descCols.map((c) => row[c.idx]).find((v) => typeof v === "string" && !isBlank(v) && !isPendingText(v, m) && /[a-z]/i.test(v));
      if (!desc) continue;
      const k = `R:${looseKey(desc).slice(0, 80)}`;
      if (k.length < 4) continue;
      let s = byKey.get(k);
      if (!s) byKey.set(k, (s = { layout: "DAY_ROWS", sheet: l.sheet.name, key: k, label: normHeader(desc).slice(0, 200), byDate: new Map() }));
      // Several rows for the same task on one day: a pending one wins.
      const prev = s.byDate.get(date);
      if (!prev || (pendingCol && !isPendingText(prev.v, m))) {
        const c = pendingCol ?? others.find((x) => !isBlank(row[x.idx]))!;
        s.byDate.set(date, { v: pendingCol ? row[pendingCol.idx] : row[c.idx], cell: a1(l.sheet, r, c.idx) });
      }
    }
  }
  return { series: [...byKey.values()], filled };
}

// --- The streak -----------------------------------------------------------

/**
 * Every task that is stuck as of `endDate`: pending on endDate and on at
 * least `threshold` working days in a row (skip days don't break the run).
 */
export function findStuckTasks(sheets: MisSheetInput[], opts: StuckOptions): StuckTask[] {
  const m = pendingMatcher(opts.phrases);
  const threshold = Math.max(2, Math.floor(opts.threshold || 3));
  const only = opts.sheetName?.trim() ? opts.sheetName.trim().toLowerCase() : null;
  const candidates = only ? sheets.filter((s) => s.name.trim().toLowerCase() === only) : sheets;

  // Working days to follow back (newest first), up to MAX_LOOKBACK_DAYS calendar days.
  const days: string[] = [];
  for (let i = 0; i <= MAX_LOOKBACK_DAYS; i++) days.push(addDays(opts.endDate, -i));
  const withTarget = [opts.targetDate, ...days];

  const blockLayouts = candidates.map((s) => findBlockLayout(s, opts.endDate)).filter((l): l is BlockLayout => l !== null);
  const usesBlocks = blockLayouts.some((l) => l.blocks.some((b) => b.date === opts.endDate));
  let found: { series: TaskSeries[]; filled: Set<string> };
  let targetOf: (key: string) => { target: StuckTarget | null; reason: string | null };
  if (usesBlocks) {
    found = blockSeries(blockLayouts, withTarget);
    targetOf = (k) => blockTarget(blockLayouts, k, opts.targetDate);
  } else {
    const colLayouts = candidates.map(findColumnLayout).filter((l): l is ColumnLayout => l !== null);
    if (colLayouts.some((l) => l.dates.some((d) => d.date === opts.endDate))) {
      found = columnSeries(colLayouts, withTarget);
      targetOf = (k) => columnTarget(colLayouts, k, opts.targetDate);
    } else {
      const rowLayouts = candidates.map((s) => findRowLayout(s, opts.dateColumn?.trim() || null)).filter((l): l is RowLayout => l !== null);
      found = rowSeries(rowLayouts, m, opts.endDate);
      targetOf = () => ({ target: null, reason: "This MIS is a table with one row per entry — there is no box for a day not typed yet." });
    }
  }

  const out: StuckTask[] = [];
  for (const s of found.series) {
    const last = s.byDate.get(opts.endDate);
    if (!last || !isPendingText(last.v, m)) continue;
    let count = 0;
    let since = opts.endDate;
    for (const d of days) {
      if (opts.isSkipDay(d)) continue;
      const x = s.byDate.get(d);
      if (x && isPendingText(x.v, m)) {
        count++;
        since = d;
        continue;
      }
      if (x && isMailPilotNote(x.v)) continue; // MailPilot's own earlier reminder, left as it was
      if ((!x || isBlank(x.v)) && !found.filled.has(d)) continue; // a day not filled at all (absent, not typed)
      break;
    }
    if (count < threshold) continue;
    const t = targetOf(s.key);
    out.push({
      layout: s.layout,
      sheet: s.sheet,
      taskKey: `${s.sheet.trim().toLowerCase()}|${s.key}`.slice(0, 300),
      task: s.label,
      lastText: cellText(last.v).slice(0, 200),
      since,
      lastDate: opts.endDate,
      days: count,
      lastCell: last.cell,
      targetDate: opts.targetDate,
      target: t.target,
      noBoxReason: t.reason,
    });
  }
  return out;
}

/**
 * Every task's value on each of `dates`, in whichever layout the file uses
 * (Testing Lab: "same as yesterday" check). Rows/blocks/table rows as in
 * findStuckTasks.
 */
export function taskValuesByDate(
  sheets: MisSheetInput[],
  dates: string[],
  opts: Pick<StuckOptions, "sheetName" | "dateColumn"> & { near: string },
): { layout: StuckTask["layout"] | null; tasks: { key: string; label: string; byDate: Map<string, { v: unknown; cell: string }> }[]; filled: Set<string> } {
  const only = opts.sheetName?.trim() ? opts.sheetName.trim().toLowerCase() : null;
  const candidates = only ? sheets.filter((s) => s.name.trim().toLowerCase() === only) : sheets;
  const blockLayouts = candidates.map((s) => findBlockLayout(s, opts.near)).filter((l): l is BlockLayout => l !== null);
  if (blockLayouts.some((l) => l.blocks.some((b) => dates.includes(b.date)))) {
    const r = blockSeries(blockLayouts, dates);
    return { layout: "DAY_BLOCKS", tasks: r.series, filled: r.filled };
  }
  const colLayouts = candidates.map(findColumnLayout).filter((l): l is ColumnLayout => l !== null);
  if (colLayouts.some((l) => l.dates.some((d) => dates.includes(d.date)))) {
    const r = columnSeries(colLayouts, dates);
    return { layout: "DAY_COLUMNS", tasks: r.series, filled: r.filled };
  }
  const rowLayouts = candidates.map((s) => findRowLayout(s, opts.dateColumn?.trim() || null)).filter((l): l is RowLayout => l !== null);
  if (rowLayouts.length) {
    const r = rowSeries(rowLayouts, pendingMatcher(null), opts.near);
    return { layout: "DAY_ROWS", tasks: r.series, filled: r.filled };
  }
  return { layout: null, tasks: [], filled: new Set() };
}

/**
 * Whether a task that was stuck has been updated: the first working day
 * after `lastPendingDate` (up to `upTo`) where the employee wrote something
 * that is not "pending". Returns that day and text, or null.
 */
export function findUpdate(
  sheets: MisSheetInput[],
  task: { taskKey: string; layout: StuckTask["layout"] },
  lastPendingDate: string,
  upTo: string,
  opts: Pick<StuckOptions, "phrases" | "sheetName" | "dateColumn">,
): { date: string; text: string } | null {
  const m = pendingMatcher(opts.phrases);
  const dates: string[] = [];
  for (let d = addDays(lastPendingDate, 1); d <= upTo && dates.length < 60; d = addDays(d, 1)) dates.push(d);
  if (!dates.length) return null;
  const only = opts.sheetName?.trim() ? opts.sheetName.trim().toLowerCase() : null;
  const candidates = only ? sheets.filter((s) => s.name.trim().toLowerCase() === only) : sheets;
  let series: TaskSeries[];
  if (task.layout === "DAY_BLOCKS") series = blockSeries(candidates.map((s) => findBlockLayout(s, upTo)).filter((l): l is BlockLayout => l !== null), dates).series;
  else if (task.layout === "DAY_COLUMNS") series = columnSeries(candidates.map(findColumnLayout).filter((l): l is ColumnLayout => l !== null), dates).series;
  else series = rowSeries(candidates.map((s) => findRowLayout(s, opts.dateColumn?.trim() || null)).filter((l): l is RowLayout => l !== null), m, upTo).series;
  const key = task.taskKey.split("|").slice(1).join("|");
  const s = series.find((x) => x.key === key);
  if (!s) return null;
  for (const d of dates) {
    const x = s.byDate.get(d);
    if (x && !isBlank(x.v) && !isPendingText(x.v, m)) return { date: d, text: cellText(x.v).slice(0, 200) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

export function dmy(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}-${m}-${y}`;
}

/** The red text written into the box: "⚠ MailPilot: pending since 01-12-2026 (5 working days) — please update". */
export function reminderText(t: Pick<StuckTask, "since" | "days">): string {
  return `${MAILPILOT_MARK} pending since ${dmy(t.since)} (${t.days} working day${t.days === 1 ? "" : "s"}) — please update`;
}

export const FLAGS_SHEET = "MailPilot Flags";
export const FLAGS_HEADER = ["Task", "Pending since", "Working days", "Last \"pending\" entry", "Please update by", "Status"];
