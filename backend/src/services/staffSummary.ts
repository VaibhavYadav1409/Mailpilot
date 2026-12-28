/**
 * Staff Summary — attendance and MIS numbers on one page (Dec 2026).
 *
 * Per person, for a month:
 *   Attendance (services/attendance.ts — from the Daily Intimation Reports):
 *     present, late, half day, WFH, absent, leave, attendance %.
 *   MIS (services/misCircle.ts — the Circle Report):
 *     MIS days complete, red circles, salary days cut, not checked yet.
 * Plus today's snapshot: present today and yesterday's MIS.
 * Read-only: it only combines the two existing reports.
 */
import { buildWorkbook, mergeBooks, type XlsxBook } from "../lib/xlsx";
import { attendanceBook, getAttendanceMonth } from "./attendance";
import { circleBook, getCircleMonth } from "./misCircle";

const LEAVE_CODES = ["OL", "EL", "A", "SO", "ON", "WK"];

export async function getStaffSummary(
  companyId: string,
  month?: string,
  now = new Date(),
) {
  return (await staffSummaryData(companyId, month, now)).summary;
}

export async function staffSummaryData(
  companyId: string,
  month?: string,
  now = new Date(),
) {
  const att = await getAttendanceMonth(companyId, month, now);
  const mis = await getCircleMonth(companyId, att.month, { now });
  return { att, mis, summary: combine(att, mis) };
}

function combine(
  att: Awaited<ReturnType<typeof getAttendanceMonth>>,
  mis: Awaited<ReturnType<typeof getCircleMonth>>,
) {
  const misBy = new Map(mis.rows.map((r) => [r.employeeId, r]));
  const lastMisDay =
    mis.yesterday.slice(0, 7) === att.month ? mis.yesterday : null;

  const ids = [
    ...new Set([
      ...att.rows.map((r) => r.employeeId),
      ...mis.rows.map((r) => r.employeeId),
    ]),
  ];
  const attBy = new Map(att.rows.map((r) => [r.employeeId, r]));
  const rows = ids
    .map((id) => {
      const a = attBy.get(id);
      const m = misBy.get(id);
      const misCodes = m
        ? mis.days
            .filter((d) => d.date <= mis.today)
            .map((d) => m.cells[d.date]?.code ?? null)
        : [];
      const workDays = m
        ? mis.days.filter((d) => d.date < mis.today && !d.isOff)
        : [];
      return {
        employeeId: id,
        name: a?.name ?? m?.name ?? "?",
        attendance: a
          ? {
              present: a.summary.present,
              late: a.summary.late,
              halfDay: a.summary.halfDay,
              wfh: a.summary.wfh,
              absent: a.summary.absent,
              leave: a.summary.leave,
              plannedLeave: a.summary.plannedLeave,
              unplannedLeave: a.summary.unplannedLeave,
              cutDays: a.summary.cutDays,
              pct: a.summary.pct,
              noReport: a.summary.noReport,
              today: a.cells[att.today]?.code ?? null,
            }
          : null,
        mis:
          m && (m.hasMis || m.summary.circles > 0)
            ? {
                complete: misCodes.filter((c) => c === "NC").length,
                incomplete: misCodes.filter((c) => c === "IN").length,
                redCircles: m.summary.circles,
                pendingCircles: m.summary.pendingCircles,
                deductionDays: m.summary.deductionDays,
                leaveOrOff: misCodes.filter((c) => c && LEAVE_CODES.includes(c))
                  .length,
                notChecked: workDays.filter((d) => !m.cells[d.date]?.code)
                  .length,
                lastDay: lastMisDay
                  ? (m.cells[lastMisDay]?.code ?? null)
                  : null,
                message: m.summary.message,
              }
            : null,
      };
    })
    .map((r) => ({
      ...r,
      // Salary days cut this month: attendance (absent + unplanned leave) + MIS (5 red circles = 1 day).
      salary: {
        attendanceDays: r.attendance?.cutDays ?? 0,
        misDays: r.mis?.deductionDays ?? 0,
        totalDays: (r.attendance?.cutDays ?? 0) + (r.mis?.deductionDays ?? 0),
      },
    }))
    .sort((x, y) => x.name.localeCompare(y.name));

  const withAtt = rows.filter((r) => r.attendance);
  const withMis = rows.filter((r) => r.mis);
  return {
    month: att.month,
    title: att.title,
    today: att.today,
    lastMisDay,
    rows,
    totals: {
      people: rows.length,
      presentToday: att.totals.presentToday,
      notPresentToday:
        att.totals.presentToday === null
          ? null
          : withAtt
              .filter((r) =>
                ["A", "OL", "EL"].includes(r.attendance!.today ?? ""),
              )
              .map((r) => r.name),
      reportsUploaded: att.totals.reportsUploaded,
      workingDaysSoFar: att.totals.workingDaysSoFar,
      absentDays: att.totals.absentDays,
      leaveDays: att.totals.leaveDays,
      avgAttendancePct: (() => {
        const p = withAtt
          .map((r) => r.attendance!.pct)
          .filter((x): x is number => x !== null);
        return p.length
          ? Math.round((p.reduce((s, x) => s + x, 0) / p.length) * 10) / 10
          : null;
      })(),
      misPeople: withMis.length,
      lastDayComplete: lastMisDay
        ? withMis.filter((r) => r.mis!.lastDay === "NC").length
        : null,
      lastDayRed: lastMisDay
        ? withMis.filter((r) => r.mis!.lastDay === "CM").length
        : null,
      redCircles: mis.totals.circles,
      deductionDays: mis.totals.deductionDays,
      peopleWithDeduction: mis.totals.peopleWithDeduction,
      attendanceCutDays: rows.reduce((n, r) => n + r.salary.attendanceDays, 0),
      totalCutDays: rows.reduce((n, r) => n + r.salary.totalDays, 0),
      peopleWithAnyCut: rows.filter((r) => r.salary.totalDays > 0).length,
    },
    misStatus: mis.status,
    missingReports: att.missingReports,
  };
}

/**
 * ONE Excel file with everything: "Staff Summary" (attendance + MIS numbers
 * per person), "Attendance" (day-by-day grid) and the full MIS Circle Report
 * tabs (salary deduction, circle sheet, red-circle evidence, rules).
 */
export async function staffSummaryXlsx(
  companyId: string,
  month?: string,
): Promise<{ name: string; file: Buffer }> {
  const { att, mis, summary } = await staffSummaryData(companyId, month);
  const misTabs = circleBook(mis);
  misTabs.sheets = misTabs.sheets.map((sh) => ({
    ...sh,
    name: sh.name.startsWith("MIS") ? sh.name : `MIS ${sh.name}`,
  }));
  const file = buildWorkbook(
    mergeBooks([summaryBook(summary), attendanceBook(att), misTabs]),
  );
  return {
    name: `STAFF SUMMARY ${summary.month} (attendance + MIS).xlsx`,
    file,
  };
}

export function summaryBook(s: ReturnType<typeof combine>): XlsxBook {
  const n = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : v;
  return {
    styles: [
      {
        bold: true,
        fill: "1F3A5F",
        color: "FFFFFF",
        border: true,
        align: "center",
        wrap: true,
      },
      { border: true },
      { border: true, align: "center" },
      { border: true, align: "center", bold: true, color: "B91C1C" },
      { bold: true, size: 13 },
      {
        bold: true,
        fill: "DCFCE7",
        color: "166534",
        border: true,
        align: "center",
      },
      {
        bold: true,
        fill: "DBEAFE",
        color: "1D4ED8",
        border: true,
        align: "center",
      },
      { bold: true, fill: "FEE2E2", color: "B91C1C", border: true, align: "center" },
      { bold: true, fill: "C00000", color: "FFFFFF", border: true, align: "center" },
    ],
    sheets: [
      {
        name: "Staff Summary",
        rows: [
          [
            {
              v: `STAFF SUMMARY — ${s.title.toUpperCase()} — attendance and MIS`,
              s: 4,
            },
          ],
          [],
          [
            { v: "", s: 0 },
            { v: "ATTENDANCE", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "", s: 5 },
            { v: "MIS", s: 6 },
            { v: "", s: 6 },
            { v: "", s: 6 },
            { v: "SALARY DAYS CUT", s: 7 },
            { v: "", s: 7 },
            { v: "", s: 7 },
          ],
          [
            "Name",
            "Present",
            "Late",
            "Half day",
            "WFH",
            "Absent",
            "Planned leave (no cut)",
            "Unplanned leave",
            "Attendance %",
            "MIS complete",
            "Red circles",
            "Not checked",
            "For attendance",
            "For MIS",
            "TOTAL DAYS CUT",
          ].map((v) => ({ v, s: 0 })),
          ...s.rows.map((r) => [
            { v: r.name, s: 1 },
            { v: n(r.attendance?.present), s: 2 },
            { v: n(r.attendance?.late), s: 2 },
            { v: n(r.attendance?.halfDay), s: 2 },
            { v: n(r.attendance?.wfh), s: 2 },
            { v: n(r.attendance?.absent), s: r.attendance?.absent ? 3 : 2 },
            { v: n(r.attendance?.plannedLeave), s: 2 },
            { v: n(r.attendance?.unplannedLeave), s: r.attendance?.unplannedLeave ? 3 : 2 },
            {
              v:
                r.attendance?.pct === null || r.attendance?.pct === undefined
                  ? ""
                  : `${r.attendance.pct}%`,
              s: 2,
            },
            { v: r.mis ? r.mis.complete : "No MIS", s: 2 },
            { v: n(r.mis?.redCircles), s: r.mis?.redCircles ? 3 : 2 },
            { v: n(r.mis?.notChecked), s: 2 },
            { v: r.salary.attendanceDays, s: r.salary.attendanceDays ? 3 : 2 },
            { v: r.salary.misDays, s: r.salary.misDays ? 3 : 2 },
            { v: r.salary.totalDays, s: r.salary.totalDays ? 8 : 2 },
          ]),
          [],
          [
            `Attendance: from the Daily Intimation Reports (not named = present; late / half day / WFH = present). ${s.totals.reportsUploaded} of ${s.totals.workingDaysSoFar} working days have a report.`,
          ],
          [
            `MIS: from the Circle Report — every 5 red circles in a month = 1 day's salary. ${s.misStatus.text}`,
          ],
          [
            "Salary: absent = 1 day cut; unplanned (emergency) leave = 1 day cut, whatever the reason; planned leave = no cut. TOTAL = attendance days + MIS days.",
          ],
        ],
        colWidths: [24, 9, 7, 9, 7, 8, 13, 11, 13, 13, 11, 12, 14, 10, 16],
        freeze: { row: 4, col: 1 },
        tabColor: "1F3A5F",
      },
    ],
  };
}
