import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));

import { attendanceFor, summarize, weeklyOffsInLeave, type ReportMention } from "../src/services/attendance";
import { cleanName } from "../src/services/misIntimation";
import { matchPersonByName } from "../src/services/misEmail";

const day = (mentions: ReportMention[] | null, extra: Partial<Parameters<typeof attendanceFor>[0]> = {}) =>
  attendanceFor({ date: "2026-12-03", today: "2026-12-08", off: null, leave: undefined, mentions, ...extra });
const m = (kind: ReportMention["kind"], text = ""): ReportMention => ({ employeeId: "e1", name: "Mr. X", kind, text });

describe("attendance for one day", () => {
  it("not named on the day's report = present", () => expect(day([]).code).toBe("P"));
  it("late, half day, WFH = present with a note", () => {
    expect(day([m("LATE", "Late — 10:40")])).toEqual({ code: "PL", note: "Late — 10:40" });
    expect(day([m("HALF_DAY")]).code).toBe("PH");
    expect(day([m("WFH")]).code).toBe("PW");
  });
  it("absent on the report = absent", () => expect(day([m("ABSENT", "No intimation")]).code).toBe("A"));
  it("paid only with an advance application — also when the day's report lists them", () => {
    const advance = "advance leave application on the report of Tue 29 Dec";
    expect(day([m("LEAVE", "Leave")], { advance }).code).toBe("OL");
    expect(day([m("ABSENT")], { advance }).code).toBe("OL");
    expect(day([], { advance }).code).toBe("OL");
    expect(day([m("LEAVE", "Leave")]).code).toBe("EL");
    expect(day([m("LATE", "Late")], { advance }).code).toBe("PL"); // they came after all
  });
  it("leave form only: cut when the report names them, else a check", () => {
    const leave = { leaveId: "l", type: "PLANNED" as const, code: "OL" as const, reason: "Planned leave 3 Dec.", source: "FORM" };
    expect(day([m("LEAVE")], { leave }).code).toBe("EL");
    expect(day([], { leave }).code).toBe("?");
  });
  it("Saturday off / something else / off days", () => {
    expect(day([m("SATURDAY_OFF")]).code).toBe("SO");
    expect(day([m("OTHER", "NISM Exam")])).toEqual({ code: "?", note: "NISM Exam" });
    expect(day([m("ABSENT")], { off: { code: "SU", name: "Sunday" } })).toEqual({ code: "OFF", note: "Sunday" });
  });
  it("no report uploaded = NR (past) / nothing yet (today) / blank (future)", () => {
    expect(day(null).code).toBe("NR");
    expect(day(null, { date: "2026-12-08" }).code).toBeNull();
    expect(day([], { date: "2026-12-09" }).code).toBeNull();
  });
});

describe("salary cut and HR's own choice", () => {
  it("HR's choice beats the report", () => {
    const leave = { leaveId: "l", type: "PLANNED" as const, code: "OL" as const, reason: "Paid leave — set by HR.", byHr: true, paid: true };
    expect(day([m("ABSENT", "No intimation")], { leave }).code).toBe("OL");
    // "Planned" typed on Leave Records without an advance application is not paid.
    expect(day([m("ABSENT")], { leave: { ...leave, paid: false } }).code).toBe("EL");
    expect(day([m("LATE")], { leave: { ...leave, paid: false } }).code).toBe("?"); // the two don't agree
    expect(day([], { leave: { ...leave, paid: false }, advance: "x" }).code).toBe("OL");
  });
  it("absent and leave cost a day, approved leave a day, half day ½; late nothing", () => {
    const s = summarize(["P", "PL", "PH", "A", "EL", "EL", "OL", "SO", "?", "NR"].map((code) => ({ code: code as never, note: null })));
    expect(s).toMatchObject({ absent: 1, plannedLeave: 1, unplannedLeave: 2, cutDays: 4.5 });
  });
});

describe("month summary", () => {
  it("present % over present + absent + leave", () => {
    const s = summarize([{ code: "P", note: null }, { code: "PL", note: null }, { code: "A", note: null }, { code: "OL", note: null }, { code: "OFF", note: null }, { code: "NR", note: null }, { code: null, note: null }]);
    expect(s).toMatchObject({ present: 2, late: 1, absent: 1, leave: 1, noReport: 1, counted: 4, pct: 50 });
  });
});

describe("names on the report", () => {
  const staff = [
    { name: "Diya", email: "diya" },
    { name: "Manoj Goyal", email: "manoj.goyal" },
    { name: "Manoj Kapoor", email: "manoj.kapoor" },
    { name: "Mahender Singh", email: "mahender" },
  ];
  it('"Ms.Diya" (no space) and "Manoj Goel" now match', () => {
    expect(cleanName("Ms.Diya")).toBe("Diya");
    expect(matchPersonByName(staff, cleanName("Ms.Diya"))?.name).toBe("Diya");
    expect(matchPersonByName(staff, cleanName("Mr. Manoj Goel"))?.name).toBe("Manoj Goyal");
    expect(matchPersonByName(staff, cleanName("Mr. Mahendra Singh"))?.name).toBe("Mahender Singh");
    expect(matchPersonByName(staff, cleanName("Mr. Joji Jopesh"))).toBeNull();
  });
});

describe("weekly off inside continuous leave", () => {
  // "Fr:P Sa:A Su:off Mo:EL" → days
  const days = (t: string) => t.split(" ").map((x, i) => ({ date: String(i), off: ["SU", "SSO", "H"].includes(x) ? x : null, cell: { code: (["SU", "SSO", "H"].includes(x) ? "OFF" : x === "-" ? null : x) as never, note: null } }));
  it.each([
    ["A SU EL", ["1"]], // Saturday + Monday
    ["OL SU OL", ["1"]], // approved: still cut
    ["P SU A", []],
    ["A SU P", []],
    ["A SU -", []], // Monday not known yet
    ["OL SSO SU OL", ["1", "2"]],
    ["A H SU A", ["2"]], // the holiday itself is not cut
    ["PH SU A", []], // came for half a day
    ["A SO SU A P SU A", ["1", "2"]],
    ["OL OL SU OL OL SU OL", ["2", "5"]],
  ])("%s", (t, want) => expect(weeklyOffsInLeave(days(t))).toEqual(want));
});
