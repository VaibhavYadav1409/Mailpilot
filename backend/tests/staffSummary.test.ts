import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));
vi.mock("../src/services/attendance", () => ({
  getAttendanceMonth: vi.fn(async () => ({
    month: "2026-12",
    title: "December 2026",
    today: "2026-12-08",
    missingReports: ["2026-12-07"],
    totals: { people: 2, workingDaysSoFar: 7, reportsUploaded: 6, absentDays: 1, leaveDays: 3, presentToday: 1 },
    rows: [
      { employeeId: "a", name: "Anjali", cells: { "2026-12-08": { code: "P" } }, summary: { present: 5, late: 1, halfDay: 0, wfh: 0, absent: 1, leave: 0, plannedLeave: 0, unplannedLeave: 0, cutDays: 1, pct: 83.3, noReport: 1 } },
      { employeeId: "n", name: "Naveen Pandit", cells: { "2026-12-08": { code: "EL" } }, summary: { present: 3, late: 0, halfDay: 0, wfh: 0, absent: 0, leave: 3, plannedLeave: 1, unplannedLeave: 2, cutDays: 2, pct: 50, noReport: 1 } },
    ],
  })),
}));
vi.mock("../src/services/misCircle", () => ({
  getCircleMonth: vi.fn(async () => ({
    month: "2026-12",
    today: "2026-12-08",
    yesterday: "2026-12-07",
    status: { final: false, text: "Can still change." },
    totals: { people: 2, circles: 6, deductionDays: 1, peopleWithDeduction: 1 },
    days: ["01", "02", "03", "04", "05", "06", "07", "08"].map((d) => ({ date: `2026-12-${d}`, isOff: d === "06" })),
    rows: [
      {
        employeeId: "a",
        name: "Anjali",
        hasMis: true,
        cells: { "2026-12-01": { code: "NC" }, "2026-12-02": { code: "NC" }, "2026-12-03": { code: "CM" }, "2026-12-04": { code: "NC" }, "2026-12-05": { code: "SO" }, "2026-12-07": { code: "CM" } },
        summary: { circles: 6, pendingCircles: 1, deductionDays: 1, message: "6 red circles." },
      },
      { employeeId: "n", name: "Naveen Pandit", hasMis: true, cells: { "2026-12-01": { code: "EL" } }, summary: { circles: 0, pendingCircles: 0, deductionDays: 0, message: "No red circles this month." } },
    ],
  })),
}));

import { getStaffSummary } from "../src/services/staffSummary";

describe("staff summary", () => {
  it("joins attendance and MIS per person", async () => {
    const s = await getStaffSummary("c", "2026-12");
    const a = s.rows.find((r) => r.name === "Anjali")!;
    expect(a.attendance).toMatchObject({ present: 5, late: 1, absent: 1, pct: 83.3, today: "P" });
    expect(a.mis).toMatchObject({ complete: 3, redCircles: 6, deductionDays: 1, leaveOrOff: 1, notChecked: 0, lastDay: "CM" });
    expect(a.salary).toEqual({ attendanceDays: 1, misDays: 1, totalDays: 2 }); // 1 absent + 1 for MIS
    const n = s.rows.find((r) => r.name === "Naveen Pandit")!;
    expect(n.mis).toMatchObject({ complete: 0, leaveOrOff: 1, notChecked: 5 });
    expect(n.salary).toEqual({ attendanceDays: 2, misDays: 0, totalDays: 2 }); // 2 unplanned leave days; planned leave not cut
    expect(s.totals).toMatchObject({ presentToday: 1, notPresentToday: ["Naveen Pandit"], lastDayComplete: 0, lastDayRed: 1, avgAttendancePct: 66.7, redCircles: 6, totalCutDays: 4, attendanceCutDays: 3, peopleWithAnyCut: 2 });
  });
});
