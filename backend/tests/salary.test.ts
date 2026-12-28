import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  people: [] as any[],
  entries: [] as any[],
}));
vi.mock("../src/lib/db", () => ({
  prisma: {
    salaryPerson: { findMany: vi.fn(async () => db.people) },
    salaryEntry: { findMany: vi.fn(async (q: any) => db.entries.filter((e) => e.month <= q.where.month.lte).sort((a, b) => a.month.localeCompare(b.month))) },
    misLeave: { findMany: vi.fn(async () => leaveRows) },
  },
}));
let leaveRows: any[] = [];
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));
vi.mock("../src/services/staffSummary", () => ({
  summaryBook: vi.fn(),
  staffSummaryData: vi.fn(async () => ({
    att: { days: [{ date: "2026-12-01" }], rows: [{ employeeId: "a", cells: { "2026-12-01": { code: "EL", note: "x" } }, summary: { toCheck: 1 } }] },
    mis: { today: "2026-12-28", rows: [{ employeeId: "a", cells: { "2026-12-01": { code: "EL" } } }] },
    summary: {
      month: "2026-12",
      title: "December 2026",
      today: "2026-12-28",
      missingReports: [],
      misStatus: { final: false, text: "" },
      rows: [
        { employeeId: "a", name: "Asha Test", attendance: { plannedLeave: 2, unplannedLeave: 1, absent: 1, present: 18 }, mis: { complete: 9, redCircles: 8 }, salary: { misDays: 1 } },
        { employeeId: "b", name: "Boss Test", attendance: { plannedLeave: 0, unplannedLeave: 0, absent: 0, present: 22 }, mis: null, salary: { misDays: 0 } },
      ],
    },
  })),
}));

import { buildXlsx } from "../src/lib/xlsx";
import { attendanceFor } from "../src/services/attendance";
import { leaveAndPresent } from "../src/services/misLeave";
import { computeSalary, getSalaryMonth, linkSalaryRows, parseSalaryFile, salaryBook } from "../src/services/salary";

const base = { salary: 30000, planned: 2, unplanned: 1, absent: 1, misDays: 1, paidLeave: null, otherDays: null, daysCut: null, nps: null, advance: null };
const entry = (o: object) => ({ personId: "p1", month: "2026-12", salary: null, nps: null, paidLeave: null, otherDays: null, daysCut: null, advance: null, note: null, ...o });

describe("salary sum", () => {
  it("cuts unplanned leave, absent and MIS days; planned leave is paid", () => {
    expect(computeSalary(base)).toEqual({ leaveDays: 4, paidLeave: 2, attendanceDays: 2, autoDays: 3, daysCut: 3, cutAmount: 3000, net: 27000 });
  });
  it("follows an edited paid leave, other days, NPS and advance", () => {
    expect(computeSalary({ ...base, paidLeave: 3.5, otherDays: 4, nps: 5000, advance: 2000 })).toMatchObject({ attendanceDays: 0.5, daysCut: 5.5, cutAmount: 5500, net: 17500 });
    expect(computeSalary({ ...base, paidLeave: 10 }).attendanceDays).toBe(0);
  });
  it("HR's own number of days wins — also 0", () => {
    expect(computeSalary({ ...base, daysCut: 0 })).toMatchObject({ autoDays: 3, daysCut: 0, net: 30000 });
    expect(computeSalary({ ...base, daysCut: 31 }).net).toBe(0); // never below zero for days
  });
  it("no salary set = no amount", () => expect(computeSalary({ ...base, salary: null })).toMatchObject({ cutAmount: null, net: null, daysCut: 3 }));
});

describe("salary month", () => {
  beforeEach(() => {
    db.people = [
      { id: "p1", employeeId: "a", name: "Asha Test", hidden: false },
      { id: "p2", employeeId: "b", name: "Boss Test", hidden: true },
      { id: "p3", employeeId: null, name: "Outside Person", hidden: false },
    ];
    db.entries = [
      entry({ month: "2026-11", salary: 30000, nps: 500, advance: 900, daysCut: 7 }),
      entry({ month: "2026-12", advance: 100 }),
      entry({ month: "2027-01", salary: 99999 }),
      entry({ personId: "p3", month: "2026-12", salary: 10000 }),
    ];
  });
  it("carries salary and NPS forward, but not advance or typed days", async () => {
    const s = await getSalaryMonth("c", "2026-12");
    const a = s.rows.find((r) => r.employeeId === "a")!;
    expect(a).toMatchObject({ salary: 30000, nps: 500, advance: 100, daysCut: null, toCheck: 1 });
    expect(a.result).toMatchObject({ daysCut: 3, net: 26400 });
    expect(a.cells).toEqual([{ date: "2026-12-01", att: "EL", note: "x", mis: "EL" }]);
    expect(s.hidden).toEqual([{ personId: "p2", name: "Boss Test" }]);
    expect(s.rows.map((r) => r.name)).toEqual(["Asha Test", "Outside Person"]);
    expect(s.totals).toMatchObject({ net: 36400, salary: 40000, daysCut: 3 });
  });
  it("the Excel tab has the same width in every row", async () => {
    const rows = salaryBook(await getSalaryMonth("c", "2026-12")).sheets[0].rows;
    expect(new Set(rows.slice(2, 6).map((r) => r.length))).toEqual(new Set([17]));
  });
});

describe("salary Excel", () => {
  it("reads name, salary, NPS, hold and the month; skips MIS lines", () => {
    const f = parseSalaryFile(
      buildXlsx({
        name: "S",
        styles: [],
        rows: [
          ["01 TO 30 NOVEMBER- 2026 ATTENDANCE & MIS REPORT"],
          ["Sl. No", "Sub", "Staff Name", "HOLD", "Monthly Salary to be paid", "Monthly  Salary Amount", "Other Deduction (NPS)", "AVD DEDUCT", "Salary to be payble ", "SIR REMARKS"],
          [1, "ATTENDANCE", "Asha Test", 4, 26, 38000, null, 2000, 32933.3],
          [null, "MIS COMPLETED", "Asha Test"],
          [2, "ATTENDANCE", "Gone Person", null, 6, 27000, 5000, null, 5400, "ABSCONDED"],
        ],
      }),
    );
    expect(f.month).toBe("2026-11");
    expect(f.rows).toEqual([
      { line: 3, name: "Asha Test", salary: 38000, nps: null, hold: 4, advance: 2000, remarks: null },
      { line: 5, name: "Gone Person", salary: 27000, nps: 5000, hold: null, advance: null, remarks: "ABSCONDED" },
    ]);
  });
  it("links names, never the same person twice, and marks guesses", () => {
    const staff = [
      { employeeId: "1", name: "Rakesh Kumar Test", email: "rakesh" },
      { employeeId: "2", name: "Joseph", email: "joseph" },
      { employeeId: "3", name: "Naveen Test", email: "naveen" },
    ];
    expect(linkSalaryRows([{ name: "Rakesh Kumar Test" }, { name: "Joji Jopesh" }, { name: "Naveen Test" }, { name: "Parveen Other" }, { name: "RAKESH KUMAR TEST (NIGHT)" }], staff)).toEqual([
      { employeeId: "1", check: false },
      { employeeId: "2", check: true },
      { employeeId: "3", check: false },
      { employeeId: null, check: false },
      { employeeId: null, check: false },
    ]);
  });
});

describe("HR marks a day present", () => {
  const row = (o: object) => ({ id: "l", employeeId: "a", status: "APPROVED", submittedAt: null, reason: null, source: "REPORT", type: "EMERGENCY", fromDate: new Date("2026-12-01"), toDate: new Date("2026-12-03"), ...o });
  const present = row({ type: "PRESENT", source: "MANUAL", fromDate: new Date("2026-12-02"), toDate: new Date("2026-12-02") });
  it("cancels leave for that day only, whichever came first", async () => {
    for (const rows of [[row({}), present], [present, row({})]]) {
      leaveRows = rows;
      const r = await leaveAndPresent("c", "2026-12-01", "2026-12-31");
      expect([...r.leaves.keys()]).toEqual(["a|2026-12-01", "a|2026-12-03"]);
      expect([...r.present]).toEqual(["a|2026-12-02"]);
    }
  });
  it("leave HR adds afterwards counts again", async () => {
    leaveRows = [present, row({ source: "MANUAL", type: "PLANNED" })];
    const r = await leaveAndPresent("c", "2026-12-01", "2026-12-31");
    expect(r.present.size).toBe(0);
    expect(r.leaves.get("a|2026-12-02")?.code).toBe("OL");
  });
  it("beats absent on the report, but not an off day", () => {
    const o = { date: "2026-12-02", today: "2026-12-28", off: null, leave: undefined, mentions: [{ employeeId: "a", name: "A", kind: "ABSENT" as const, text: "" }], hrPresent: true };
    expect(attendanceFor(o).code).toBe("P");
    expect(attendanceFor({ ...o, off: { code: "SU", name: "Sunday" } }).code).toBe("OFF");
  });
});
