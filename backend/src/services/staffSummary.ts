/**
 * Attendance and MIS numbers per person, joined for the Payroll page (services/salary.ts).
 *
 * Per person, for a month:
 *   Attendance (services/attendance.ts — from the Daily Intimation Reports):
 *     present, late, half day, WFH, absent, leave, attendance %.
 *   MIS (services/misCircle.ts — the Circle Report):
 *     MIS days complete, red circles, salary days cut, not checked yet.
 * Plus today's snapshot: present today and yesterday's MIS.
 * Read-only: it only combines the two existing reports.
 */
import { getAttendanceMonth } from "./attendance";
import { getCircleMonth } from "./misCircle";

const LEAVE_CODES = ["OL", "EL", "A", "SO", "ON", "WK"];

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
          m && (m.hasMis || m.summary.circles + m.summary.broughtForward > 0)
            ? {
                complete: misCodes.filter((c) => c === "NC").length,
                incomplete: misCodes.filter((c) => c === "IN").length,
                redCircles: m.summary.circles,
                broughtForward: m.summary.broughtForward,
                carryForward: m.summary.carryForward,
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
    },
    misStatus: mis.status,
    missingReports: att.missingReports,
  };
}
