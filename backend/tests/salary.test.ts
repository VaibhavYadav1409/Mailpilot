import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  people: [] as any[],
  entries: [] as any[],
  advances: [] as any[],
  offMis: [] as any[],
  links: [] as any[],
  month: "2026-12",
}));
vi.mock("../src/lib/db", () => ({
  prisma: {
    salaryPerson: { findMany: vi.fn(async () => db.people), findFirst: vi.fn(async () => db.people[0]) },
    salaryEntry: { findMany: vi.fn(async (q: any) => db.entries.filter((e) => e.month <= q.where.month.lte).sort((a, b) => a.month.localeCompare(b.month))), updateMany: vi.fn() },
    salaryAdvance: { findMany: vi.fn(async () => db.advances), create: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    payrollLinks: { findMany: vi.fn(async () => db.links), upsert: vi.fn() },
    auditLog: { create: vi.fn() },
    employee: { findMany: vi.fn(async () => db.offMis) },
    misLeave: { findMany: vi.fn(async () => leaveRows) },
  },
}));
let leaveRows: any[] = [];
vi.mock("../src/services/attendance", async (real) => ({
  ...(await real<typeof import("../src/services/attendance")>()),
  getAttendanceMonth: vi.fn(async () => ({ rows: [{ employeeId: "a", summary: { present: 24, plannedLeave: 0, unplannedLeave: 0, absent: 0, halfDay: 0 } }], outside: [] })),
}));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));
vi.mock("../src/services/staffSummary", () => ({
  summaryBook: vi.fn(),
  staffSummaryData: vi.fn(async () => ({
    att: {
      days: [{ date: "2026-12-01" }],
      openHolidays: [],
      unmatched: [],
      rows: [
        { employeeId: "a", name: "Asha Test", weeklyOffCut: ["2026-12-06"], cells: { "2026-12-01": { code: "EL", note: "x" } }, summary: { toCheck: 1, plannedLeave: 2, unplannedLeave: 1, absent: 1, halfDay: 0, present: 18 } },
        { employeeId: "b", name: "Boss Test", weeklyOffCut: [], cells: {}, summary: { plannedLeave: 0, unplannedLeave: 0, absent: 0, halfDay: 0, present: 22 } },
      ],
      outside: [{ employeeId: "person:p3", name: "Outside Person", weeklyOffCut: [], cells: {}, summary: { plannedLeave: 0, unplannedLeave: 0, absent: 2, halfDay: 0, present: 20 } }],
    },
    mis: { today: "2026-12-28", rows: [{ employeeId: "a", cells: { "2026-12-01": { code: "EL" } } }] },
    summary: {
      month: db.month,
      title: "December 2026",
      today: "2026-12-28",
      missingReports: [],
      totals: { presentToday: 1, notPresentToday: [], redCircles: 8 },
      misStatus: { final: false, text: "" },
      rows: [
        { employeeId: "a", name: "Asha Test", attendance: { plannedLeave: 2, unplannedLeave: 1, absent: 1, present: 18 }, mis: { complete: 9, redCircles: 8, deductionDays: 1 } },
        { employeeId: "b", name: "Boss Test", attendance: { plannedLeave: 0, unplannedLeave: 0, absent: 0, present: 22 }, mis: null },
      ],
    },
  })),
}));

import { prisma } from "../src/lib/db";
import { buildXlsx } from "../src/lib/xlsx";
import { attendanceFor } from "../src/services/attendance";
import { leaveAndPresent } from "../src/services/misLeave";
import { advanceFor, leaveBalanceFor, circlesFor, circleSum, computeSalary, daysInMonth } from "../src/services/payrollRules";
import { getSalaryMonth, linkSalaryRows, parseSalaryFile, salaryBook, savePayrollLinks, saveSalaryEntry, setAdvance } from "../src/services/salary";

const base = { salary: 31000, monthDays: 31, paidAuto: 2, unpaidLeave: 1, absent: 1, halfDays: 0, weeklyOffs: 0, misDays: 1, smallDays: 0, bigDays: 0, openBalance: 0, otherDays: null, heldBefore: 0, holdDays: null, leaveCut: null, daysCut: null, nps: null, advance: 0 };
const NONE = { salary: null, nps: null, paidLeave: null, freeLeave: null, fromBalance: null, otherDays: null, daysCut: null, advance: null, note: null, smallCircles: null, bigCircles: null, cfSmall: null, cfBig: null, adjSmall: null, adjBig: null, earlyComing: null, cfEarly: null, earlyLeaving: null, cfLeave: null };
const entry = (o: object) => ({ personId: "p1", month: "2026-12", ...NONE, ...o });

describe("salary sum", () => {
  it("1 day of leave is free, every other day is cut — also approved leave; day = salary / days in the month", () => {
    expect(computeSalary(base)).toMatchObject({ approved: 2, absentDays: 2, freeLeave: 1, attendanceDays: 3, autoDays: 4, cutAmount: 4000, net: 27000 });
    expect(["2026-12", "2026-11", "2027-02", "2028-02"].map(daysInMonth)).toEqual([31, 30, 28, 29]);
  });
  it("the free leave never goes below zero and doesn't cover weekly offs, MIS or circles", () => {
    expect(computeSalary({ ...base, paidAuto: 0, unpaidLeave: 0, absent: 0, misDays: 0 })).toMatchObject({ freeLeave: 0, autoDays: 0 });
    expect(computeSalary({ ...base, paidAuto: 0, unpaidLeave: 0, absent: 0, halfDays: 1, misDays: 0 })).toMatchObject({ freeLeave: 0, autoDays: 0.5 });
    expect(computeSalary({ ...base, paidAuto: 0, unpaidLeave: 0, absent: 0, weeklyOffs: 1, smallDays: 1, bigDays: 1 }).autoDays).toBe(4);
  });
  it("other days, NPS and advance; the leave deduction holds the weekly offs", () => {
    expect(computeSalary({ ...base, weeklyOffs: 1, otherDays: 0.5, misDays: 0, nps: 500, advance: 2000 })).toMatchObject({ attendanceDays: 3, leaveCut: 4, daysCut: 4.5, cutAmount: 4500, net: 24000 });
  });
  it("days on hold are not cut now but next month", () => {
    expect(computeSalary({ ...base, holdDays: 3 })).toMatchObject({ allDays: 4, autoDays: 1, cutAmount: 1000 });
    expect(computeSalary({ ...base, holdDays: 9 }).autoDays).toBe(0);
    expect(computeSalary({ ...base, paidAuto: 0, unpaidLeave: 0, absent: 0, misDays: 0, heldBefore: 3, holdDays: 1 }).autoDays).toBe(2);
  });
  it("the free day covers approved leave only; the balance covers absent days too", () => {
    const absent = { ...base, paidAuto: 0, misDays: 0, openBalance: 9 };
    expect(computeSalary(absent)).toMatchObject({ freeLeave: 0, fromBalance: 2, autoDays: 0 });
    expect(computeSalary({ ...absent, openBalance: 1 })).toMatchObject({ fromBalance: 1, autoDays: 1 });
    expect(computeSalary({ ...absent, openBalance: -4 })).toMatchObject({ fromBalance: 0, owed: 4, autoDays: 6 });
    expect(computeSalary({ ...absent, paidAuto: 3 })).toMatchObject({ freeLeave: 1, fromBalance: 4, autoDays: 0 });
    expect(computeSalary({ ...absent, paidAuto: 3, openBalance: -4 })).toMatchObject({ freeLeave: 1, fromBalance: 0, autoDays: 8 });
  });
  it("HR's own number of days wins — also 0; no salary = no amount", () => {
    expect(computeSalary({ ...base, daysCut: 0 })).toMatchObject({ autoDays: 4, daysCut: 0, net: 31000 });
    expect(computeSalary({ ...base, salary: null })).toMatchObject({ cutAmount: null, net: null, daysCut: 4 });
  });
  it("a typed leave deduction replaces only the leave part — also 0", () => {
    expect(computeSalary({ ...base, weeklyOffs: 1, leaveCut: 2 })).toMatchObject({ autoLeaveCut: 4, leaveCut: 2, daysCut: 3, net: 28000 });
    expect(computeSalary({ ...base, leaveCut: 0 })).toMatchObject({ leaveCut: 0, daysCut: 1, net: 30000 });
  });
});

describe("late circles", () => {
  it("small: 5 → 4 carried; 6 → 1 day. Big: 3 → 2 carried; 4 → 1 day", () => {
    expect(circleSum(0, 5, 0, 5)).toMatchObject({ waived: 1, days: 0, next: 4 });
    expect(circleSum(0, 6, 0, 5)).toMatchObject({ waived: 1, days: 1, next: 0 });
    expect(circleSum(0, 3, 0, 3)).toMatchObject({ waived: 1, days: 0, next: 2 });
    expect(circleSum(0, 4, 0, 3)).toMatchObject({ waived: 1, days: 1, next: 0 });
    expect(circleSum(1, 8, 0, 3)).toMatchObject({ days: 2, next: 2 }); // brought forward 1 + 8 − 1 = 8
    expect(circleSum(0, 0, 0, 3)).toMatchObject({ waived: 0, days: 0, next: 0 });
  });
  it("coming early removes a circle", () => expect(circleSum(0, 6, 1, 5)).toMatchObject({ days: 0, next: 4 }));
  it("carries through the months, also ones with nothing typed", () => {
    const list = [entry({ month: "2026-11", smallCircles: 5, bigCircles: 3 }), entry({ month: "2027-01", smallCircles: 3, bigCircles: 2 })] as never;
    expect(circlesFor(list, "2026-12").small).toMatchObject({ cf: 4, current: 0, next: 3 });
    expect(circlesFor(list, "2027-01")).toMatchObject({ small: { cf: 3, days: 1, next: 0 }, big: { cf: 1, days: 0, next: 2 } });
    expect(circlesFor([entry({ month: "2027-01", cfSmall: 0, smallCircles: 1 })] as never, "2027-01").small.next).toBe(0);
  });
});

describe("advance recovery", () => {
  const item = { amount: 5000, monthly: 2000, startMonth: "2026-12" };
  it("the instalment every month until nothing is left", () => {
    expect(advanceFor([item], [], "2026-11").deduct).toBe(0);
    expect(advanceFor([item], [], "2026-12")).toMatchObject({ amount: 5000, start: "2026-12", open: 5000, planned: 2000, deduct: 2000, left: 3000 });
    expect(advanceFor([item], [], "2027-02")).toMatchObject({ amount: 5000, open: 1000, planned: 1000, deduct: 1000, left: 0 });
    expect(advanceFor([item], [], "2027-03").deduct).toBe(0);
  });
  it("keeps a month-wise history, and says when it ends", () => {
    const a = advanceFor([{ amount: 10000, recovered: 2000, monthly: 3000, startMonth: "2026-12" }], [], "2027-01");
    expect(a).toMatchObject({ amount: 10000, open: 5000, left: 2000, finish: "2027-02" });
    expect(a.history).toEqual([{ month: "2026-12", open: 8000, deduct: 3000, left: 5000 }, { month: "2027-01", open: 5000, deduct: 3000, left: 2000 }]);
  });
  it("a month typed by HR counts instead", () => expect(advanceFor([item], [{ month: "2026-12", advance: 0 }], "2027-01")).toMatchObject({ open: 5000, deduct: 2000 }));
  it("a deduction typed in the table stays for the next months, and never takes more than is left", () => {
    const typed = [{ month: "2026-12", advance: 3000 }];
    const it = { ...item, amount: 8000, monthly: 0 };
    expect(advanceFor([it], [], "2026-12")).toMatchObject({ deduct: 0, left: 8000 });
    expect(["2026-12", "2027-01", "2027-02", "2027-03"].map((m) => advanceFor([it], typed, m).deduct)).toEqual([3000, 3000, 2000, 0]);
    expect(advanceFor([it], [{ month: "2026-12", advance: 9000 }], "2026-12")).toMatchObject({ deduct: 8000, left: 0 });
  });
  it("a new advance after the old one is paid back starts fresh", () =>
    expect(advanceFor([item, { amount: 900, monthly: 300, startMonth: "2027-05" }], [], "2027-06")).toMatchObject({ amount: 900, start: "2027-05", deduct: 300, left: 300 }));
  it("typed without an advance on record = just that month", () => expect(advanceFor([], [{ month: "2026-12", advance: 700 }], "2026-12").deduct).toBe(700));
});

describe("leave balance", () => {
  const came = { present: 24, paidAuto: 0, unpaidLeave: 0, absent: 0, halfDays: 0 };
  const run = (days: Record<string, object>, typed: object[], month: string) =>
    leaveBalanceFor(typed.map((t) => ({ month: "2026-12", cfLeave: null, ...t })), (m) => (days[m] ? { ...came, ...days[m] } : null), month);
  it("came every day in December: 2 leaves can be taken in January", () => {
    expect(run({ "2026-12": {} }, [], "2026-12")).toMatchObject({ open: 0, earned: 1, close: 1 });
    expect(run({ "2026-12": {}, "2027-01": { paidAuto: 2 } }, [], "2027-01")).toEqual({ open: 1, available: 2, used: 1, earned: 0, close: 0, autoClose: 0 });
  });
  it("any leave, also half a day or approved leave, earns nothing", () => {
    for (const d of [{ absent: 1 }, { halfDays: 1 }, { paidAuto: 1 }, { unpaidLeave: 1 }, { present: 0 }]) expect(run({ "2026-12": d }, [], "2026-12")!.earned).toBe(0);
  });
  it("December's typed balance is carried on; closing = available − approved leave", () => {
    const days = { "2026-12": { paidAuto: 3 }, "2027-01": { paidAuto: 1 }, "2027-02": {} };
    expect(run(days, [{ cfLeave: 5 }], "2026-12")).toMatchObject({ open: 5, available: 6, used: 2, close: 3 });
    expect(run(days, [{ cfLeave: 5 }], "2027-01")).toMatchObject({ open: 3, available: 4, used: 0, close: 3 });
    expect(run(days, [{ cfLeave: 5 }], "2027-02")).toMatchObject({ open: 3, available: 4, earned: 1, close: 4 });
  });
  it("a typed closing balance is next month's opening", () => {
    const days = { "2026-12": { paidAuto: 3 }, "2027-01": { paidAuto: 2 } };
    const t = [{ cfLeave: 5, closeLeave: 1 }];
    expect(run(days, t, "2026-12")).toMatchObject({ open: 5, used: 2, autoClose: 3, close: 1 });
    expect(run(days, t, "2027-01")).toMatchObject({ open: 1, used: 1, close: 0 });
    expect(run({}, [{ closeLeave: 2 }], "2027-01")).toMatchObject({ open: 2 });
  });
  it("a balance below zero is cut that month and starts from 0 again; the free leave still counts", () => {
    const days = { "2027-01": { paidAuto: 2 }, "2027-02": {} };
    const t = [{ month: "2027-01", cfLeave: -4 }];
    expect(run(days, t, "2027-01")).toEqual({ open: -4, available: 1, used: 0, earned: 0, close: 0, autoClose: 0 });
    expect(run(days, t, "2027-02")).toMatchObject({ open: 0, earned: 1, close: 1 });
    expect(run({ "2026-12": {} }, [{ cfLeave: -2 }], "2026-12")).toMatchObject({ open: -2, earned: 1, close: 1 });
  });
  it("someone only absent gets no free day and uses the balance", () => {
    expect(run({ "2027-01": { absent: 2 } }, [{ month: "2027-01", cfLeave: 5 }], "2027-01")).toEqual({ open: 5, available: 5, used: 2, earned: 0, close: 3, autoClose: 3 });
    expect(run({ "2026-12": { absent: 1 } }, [{ cfLeave: 16 }], "2026-12")).toMatchObject({ available: 16, used: 1, close: 15 });
  });
  it("never used below zero; nothing known = no balance", () => {
    expect(run({ "2027-01": { paidAuto: 9 } }, [{ cfLeave: 2 }], "2027-01")).toMatchObject({ used: 2, close: 0 });
    expect(run({}, [], "2027-01")).toBeNull();
    expect(run({ "2026-11": {} }, [], "2026-11")).toBeNull();
  });
});

describe("the month's links", () => {
  it("keeps web links only; the query form stays for later months, the MIS sheet doesn't", async () => {
    await expect(savePayrollLinks("c", "me", "2026-12", { misLink: "javascript:alert(1)" })).rejects.toThrow("https://");
    await savePayrollLinks("c", "me", "2026-12", { queryLink: " https://forms.gle/x " });
    expect(prisma.payrollLinks.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { misLink: undefined, queryLink: "https://forms.gle/x" } }));
    db.links = [{ month: "2026-11", misLink: "https://a", queryLink: "https://q" }, { month: "2026-12", misLink: null, queryLink: null }];
    expect((await getSalaryMonth("c", "2026-12")).links).toEqual({ mis: null, query: "https://q" });
    db.links = [];
  });
});

describe("the advance boxes", () => {
  const set = (patch: object, month = "2026-12") => setAdvance("c", "me", month, { personId: "p1" }, patch);
  const changed = (data: object) => expect(prisma.salaryAdvance.updateMany).toHaveBeenLastCalledWith({ where: { id: "x", companyId: "c" }, data });
  beforeEach(() => {
    vi.clearAllMocks();
    db.people = [{ id: "p1", name: "Asha Test" }];
    db.entries = [];
    db.advances = [];
  });
  it("start of month: adds an advance, corrects or removes it only in the month it began", async () => {
    await set({ start: 8000 });
    expect(prisma.salaryAdvance.create).toHaveBeenCalledWith({ data: { companyId: "c", personId: "p1", amount: 8000, monthly: 0, startMonth: "2026-12" } });
    db.advances = [{ id: "x", recovered: 2000, amount: 10000, monthly: 1000, startMonth: "2026-12" }];
    await set({ start: 7000 });
    changed({ recovered: 3000 });
    await set({ start: 12000 });
    changed({ amount: 12000, recovered: 0 });
    await expect(set({ start: 7000 }, "2027-01")).rejects.toThrow("last month's closing");
    await expect(set({ start: null }, "2027-01")).rejects.toThrow("bin");
    expect(prisma.salaryAdvance.deleteMany).not.toHaveBeenCalled();
    await set({ start: null });
    expect(prisma.salaryAdvance.deleteMany).toHaveBeenCalledWith({ where: { id: "x", companyId: "c" } });
    expect(prisma.salaryEntry.updateMany).toHaveBeenCalledWith({ where: { companyId: "c", personId: "p1", month: { gte: "2026-12" } }, data: { advance: null, updatedById: "me" } });
  });
  it("the original amount and date don't change what is still owed", async () => {
    await expect(set({ amount: 100 })).rejects.toThrow("Type the advance first");
    db.advances = [{ id: "x", recovered: 0, amount: 8000, monthly: 1000, startMonth: "2026-12" }];
    await set({ amount: 10000 });
    changed({ amount: 10000, recovered: 2000 });
    await expect(set({ amount: 5000 })).rejects.toThrow("still owed");
    await set({ givenOn: "2026-11-05" });
    changed({ givenOn: "2026-11-05" });
  });
  it("a paid-back advance is left alone; two running ones are changed inside the person", async () => {
    db.advances = [{ id: "x", amount: 1000, monthly: 1000, startMonth: "2026-10" }];
    await set({ start: 500 });
    expect(prisma.salaryAdvance.create).toHaveBeenCalled();
    expect(prisma.salaryAdvance.updateMany).not.toHaveBeenCalled();
    db.advances = [1, 2].map((id) => ({ id, amount: 9000, monthly: 10, startMonth: "2026-12" }));
    await expect(set({ start: 500 })).rejects.toThrow("2 advances");
  });
  it("opening figures can't be typed after December 2026", async () => {
    await expect(saveSalaryEntry("c", "me", "2027-01", { personId: "p1" }, { cfLeave: 3 })).rejects.toThrow("last month's closing");
  });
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
    // 2 approved + 2 absent − 1 concession + 1 Sunday + 1 MIS = 5 days of 30000 / 31.
    expect(a.result).toMatchObject({ approved: 2, absentDays: 2, daysCut: 5, cutAmount: 4839, net: 24561 });
    expect(a.cells).toEqual([{ date: "2026-12-01", att: "EL", note: "x", mis: "EL" }]);
    expect(s.hidden).toEqual([{ personId: "p2", name: "Boss Test" }]);
    expect(s.rows.map((r) => r.name)).toEqual(["Asha Test", "Outside Person"]);
    expect(s.totals).toMatchObject({ net: 33916, salary: 40000, daysCut: 7, approvedLeave: 2, absent: 4 });
  });
  it("payable days = present, a half day ½; working days are the whole month", async () => {
    const s = await getSalaryMonth("c", "2026-12");
    expect(s.workingDays).toBe(1);
    expect(s.rows[0]).toMatchObject({ payableDays: 18, dayRate: 967.74 });
  });
  it("last month's hold is cut this month only", async () => {
    db.entries = [entry({ month: "2026-10", holdDays: 5 }), entry({ month: "2026-11", salary: 30000, holdDays: 4 })];
    const a = (await getSalaryMonth("c", "2026-12")).rows.find((r) => r.employeeId === "a")!;
    expect(a).toMatchObject({ heldBefore: 4, holdDays: null, result: { daysCut: 9 } });
  });
  it("in January the balance earned in December covers leave days", async () => {
    db.month = "2027-01";
    db.entries = [entry({ month: "2026-12", salary: 31000, cfLeave: 1 })];
    const a = (await getSalaryMonth("c", "2027-01")).rows.find((r) => r.employeeId === "a")!;
    db.month = "2026-12";
    // December (read from attendance): every day present → 1 + 1. January: 2 approved + 2 absent − 1 free − 2 from the balance.
    expect(a.leave).toMatchObject({ open: 2, available: 3, used: 2, earned: 0, close: 0 });
    expect(a.result).toMatchObject({ freeLeave: 1, fromBalance: 2, attendanceDays: 1 });
  });
  it("numbers people inside each company, from 1 again for the next", async () => {
    db.people = [["p1", "a", "Asha Test", " Beta Ltd"], ["p2", "b", "Boss Test", "ALPHA LTD"], ["p3", null, "Outside Person", "beta ltd"], ["p4", null, "Zed", null], ["p5", null, "Con", "Alpha Ltd", true]].map(([id, employeeId, name, firm, contract]) => ({ id, employeeId, name, firm, contract, hidden: false }));
    const s = await getSalaryMonth("c", "2026-12");
    expect(s.rows.map((r) => `${r.company} ${r.sl} ${r.name}`)).toEqual(["ALPHA LTD 1 Boss Test", "BETA LTD 1 Asha Test", "BETA LTD 2 Outside Person", "COMPANY NOT SET 1 Zed", "CONTRACTUAL AND OTHER 1 Con"]);
    expect(s.period).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    const tab = salaryBook(s).sheets[0].rows as { v: string }[][];
    expect(tab[1][0].v).toContain("01 December 2026 to 31 December 2026");
    expect(tab[3][1].v).toBe("ALPHA LTD (1)");
  });
  it("the Advances tab counts the people and lists every date", async () => {
    db.advances = [{ id: "x", personId: "p1", amount: 10000, recovered: 2000, givenOn: "2026-10-05", monthly: 3000, startMonth: "2026-12", department: "Dealing", approvedBy: null }];
    const s = await getSalaryMonth("c", "2026-12");
    db.advances = [];
    expect(s.totals).toMatchObject({ advancePeople: 1, advancePending: 8000, advanceBalance: 7900 }); // ₹100 typed for December
    const text = JSON.stringify(salaryBook(s).sheets[1].rows);
    for (const t of ["1 PERSON", "05 October 2026", "paid back earlier", "31 December 2026", "December 2026 salary"]) expect(text).toContain(t);
  });
  it("the Excel ends with the actual salary and has the same width in every row", async () => {
    const rows = salaryBook(await getSalaryMonth("c", "2026-12")).sheets[0].rows;
    expect(new Set(rows.slice(2, 6).map((r) => r.length)).size).toBe(1);
    expect((rows[2].at(-1) as { v: string }).v).toBe("ACTUAL SALARY");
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
      { line: 3, name: "Asha Test", salary: 38000, nps: null, hold: 4, advance: 2000, remarks: null, firm: null, leaveBalance: null, advanceLeft: null },
      { line: 5, name: "Gone Person", salary: 27000, nps: 5000, hold: null, advance: null, remarks: "ABSCONDED", firm: null, leaveBalance: null, advanceLeft: null },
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
