import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));

import { attendanceFor, summarize, type ReportMention } from "../src/services/attendance";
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
  it("leave: the leave record's type wins (planned / emergency)", () => {
    const leave = { leaveId: "l", type: "PLANNED" as const, code: "OL" as const, reason: "Planned leave 3 Dec" };
    expect(day([m("LEAVE", "Leave")], { leave }).code).toBe("OL");
    expect(day([], { leave }).code).toBe("OL"); // leave form, not on the report
    expect(day([m("LEAVE", "Leave")]).code).toBe("EL"); // on the report, no record → counted as leave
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
    const leave = { leaveId: "l", type: "EMERGENCY" as const, code: "EL" as const, reason: "x" };
    expect(day(null, { leave }).code).toBe("EL"); // leave counts even without a report
  });
});

describe("salary cut and HR's own choice", () => {
  it("HR's choice beats the report (planned leave over 'absent' on the report)", () => {
    const leave = { leaveId: "l", type: "PLANNED" as const, code: "OL" as const, reason: "Planned leave — set by HR (no salary cut)", byHr: true };
    expect(day([m("ABSENT", "No intimation")], { leave }).code).toBe("OL");
    expect(day([m("ABSENT")], { leave: { ...leave, byHr: false } }).code).toBe("A"); // a form leave doesn't beat the report
  });
  it("absent and unplanned leave cost a day; planned leave, late, half day don't", () => {
    const s = summarize(["P", "PL", "PH", "A", "EL", "EL", "OL", "SO", "?", "NR"].map((code) => ({ code: code as never, note: null })));
    expect(s).toMatchObject({ absent: 1, plannedLeave: 1, unplannedLeave: 2, cutDays: 3 });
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
