/**
 * Attendance — separate from MIS.
 *
 * Source: the Daily Intimation Report HR uploads on Leave Records (photo →
 * rows). The rule (Dec 2026):
 *   - a person NAMED on a day's report as absent / on leave / Saturday off is
 *     not present that day;
 *   - late, half day and work from home are PRESENT (with a note);
 *   - anyone NOT named on the day's report is PRESENT;
 *   - approved leave from the leave form or added in MailPilot also counts;
 *   - a working day with no report uploaded is "No report" (not counted
 *     either way) — upload the report to fill it in.
 *
 * Names are matched again every time the sheet is built (with the improved
 * matcher), so a name the upload couldn't match ("Ms.Diya", "Manoj Goel") is
 * picked up without uploading again. Names that match nobody are listed.
 *
 * Nothing here changes MIS, circles or leave records — it only reads them.
 */
import { prisma } from "../lib/db";
import { buildWorkbook, type XlsxBook, type XlsxStyle } from "../lib/xlsx";
import {
  cleanName,
  kindOf,
  intimationDays,
  periodsIn,
  type PlannedRow,
  type RowKind,
} from "./misIntimation";
import { expandDates, isOutside, leaveAndPresent, namePool, type LeaveDay } from "./misLeave";
import { businessDateString } from "./msiService";
import {
  addDaysTo,
  forPerson,
  getWorkCalendar,
  offDay,
  shortDate,
  type WorkCalendar,
} from "./workCalendar";

export class AttendanceError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * P   present            PL  present — late       PH  present — half day     PW  present — work from home
 * A   absent             OL  approved leave       EL  absent: leave not approved   SO  Saturday off
 * OFF Sunday / 2nd Saturday / holiday / weekly off
 * ?   named on the report for something else (e.g. "NISM exam") — HR to check
 * NR  no report uploaded for that working day       (blank) future / today before the report
 */
export type AttCode =
  | "P"
  | "PL"
  | "PH"
  | "PW"
  | "A"
  | "OL"
  | "EL"
  | "SO"
  | "OFF"
  | "?"
  | "NR";

export const ATT_CODES: {
  code: AttCode;
  label: string;
  tone: "green" | "red" | "blue" | "gray" | "amber" | "purple";
  counts: "present" | "absent" | "leave" | "off" | "check" | "none";
}[] = [
  { code: "P", label: "Present", tone: "green", counts: "present" },
  { code: "PL", label: "Present — late", tone: "green", counts: "present" },
  { code: "PH", label: "Present — half day", tone: "green", counts: "present" },
  {
    code: "PW",
    label: "Present — work from home",
    tone: "green",
    counts: "present",
  },
  { code: "A", label: "Absent", tone: "red", counts: "absent" },
  { code: "OL", label: "Approved leave (advance leave application)", tone: "blue", counts: "leave" },
  { code: "EL", label: "Absent (leave without an advance application)", tone: "purple", counts: "leave" },
  { code: "SO", label: "Saturday off", tone: "gray", counts: "off" },
  {
    code: "OFF",
    label: "Off day (Sunday, 2nd Saturday, holiday)",
    tone: "gray",
    counts: "off",
  },
  {
    code: "?",
    label: "Named on the report for something else — check",
    tone: "amber",
    counts: "check",
  },
  {
    code: "NR",
    label: "No Intimation Report uploaded for this day",
    tone: "gray",
    counts: "none",
  },
];

export interface AttCell {
  code: AttCode | null;
  note: string | null;
}

/** One report row, matched to a person (or not). */
export interface ReportMention {
  employeeId: string | null;
  name: string;
  kind: RowKind;
  text: string;
}

const KIND_CODE: Partial<Record<RowKind, AttCode>> = {
  ABSENT: "A",
  ON_DUTY: "P",
  SATURDAY_OFF: "SO",
  LATE: "PL",
  HALF_DAY: "PH",
  WFH: "PW",
  OTHER: "?",
};
const PRESENT: AttCode[] = ["P", "PL", "PH", "PW"];

/**
 * Pure: one person's day (rules of 29 Dec 2026).
 *   - Named under "Advance Leave application received" for this day, on any
 *     report = PAID leave, also when the day's own report lists them as on leave.
 *   - Named on the day's report as on leave or absent, without that = salary cut.
 *   - Not named = present.
 * `mentions` = this person's rows on the day's report (null = no report that day).
 */
export function attendanceFor(o: {
  date: string;
  today: string;
  off: { code: string; name: string } | null;
  leave: LeaveDay | undefined;
  mentions: ReportMention[] | null;
  /** The day is covered by an advance leave application (the report it was on). */
  advance?: string | null;
  /** HR marked this day as present. */
  hrPresent?: boolean;
}): AttCell {
  if (o.date > o.today) return { code: null, note: null };
  if (o.off) return { code: "OFF", note: o.off.name };
  if (o.hrPresent) return { code: "P", note: "Present — set by HR" };
  const paid: AttCell | null = o.advance ? { code: "OL", note: `Approved leave — ${o.advance}` } : null;
  const named = o.mentions ?? [];
  const has = (k: RowKind) => named.find((m) => m.kind === k);
  // They did come: late, half day, work from home, on duty.
  const came = has("HALF_DAY") ?? has("LATE") ?? has("WFH") ?? has("ON_DUTY");
  // HR's own decision (Attendance / Payroll page, Leave Records) beats the report.
  if (o.leave?.byHr) {
    if (o.leave.code === "A" || o.leave.code === "SO") return { code: o.leave.code, note: o.leave.reason };
    if (o.leave.paid) return { code: "OL", note: o.leave.reason };
    if (o.leave.code === "OL" && !paid && came) return { code: "?", note: `${o.leave.reason} But the day's report says: ${came.text || came.kind.toLowerCase()} — check.` };
    if (o.leave.code === "OL") return paid ?? { code: "EL", note: `${o.leave.reason} Not under "Advance leave" on any report, so it is not paid.` };
    return { code: "EL", note: o.leave.reason };
  }
  const absent = has("ABSENT");
  const leaveRow = has("LEAVE");
  const other = has("OTHER");
  if (paid && !came && !has("SATURDAY_OFF")) return paid;
  if (absent) return { code: "A", note: absent.text || "Absent (Intimation Report)" };
  if (leaveRow) return { code: "EL", note: `${leaveRow.text || "Leave"} — on the day's report, no advance application` };
  if (has("SATURDAY_OFF")) return { code: "SO", note: "Saturday off (Intimation Report)" };
  if (came) return { code: KIND_CODE[came.kind]!, note: [came.text, other ? `also: ${other.text}` : null].filter(Boolean).join(" · ") || null };
  const form = o.leave?.source === "FORM" ? o.leave : null;
  if (other) return form ? { code: "EL", note: `${form.reason} On the day's report, no advance application.` } : { code: "?", note: other.text || "Named on the Intimation Report" };
  if (o.mentions === null && o.date === o.today) return { code: null, note: null };
  if (form) return { code: "?", note: `${form.reason} But not named on the day's report — check.` };
  if (o.mentions === null) return { code: "NR", note: "No Intimation Report uploaded for this day." };
  return { code: "P", note: null };
}

const LEAVE_DAY = (c: AttCell | undefined) => c?.code === "A" || c?.code === "OL" || c?.code === "EL";

/**
 * Pure: weekly offs inside continuous leave (rule 1 of 29 Dec 2026). When the
 * working days on both sides of a weekly off (Sunday, 2nd Saturday, a Saturday
 * off) are leave or absent — approved or not — the weekly off is cut too.
 * A holiday in between doesn't break the leave and is not cut itself.
 * `days` are consecutive dates; `off` is the calendar's code for the day.
 */
export function weeklyOffsInLeave(days: { date: string; off: string | null; cell: AttCell }[]): string[] {
  const out: string[] = [];
  let since: number | null = null; // the last leave day, while only off days follow it
  days.forEach((d, i) => {
    if (LEAVE_DAY(d.cell)) {
      if (since !== null) for (const x of days.slice(since + 1, i)) if (x.off !== "H") out.push(x.date);
      since = i;
    } else if (!(d.off || d.cell.code === "SO")) since = null;
  });
  return out;
}

/**
 * Leave days for each code: approved leave and absent = 1, half day = ½ (as on
 * the company's salary sheet). Late, WFH, Saturday off = 0. The company's 1
 * free day for approved leave is taken off afterwards, on the Payroll page.
 */
export const ATT_CUT: Partial<Record<AttCode, number>> = { A: 1, EL: 1, OL: 1, PH: 0.5 };

export interface AttSummary {
  present: number;
  late: number;
  halfDay: number;
  wfh: number;
  absent: number;
  leave: number;
  /** Approved leave days (advance application). */
  plannedLeave: number;
  /** Leave without an advance application (salary cut). */
  unplannedLeave: number;
  /** Absent + approved leave + ½ for a half day (before the concession). */
  cutDays: number;
  saturdayOff: number;
  toCheck: number;
  noReport: number;
  /** Working days with a known answer (present + absent + leave). */
  counted: number;
  /** present / counted, 0–100 (null when nothing counted). */
  pct: number | null;
}

export function summarize(cells: AttCell[]): AttSummary {
  const n = (c: AttCode) => cells.filter((x) => x.code === c).length;
  const present = cells.filter(
    (x) => x.code && PRESENT.includes(x.code),
  ).length;
  const absent = n("A");
  const leave = n("OL") + n("EL");
  const counted = present + absent + leave;
  return {
    present,
    late: n("PL"),
    halfDay: n("PH"),
    wfh: n("PW"),
    absent,
    leave,
    plannedLeave: n("OL"),
    unplannedLeave: n("EL"),
    cutDays: cells.reduce((s, x) => s + (x.code ? (ATT_CUT[x.code] ?? 0) : 0), 0),
    saturdayOff: n("SO"),
    toCheck: n("?"),
    noReport: n("NR"),
    counted,
    pct: counted ? Math.round((present / counted) * 1000) / 10 : null,
  };
}

// ---------------------------------------------------------------------------
// The month
// ---------------------------------------------------------------------------

function monthDates(month: string): string[] {
  const [y, m] = month.split("-").map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from(
    { length: days },
    (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`,
  );
}
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const isoOf = (d: Date) => d.toISOString().slice(0, 10);

export async function getAttendanceMonth(
  companyId: string,
  monthParam?: string,
  now = new Date(),
) {
  const today = businessDateString(now);
  const month = monthParam ?? today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    throw new AttendanceError(400, "Invalid month — use YYYY-MM.");
  const dates = monthDates(month);
  const cal: WorkCalendar = await getWorkCalendar(companyId);
  // A few days on each side, so leave across a weekend at the month's edge is seen.
  const range = [
    ...Array.from({ length: 10 }, (_, i) => addDaysTo(dates[0], i - 10)),
    ...dates,
    ...Array.from({ length: 10 }, (_, i) => addDaysTo(dates[dates.length - 1], i + 1)),
  ];

  // Staff: the same people as the Circle Report (username logins, anyone with an MIS file, weekly reporters).
  const employees = await prisma.employee.findMany({
    where: {
      companyId,
      status: { not: "SUSPENDED" },
      OR: [
        { NOT: { email: { contains: "@" } } },
        { misSources: { some: {} } },
        { misWeeklySince: { not: null } },
      ],
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      misSaturdaysOff: true,
    },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
  });

  // Reports this month, matched again by name.
  const reports = await prisma.misIntimationReport.findMany({
    where: {
      companyId,
      reportDate: {
        gte: new Date(`${addDaysTo(dates[0], -120)}T00:00:00Z`), // advance applications come before the leave
        lte: new Date(`${range[range.length - 1]}T00:00:00Z`),
      },
    },
    select: { reportDate: true, rows: true },
  });
  const { matchPersonByName } = await import("./misEmail");
  const all = await namePool(companyId);
  const staffForMatch = all.filter((p) => isOutside(p.employeeId) || employees.some((e) => e.id === p.employeeId));
  const personFor = (raw: string) => {
    const name = cleanName(raw);
    return name ? (matchPersonByName(staffForMatch, name) ?? matchPersonByName(all, name)) : null;
  };
  const isBlank = (raw: string) => !cleanName(raw) || /^(nil|na|n\/a|none|-+)$/i.test(cleanName(raw));
  const byDate = new Map<string, ReportMention[]>();
  /** "id|date" → where the advance application was seen. */
  const advance = new Map<string, string>();
  const unmatched: { date: string; name: string; text: string }[] = [];
  const inMonth = (d: string) => d.slice(0, 7) === month;
  for (const r of reports) {
    const date = isoOf(r.reportDate);
    const list: ReportMention[] = [];
    for (const row of (r.rows as unknown as PlannedRow[]) ?? []) {
      const raw = (row.raw ?? {}) as Record<string, string>;
      if (isBlank(row.name ?? "")) continue;
      const hit = personFor(row.name);
      if (row.section === "ADVANCE") {
        const periods = periodsIn(raw.leaveDates ?? "");
        const text = `advance leave application on the report of ${shortDate(date)}${row.reason && !/^nil$/i.test(row.reason) ? ` (${row.reason})` : ""}`;
        for (const p of periods)
          for (const d of expandDates(p.from, p.to)) if (hit && !advance.has(`${hit.employeeId}|${d}`)) advance.set(`${hit.employeeId}|${d}`, text);
        if (!hit && inMonth(date)) unmatched.push({ date, name: row.name, text: `Advance leave ${raw.leaveDates ?? ""}` });
        continue;
      }
      const words = `${raw.type ?? ""} ${raw.status ?? ""}`;
      let kind = words.trim() ? kindOf(words) : (row.kind ?? "OTHER");
      // Leave written for later days only: they will be on those days' reports. Check this day.
      if (kind === "LEAVE" && !intimationDays(words, date).some((p) => p.from <= date && p.to >= date)) kind = "OTHER";
      const text = [raw.type, raw.status, row.reason && !/^nil$/i.test(row.reason) ? row.reason : null].filter((x) => x && String(x).trim()).join(" — ");
      list.push({ employeeId: hit?.employeeId ?? null, name: row.name, kind, text });
      if (!hit && inMonth(date)) unmatched.push({ date, name: row.name, text });
    }
    byDate.set(date, list);
  }

  const { leaves, present } = await leaveAndPresent(companyId, range[0], range[range.length - 1]);

  const buildRow = (id: string, name: string, pcal: WorkCalendar) => {
    const line = range.map((date) => {
      const off = offDay(date, pcal);
      const cell = attendanceFor({
        date,
        today,
        off,
        leave: leaves.get(`${id}|${date}`),
        hrPresent: present.has(`${id}|${date}`),
        advance: advance.get(`${id}|${date}`) ?? null,
        mentions: byDate.has(date) ? byDate.get(date)!.filter((m) => m.employeeId === id) : null,
      });
      return { date, off: off?.code ?? null, cell };
    });
    const cells: Record<string, AttCell> = {};
    for (const x of line) if (inMonth(x.date)) cells[x.date] = x.cell;
    /** Weekly offs of this month cut because the leave runs over them. */
    const weeklyOffCut = weeklyOffsInLeave(line).filter(inMonth);
    return { employeeId: id, name, cells, weeklyOffCut, summary: summarize(Object.values(cells)) };
  };
  const rows = employees.map((e) => buildRow(e.id, `${e.firstName} ${e.lastName}`.trim(), forPerson(cal, e)));
  // Payroll people without a login: their days come from the report too.
  const outside = [...new Map(all.filter((p) => isOutside(p.employeeId)).map((p) => [p.employeeId, p])).values()].map((p) => buildRow(p.employeeId, p.name, cal));

  const days = dates.map((d) => {
    const off = offDay(d, cal);
    return {
      date: d,
      day: Number(d.slice(8)),
      dow: DOW[new Date(`${d}T00:00:00Z`).getUTCDay()],
      isOff: !!off,
      offName: off?.name ?? null,
      hasReport: byDate.has(d),
    };
  });
  // The office may have been open on a holiday: a report naming people was uploaded for it.
  const openHolidays = days.filter((d) => offDay(d.date, cal)?.code === "H" && byDate.get(d.date)?.some((m) => ["ABSENT", "HALF_DAY", "LATE", "LEAVE"].includes(m.kind))).map((d) => d.date);
  const missingReports = days
    .filter((d) => !d.isOff && !d.hasReport && d.date < today)
    .map((d) => d.date);
  const workingDays = days.filter((d) => !d.isOff && d.date <= today);
  const presentToday = rows.filter((r) =>
    PRESENT.includes(r.cells[today]?.code as AttCode),
  ).length;

  return {
    month,
    title: new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }),
    today,
    days,
    rows,
    codes: ATT_CODES,
    missingReports,
    openHolidays,
    outside,
    unmatched,
    totals: {
      people: rows.length,
      workingDaysSoFar: workingDays.length,
      reportsUploaded: workingDays.filter((d) => d.hasReport).length,
      absentDays: rows.reduce((n, r) => n + r.summary.absent, 0),
      cutDays: rows.reduce((n, r) => n + r.summary.cutDays, 0),
      leaveDays: rows.reduce((n, r) => n + r.summary.leave, 0),
      presentToday: byDate.has(today) ? presentToday : null,
    },
    rules: [
      "Attendance comes from the Daily Intimation Report uploaded on Leave Records. Anyone not named on a day's report is present.",
      'Approved leave (OL): the person is under "Advance Leave application received" for that day, on any report. It stays approved when the day\'s own report lists them too.',
      "Absent (A): absent, or on leave on the day's report without an advance application, whatever the reason.",
      "Half day = ½ day. Late, work from home and on duty count as present.",
      "Leave on both sides of a weekly off (e.g. Saturday and Monday): the weekly off is cut too, approved or not.",
      "The company gives 1 day a month free, only for approved leave. Other approved days and absent days are taken from the leave balance; without a balance they are cut (Payroll page).",
      "Click a day to set it yourself: present, approved leave or absent. Your choice beats the report.",
      'A working day with no report uploaded shows "NR" and is not counted. A yellow "?" needs a check and is not cut.',
    ],
  };
}

export async function attendanceXlsx(
  companyId: string,
  month?: string,
): Promise<{ name: string; file: Buffer }> {
  const a = await getAttendanceMonth(companyId, month);
  return {
    name: `ATTENDANCE ${a.month}.xlsx`,
    file: buildWorkbook(attendanceBook(a)),
  };
}

/** The Attendance grid as a workbook tab (also used inside the Staff Summary download). */
export function attendanceBook(
  a: Awaited<ReturnType<typeof getAttendanceMonth>>,
): XlsxBook {
  const codeStyle: Record<string, number> = {
    P: 2,
    PL: 2,
    PH: 2,
    PW: 2,
    A: 3,
    OL: 4,
    EL: 3,
    SO: 6,
    OFF: 6,
    "?": 7,
    NR: 6,
  };
  const head = [
    "Name",
    ...a.days.map((d) => `${d.day} ${d.dow}`),
    "Present",
    "Late",
    "Half day",
    "WFH",
    "Absent",
    "Approved leave",
    "Leave + absent days",
    "Attendance %",
    "No report",
  ];
  const styles: XlsxStyle[] = [
    {
      bold: true,
      fill: "1F3A5F",
      color: "FFFFFF",
      border: true,
      align: "center",
    },
    { border: true },
    { border: true, fill: "DCFCE7", color: "166534", align: "center" },
    {
      border: true,
      fill: "FEE2E2",
      color: "B91C1C",
      bold: true,
      align: "center",
    },
    { border: true, fill: "DBEAFE", color: "1D4ED8", align: "center" },
    { border: true, fill: "EDE9FE", color: "6D28D9", align: "center" },
    { border: true, fill: "F3F4F6", color: "6B7280", align: "center" },
    { border: true, fill: "FEF3C7", color: "92400E", align: "center" },
    { bold: true, size: 13 },
  ];
  return {
    styles,
    sheets: [
      {
        name: "Attendance",
        rows: [
          [
            {
              v: `ATTENDANCE — ${a.title.toUpperCase()} (from the Daily Intimation Reports)`,
              s: 8,
            },
          ],
          [],
          head.map((v) => ({ v, s: 0 })),
          ...a.rows.map((r) => [
            { v: r.name, s: 1 },
            ...a.days.map((d) => {
              const c = r.cells[d.date].code;
              return { v: c === "EL" ? "A" : (c ?? ""), s: c ? (codeStyle[c] ?? 1) : 1 };
            }),
            { v: r.summary.present, s: 1 },
            { v: r.summary.late, s: 1 },
            { v: r.summary.halfDay, s: 1 },
            { v: r.summary.wfh, s: 1 },
            { v: r.summary.absent + r.summary.unplannedLeave, s: r.summary.absent + r.summary.unplannedLeave ? 3 : 1 },
            { v: r.summary.plannedLeave, s: 1 },
            { v: r.summary.cutDays, s: r.summary.cutDays ? 3 : 1 },
            { v: r.summary.pct === null ? "" : `${r.summary.pct}%`, s: 1 },
            { v: r.summary.noReport, s: 1 },
          ]),
          [],
          ...ATT_CODES.filter((c) => c.code !== "EL").map((c) => [
            { v: c.code, s: codeStyle[c.code] ?? 1 },
            { v: c.label },
          ]),
          [],
          ["Absent (also leave without an advance application) and approved leave = 1 day; half day = ½. The 1 day concession (approved leave only), the leave balance and weekly offs are on the Payroll tab."],
        ],
        colWidths: [24, ...a.days.map(() => 7), 9, 7, 9, 7, 8, 15, 15, 13, 10],
        freeze: { row: 3, col: 1 },
        tabColor: "16A34A",
      },
    ],
  };
}
