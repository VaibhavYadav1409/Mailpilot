import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));

import { TENTATIVE_NSE_2027, asTestEmail, describeHolidays, parseHolidayLines, payrollRow, sameAsYesterday } from "../src/services/lab/labPure";
import type { MisSheetInput } from "../src/services/misSheet";

const serial = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000 + 25569;

function sheet(rows: Record<string, [unknown, unknown]>): MisSheetInput {
  const values: unknown[][] = [["MIS"], ["Particulars", serial("2026-12-04"), serial("2026-12-05")]];
  for (const [label, [a, b]] of Object.entries(rows)) values.push([label, a, b]);
  return { name: "Dec", values };
}

describe("same-as-yesterday (feature 7)", () => {
  it("flags a day copied word for word", () => {
    const s = sheet({
      "Client calls": ["Called 12 clients about margin shortfall", "Called 12 clients about margin shortfall"],
      "KYC follow-up": ["Followed up pending KYC with bank branch", "Followed up pending KYC with bank branch"],
      "Reports sent": ["Sent daily ledger report to accounts team", "Sent daily ledger report to accounts team."],
      "Remarks": ["Nil", "Nil"],
      "Trades": [14, 14],
    });
    const r = sameAsYesterday([s], "2026-12-05", "2026-12-04");
    expect(r.layout).toBe("DAY_COLUMNS");
    expect(r).toMatchObject({ compared: 3, identical: 3, pct: 100, flagged: true });
    expect(r.examples.map((e) => e.task)).toEqual(["Client calls", "KYC follow-up", "Reports sent"]);
  });
  it("routine answers, numbers and real new work are not copies", () => {
    const s = sheet({
      "Client calls": ["Called 12 clients about margin shortfall", "Called 9 clients about the new IPO"],
      "KYC follow-up": ["Followed up pending KYC with bank branch", "Followed up pending KYC with bank branch"],
      "Reports sent": ["Sent daily ledger report to accounts team", "Sent weekly MIS summary to the COO"],
      "Remarks": ["Done", "Done"],
    });
    expect(sameAsYesterday([s], "2026-12-05", "2026-12-04")).toMatchObject({ compared: 3, identical: 1, pct: 33, flagged: false });
  });
});

describe("2027 holidays draft (feature 9)", () => {
  it("reads both date styles and reports bad lines", () => {
    const r = parseHolidayLines("2027-01-26 Republic Day\n26/03/2027, Good Friday\n\nnot a date\n2027-02-30 Bad");
    expect(r.entries).toEqual([
      { date: "2027-01-26", name: "Republic Day" },
      { date: "2027-03-26", name: "Good Friday" },
    ]);
    expect(r.bad).toEqual(["not a date", "2027-02-30 Bad"]);
  });
  it("tentative list: what each day means for staff", () => {
    const d = describeHolidays(TENTATIVE_NSE_2027);
    expect(d.rows).toHaveLength(19);
    expect(d.rows.find((r) => r.date === "2027-01-26")).toMatchObject({ weekday: "Tuesday", effect: "WORKING_DAY_OFF" });
    expect(d.rows.find((r) => r.date === "2027-08-15")?.effect).toBe("SUNDAY");
    expect(d.rows.find((r) => r.date === "2027-10-09")?.effect).toBe("SECOND_SATURDAY"); // 9 Oct 2027 = 2nd Saturday
    expect(d.rows.find((r) => r.date === "2027-03-06")?.effect).toBe("SATURDAY"); // 1st Saturday — normally a working day
    expect(d.workingDaysLost).toBe(16); // 10 weekdays + 6 working Saturdays (6 Mar, 1 May, 4 Sep, 2 Oct, 30 Oct, 25 Dec)
  });
});

describe("payroll (feature 6)", () => {
  it("counts each code", () => {
    expect(payrollRow("Joseph", ["NC", "CM", "OL", "NC", "EL", "A", null, "CM"], { circles: 2, deductionDays: 0 })).toEqual({
      name: "Joseph",
      redCircles: 2,
      deductionDays: 0,
      plannedLeave: 1,
      emergencyLeave: 1,
      absent: 1,
      complete: 2,
    });
  });
});

describe("lab emails are always marked as tests", () => {
  it("adds [TEST] and the banner", () => {
    const m = asTestEmail({ subject: "Daily digest", html: "<p>x</p>", text: "x" }, "CEO daily digest");
    expect(m.subject).toBe("[TEST] Daily digest");
    expect(m.html).toContain("Only the test address received this");
    expect(m.text.startsWith("[TEST")).toBe(true);
  });
});

describe("Microsoft account guard (Dec 2026 email outage)", () => {
  it("refuses an account that can't open any linked MIS file, keeps one that can", async () => {
    vi.resetModules();
    const findMany = vi.fn().mockResolvedValue([
      { driveId: "d", itemId: "1" },
      { driveId: "d", itemId: "2" },
    ]);
    vi.doMock("../src/lib/db", () => ({ prisma: { misSource: { findMany }, misConnection: { findUnique: vi.fn().mockResolvedValue({ accountEmail: "contactus@farsightshares.com" }) } } }));
    const ms = await import("../src/services/misMicrosoft");
    const spy = vi.spyOn(ms, "getItemInfo");
    const { assertAccountCanOpenFiles } = await import("../src/services/misService");
    spy.mockRejectedValue(new ms.MisGraphError(403, "No permission"));
    await expect(assertAccountCanOpenFiles("c", "tok", "admin@farsightshares.com")).rejects.toThrow(/admin@farsightshares\.com.*can't open the MIS files.*still connected as contactus@/);
    spy.mockReset();
    spy.mockRejectedValueOnce(new ms.MisGraphError(403, "No permission")).mockResolvedValueOnce({ version: "x" } as never);
    await expect(assertAccountCanOpenFiles("c", "tok", "contactus@farsightshares.com")).resolves.toBeUndefined();
  });
});
