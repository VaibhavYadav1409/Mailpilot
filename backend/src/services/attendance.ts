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
  type PlannedRow,
  type RowKind,
} from "./misIntimation";
import { leaveAndPresent, type LeaveDay } from "./misLeave";
import { businessDateString } from "./msiService";
import {
  forPerson,
  getWorkCalendar,
  offDay,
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
 * A   absent             OL  planned leave        EL  emergency leave         SO  Saturday off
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
  { code: "OL", label: "Planned leave", tone: "blue", counts: "leave" },
  { code: "EL", label: "Emergency leave", tone: "purple", counts: "leave" },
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
  SATURDAY_OFF: "SO",
  LATE: "PL",
  HALF_DAY: "PH",
  WFH: "PW",
  OTHER: "?",
};
const PRESENT: AttCode[] = ["P", "PL", "PH", "PW"];

/**
 * Pure: one person's day.
 * `mentions` = this person's rows on the day's report (null = no report that day).
 */
export function attendanceFor(o: {
  date: string;
  today: string;
  off: { code: string; name: string } | null;
  leave: LeaveDay | undefined;
  mentions: ReportMention[] | null;
  /** HR marked this day as present. */
  hrPresent?: boolean;
}): AttCell {
  if (o.date > o.today) return { code: null, note: null };
  if (o.off) return { code: "OFF", note: o.off.name };
  if (o.hrPresent) return { code: "P", note: "Present — set by HR" };
  // HR's own decision (Attendance page / Leave Records) beats everything on the report.
  if (o.leave?.byHr) return { code: o.leave.code, note: o.leave.reason };
  const named = o.mentions ?? [];
  // Strongest first: absent > leave > Saturday off > check > late/half day/WFH.
  const leaveRow = named.find((m) => m.kind === "LEAVE");
  const absent = named.find((m) => m.kind === "ABSENT");
  if (absent)
    return { code: "A", note: absent.text || "Absent (Intimation Report)" };
  if (o.leave && o.leave.code !== "A")
    return {
      code: o.leave.code === "SO" ? "SO" : o.leave.code,
      note: o.leave.reason,
    };
  if (o.leave?.code === "A") return { code: "A", note: o.leave.reason };
  if (leaveRow)
    return {
      code: "EL",
      note: `${leaveRow.text || "Leave"} (Intimation Report — no leave record found, counted as leave)`,
    };
  const so = named.find((m) => m.kind === "SATURDAY_OFF");
  if (so) return { code: "SO", note: "Saturday off (Intimation Report)" };
  const other = named.find((m) => m.kind === "OTHER");
  const presentNote = named.filter(
    (m) => m.kind === "LATE" || m.kind === "HALF_DAY" || m.kind === "WFH",
  );
  if (presentNote.length) {
    const m = presentNote[0];
    return {
      code: KIND_CODE[m.kind]!,
      note:
        [m.text, other ? `also: ${other.text}` : null]
          .filter(Boolean)
          .join(" · ") || null,
    };
  }
  if (other)
    return { code: "?", note: other.text || "Named on the Intimation Report" };
  if (o.mentions === null)
    return {
      code: o.date === o.today ? null : "NR",
      note:
        o.date === o.today
          ? null
          : "No Intimation Report uploaded for this day.",
    };
  return { code: "P", note: null };
}

/**
 * Salary rule for attendance (Dec 2026): absent = 1 day cut; unplanned
 * (emergency) leave = 1 day cut, whatever the reason given on the report;
 * planned leave = no cut. Late, half day, WFH, Saturday off: no cut.
 */
export const ATT_CUT: Partial<Record<AttCode, number>> = { A: 1, EL: 1 };

export interface AttSummary {
  present: number;
  late: number;
  halfDay: number;
  wfh: number;
  absent: number;
  leave: number;
  /** Planned leave days (no salary cut). */
  plannedLeave: number;
  /** Unplanned / emergency leave days (salary cut). */
  unplannedLeave: number;
  /** Salary days cut for attendance: absent + unplanned leave. */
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
        gte: new Date(`${dates[0]}T00:00:00Z`),
        lte: new Date(`${dates[dates.length - 1]}T00:00:00Z`),
      },
    },
    select: { reportDate: true, rows: true },
  });
  const { people } = await import("./misLeave");
  const { matchPersonByName } = await import("./misEmail");
  const all = await people(companyId);
  const staffForMatch = all.filter((p) =>
    employees.some((e) => e.id === p.employeeId),
  );
  const byDate = new Map<string, ReportMention[]>();
  const unmatched: { date: string; name: string; text: string }[] = [];
  for (const r of reports) {
    const date = isoOf(r.reportDate);
    const list: ReportMention[] = [];
    for (const row of (r.rows as unknown as PlannedRow[]) ?? []) {
      if (row.section !== "INTIMATION") continue; // advance applications are leave for other days (already in leave records)
      const raw = (row.raw ?? {}) as Record<string, string>;
      const name = cleanName(row.name ?? "");
      if (!name || /^(nil|na|n\/a|none|-+)$/i.test(name)) continue;
      const hit =
        matchPersonByName(staffForMatch, name) ?? matchPersonByName(all, name);
      const kind = row.kind ?? kindOf(`${raw.type ?? ""} ${raw.status ?? ""}`);
      const text = [
        raw.type,
        raw.status,
        row.reason && !/^nil$/i.test(row.reason) ? row.reason : null,
      ]
        .filter((x) => x && String(x).trim())
        .join(" — ");
      list.push({
        employeeId: hit?.employeeId ?? null,
        name: row.name,
        kind,
        text,
      });
      if (!hit) unmatched.push({ date, name: row.name, text });
    }
    byDate.set(date, list);
  }

  const { leaves, present } = await leaveAndPresent(companyId, dates[0], dates[dates.length - 1]);

  const rows = employees.map((e) => {
    const pcal = forPerson(cal, e);
    const cells: Record<string, AttCell> = {};
    for (const date of dates) {
      const mentions = byDate.has(date)
        ? byDate.get(date)!.filter((m) => m.employeeId === e.id)
        : null;
      cells[date] = attendanceFor({
        date,
        today,
        off: offDay(date, pcal),
        leave: leaves.get(`${e.id}|${date}`),
        hrPresent: present.has(`${e.id}|${date}`),
        mentions,
      });
    }
    return {
      employeeId: e.id,
      name: `${e.firstName} ${e.lastName}`.trim(),
      cells,
      summary: summarize(Object.values(cells)),
    };
  });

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
      "Late, half day and work from home count as present (shown with a note).",
      "Absent, planned leave (OL) and emergency leave (EL) are not present. Leave from the leave form or added in MailPilot also counts.",
      "Salary: absent = 1 day cut; unplanned (emergency) leave = 1 day cut, whatever the reason on the report; planned leave = no cut.",
      "Click a day to set it yourself: present, planned leave (no cut), unplanned leave (cut) or absent (cut). Your choice beats the report and shows on the MIS Circle Report too.",
      "Sundays, the 2nd Saturday, holidays and Saturday off are off days — not counted.",
      'A working day with no report uploaded shows "NR" and is not counted — upload that day\'s report to fill it in.',
      "Attendance is separate from MIS: it does not change MIS circles or salary.",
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
    EL: 5,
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
    "Planned leave",
    "Unplanned leave",
    "Salary days cut",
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
              return { v: c ?? "", s: c ? (codeStyle[c] ?? 1) : 1 };
            }),
            { v: r.summary.present, s: 1 },
            { v: r.summary.late, s: 1 },
            { v: r.summary.halfDay, s: 1 },
            { v: r.summary.wfh, s: 1 },
            { v: r.summary.absent, s: r.summary.absent ? 3 : 1 },
            { v: r.summary.plannedLeave, s: 1 },
            { v: r.summary.unplannedLeave, s: r.summary.unplannedLeave ? 3 : 1 },
            { v: r.summary.cutDays, s: r.summary.cutDays ? 3 : 1 },
            { v: r.summary.pct === null ? "" : `${r.summary.pct}%`, s: 1 },
            { v: r.summary.noReport, s: 1 },
          ]),
          [],
          ...ATT_CODES.map((c) => [
            { v: c.code, s: codeStyle[c.code] ?? 1 },
            { v: c.label },
          ]),
          [],
          ["Salary: absent = 1 day cut; unplanned (emergency) leave = 1 day cut; planned leave = no cut."],
        ],
        colWidths: [24, ...a.days.map(() => 7), 9, 7, 9, 7, 8, 13, 15, 15, 13, 10],
        freeze: { row: 3, col: 1 },
        tabColor: "16A34A",
      },
    ],
  };
}
