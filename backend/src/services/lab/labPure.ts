/**
 * Testing Lab — pure logic (no database, no network), unit-tested in
 * tests/labPure.test.ts. The lab features themselves are in labService.ts.
 */
import { isBlank, isMailPilotNote, normHeader, type MisSheetInput } from "../misSheet";
import { taskValuesByDate } from "../misStuck";

// ---------------------------------------------------------------------------
// Feature 7 — same text as yesterday
// ---------------------------------------------------------------------------

/** Short standard answers that are SUPPOSED to repeat every day — never "copied". */
const ROUTINE = /^(nil+|na|n\/a|none|no|yes|ok|okay|done|sent|received|checked|verified|updated|completed?|pending|to be done|tbd|wip|-+|\.+|0|yes done|all ok|nothing)$/i;

export interface SameAsYesterdayBox {
  task: string;
  cell: string;
  text: string;
}
export interface SameAsYesterdayResult {
  layout: string | null;
  date: string;
  previous: string;
  /** Text boxes filled on both days. */
  compared: number;
  /** …with exactly the same words. */
  identical: number;
  pct: number;
  /** Flag: at least 3 identical and at least half of the compared boxes. */
  flagged: boolean;
  examples: SameAsYesterdayBox[];
}

const normText = (v: unknown) => normHeader(v).toLowerCase().replace(/\s+/g, " ").replace(/[.,;:!]+$/g, "").trim();

/** A box counts when both days hold real text (not a number, not a routine answer, 8+ letters). */
function comparable(v: unknown): string | null {
  if (isBlank(v) || isMailPilotNote(v) || typeof v !== "string") return null;
  const t = normText(v);
  if (t.replace(/[^a-z]/g, "").length < 8 || ROUTINE.test(t)) return null;
  return t;
}

/** Boxes whose text on `date` is word-for-word the text of `previous` (the working day before). */
export function sameAsYesterday(sheets: MisSheetInput[], date: string, previous: string, opts: { sheetName?: string | null; dateColumn?: string | null } = {}): SameAsYesterdayResult {
  const { layout, tasks } = taskValuesByDate(sheets, [date, previous], { ...opts, near: date });
  let compared = 0;
  const same: SameAsYesterdayBox[] = [];
  for (const t of tasks) {
    const a = comparable(t.byDate.get(date)?.v);
    const b = comparable(t.byDate.get(previous)?.v);
    if (!a || !b) continue;
    compared++;
    if (a === b) same.push({ task: t.label, cell: t.byDate.get(date)!.cell, text: normHeader(t.byDate.get(date)!.v).slice(0, 160) });
  }
  const pct = compared ? Math.round((same.length / compared) * 100) : 0;
  return { layout, date, previous, compared, identical: same.length, pct, flagged: same.length >= 3 && pct >= 50, examples: same.slice(0, 12) };
}

// ---------------------------------------------------------------------------
// Feature 9 — 2027 holidays (draft only)
// ---------------------------------------------------------------------------

/**
 * TENTATIVE NSE trading holidays 2027 (as published by brokers, 24 Nov 2026).
 * NSE had not yet issued its 2027 circular (2026's came on 12 Dec 2025).
 * Replace with the official circular before using it for real.
 */
export const TENTATIVE_NSE_2027: { date: string; name: string }[] = [
  { date: "2027-01-26", name: "Republic Day" },
  { date: "2027-03-06", name: "Mahashivratri" },
  { date: "2027-03-10", name: "Id-Ul-Fitr (Ramadan Eid)" },
  { date: "2027-03-22", name: "Holi" },
  { date: "2027-03-26", name: "Good Friday" },
  { date: "2027-04-14", name: "Dr. Baba Saheb Ambedkar Jayanti" },
  { date: "2027-04-15", name: "Shri Ram Navami" },
  { date: "2027-04-19", name: "Shri Mahavir Jayanti" },
  { date: "2027-05-01", name: "Maharashtra Day" },
  { date: "2027-05-17", name: "Bakri Id" },
  { date: "2027-06-16", name: "Muharram" },
  { date: "2027-08-15", name: "Independence Day" },
  { date: "2027-09-04", name: "Ganesh Chaturthi" },
  { date: "2027-10-02", name: "Mahatma Gandhi Jayanti" },
  { date: "2027-10-09", name: "Dussehra" },
  { date: "2027-10-29", name: "Diwali Laxmi Pujan" },
  { date: "2027-10-30", name: "Diwali-Balipratipada" },
  { date: "2027-11-14", name: "Prakash Gurpurb Sri Guru Nanak Dev" },
  { date: "2027-12-25", name: "Christmas" },
];

const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "26/01/2027 Republic Day" lines (or "2027-01-26, Republic Day") → entries. Bad lines are returned separately. */
export function parseHolidayLines(text: string): { entries: { date: string; name: string }[]; bad: string[] } {
  const entries: { date: string; name: string }[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let m = line.match(/^(\d{4})-(\d{2})-(\d{2})[\s,;:-]+(.+)$/);
    let date: string | null = null;
    let name = "";
    if (m) {
      date = `${m[1]}-${m[2]}-${m[3]}`;
      name = m[4];
    } else if ((m = line.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})[\s,;:-]+(.+)$/))) {
      date = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
      name = m[4];
    }
    const ok = date && !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
    if (!ok || !name.trim()) {
      bad.push(line);
      continue;
    }
    entries.push({ date: date!, name: name.trim().slice(0, 120) });
  }
  entries.sort((a, b) => a.date.localeCompare(b.date));
  return { entries: entries.filter((e, i) => i === 0 || e.date !== entries[i - 1].date), bad };
}

export interface HolidayRow {
  date: string;
  weekday: string;
  name: string;
  /** What the day means for staff: a working day lost, or already off. */
  effect: "WORKING_DAY_OFF" | "SUNDAY" | "SECOND_SATURDAY" | "SATURDAY";
}

/** 2nd Saturday of the month (the company's fixed Saturday off). */
const isSecondSaturday = (d: Date) => d.getUTCDay() === 6 && d.getUTCDate() >= 8 && d.getUTCDate() <= 14;

export function describeHolidays(entries: { date: string; name: string }[]): { rows: HolidayRow[]; workingDaysLost: number; workingDays: number } {
  const rows: HolidayRow[] = entries.map((e) => {
    const d = new Date(`${e.date}T00:00:00Z`);
    const effect: HolidayRow["effect"] = d.getUTCDay() === 0 ? "SUNDAY" : isSecondSaturday(d) ? "SECOND_SATURDAY" : d.getUTCDay() === 6 ? "SATURDAY" : "WORKING_DAY_OFF";
    return { date: e.date, weekday: WEEKDAY[d.getUTCDay()], name: e.name, effect };
  });
  const off = new Set(entries.map((e) => e.date));
  const year = entries[0]?.date.slice(0, 4) ?? "2027";
  let workingDays = 0;
  for (let t = Date.UTC(+year, 0, 1); new Date(t).getUTCFullYear() === +year; t += 86400000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || isSecondSaturday(d)) continue;
    if (off.has(d.toISOString().slice(0, 10))) continue;
    workingDays++;
  }
  // A holiday on a working Saturday (not the 2nd) also costs a working day.
  return { rows, workingDaysLost: rows.filter((r) => r.effect === "WORKING_DAY_OFF" || r.effect === "SATURDAY").length, workingDays };
}

// ---------------------------------------------------------------------------
// Feature 6 — payroll
// ---------------------------------------------------------------------------

export interface PayrollRow {
  name: string;
  redCircles: number;
  deductionDays: number;
  plannedLeave: number;
  emergencyLeave: number;
  absent: number;
  complete: number;
}

/** Per person: counts of each Circle Report code for the month. */
export function payrollRow(name: string, codes: (string | null)[], summary: { circles: number; deductionDays: number }): PayrollRow {
  const n = (c: string) => codes.filter((x) => x === c).length;
  return { name, redCircles: summary.circles, deductionDays: summary.deductionDays, plannedLeave: n("OL"), emergencyLeave: n("EL"), absent: n("A"), complete: n("NC") };
}

// ---------------------------------------------------------------------------
// Emails — every lab email is visibly a test
// ---------------------------------------------------------------------------

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export { esc as escHtml };

/** Wraps any lab email: "[TEST]" subject and a yellow banner saying nobody else got it. */
export function asTestEmail(mail: { subject: string; html: string; text: string }, feature: string) {
  return {
    subject: `[TEST] ${mail.subject}`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;background:#fef3c7;border:1px solid #f59e0b;color:#78350f;padding:10px 14px;border-radius:8px;margin-bottom:14px;font-size:13px"><b>TEST — MailPilot Testing Lab (${esc(feature)}).</b> Only the test address received this. No employee was emailed and nothing was changed.</div>${mail.html}`,
    text: `[TEST — MailPilot Testing Lab (${feature}). Only the test address received this.]\n\n${mail.text}`,
  };
}

/** Simple table email used by several lab features. */
export function tableEmail(o: { heading: string; intro: string; columns: string[]; rows: (string | number)[][]; footer?: string }) {
  const th = o.columns.map((c) => `<th style="padding:6px 8px;text-align:left;font-size:12px;color:#6b7280">${esc(c)}</th>`).join("");
  const tr = o.rows
    .map((r) => `<tr>${r.map((c) => `<td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;font-size:13px">${esc(c)}</td>`).join("")}</tr>`)
    .join("");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:720px;color:#111827">
<div style="font-size:18px;font-weight:700">${esc(o.heading)}</div>
<p style="font-size:14px;color:#374151">${esc(o.intro)}</p>
${o.rows.length ? `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%"><tr style="background:#f9fafb">${th}</tr>${tr}</table>` : ""}
${o.footer ? `<p style="font-size:12px;color:#6b7280;margin-top:14px">${esc(o.footer)}</p>` : ""}</div>`;
  const text = [o.heading, "", o.intro, "", ...o.rows.map((r) => r.join(" | ")), ...(o.footer ? ["", o.footer] : [])].join("\n");
  return { html, text };
}
