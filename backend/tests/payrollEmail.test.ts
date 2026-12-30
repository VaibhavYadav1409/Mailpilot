import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ row: null as any }));
vi.mock("../src/lib/db", () => ({
  prisma: {
    payrollEmail: {
      findMany: vi.fn(async () => [{ ...db.row }]),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.lastMonth !== db.row.lastMonth) return { count: 0 };
        Object.assign(db.row, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }: any) => Object.assign(db.row, data)),
    },
    misHoliday: { findMany: async () => [] },
    misEmailLog: { create: vi.fn(async () => ({})) },
  },
}));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));
const deliver = vi.hoisted(() => vi.fn());
vi.mock("../src/services/misEmail", async (real) => ({ ...(await real<object>()), deliver, senderStatus: async () => ({ canSend: true }) }));
const salary = {
  title: "December 2026",
  period: { from: "2026-12-01", to: "2026-12-31" },
  misStatus: { final: false },
  missingReports: ["2026-12-31"],
  rows: [{ name: "Asha <Test>", salary: null, contract: false, toCheck: 1 }],
  totals: { people: 1, salary: 100000, daysCut: 2, cutAmount: 6452, nps: 500, advance: 0, net: 93048 },
};
vi.mock("../src/services/salary", async (real) => ({ ...(await real<object>()), salaryXlsx: async (_c: string, m: string) => ({ name: `PAYROLL ${m}.xlsx`, file: Buffer.from("x"), salary }) }));

const { buildPayrollEmail, dueMonth, lastWorkingDay, runDuePayrollEmails } = await import("../src/services/payrollEmail");
const { DEFAULT_CALENDAR: cal, buildCalendar } = await import("../src/services/workCalendar");
const on = { enabledAt: new Date("2026-12-01T00:00:00Z"), sendTime: "19:00", lastMonth: null as string | null, lastTryAt: null as Date | null };
const at = (s: string) => new Date(`${s}:00+05:30`);

describe("month-end salary email", () => {
  it("the last working day skips Sundays and holidays", () => {
    expect(lastWorkingDay("2026-12", cal)).toBe("2026-12-31"); // Thursday
    expect(lastWorkingDay("2027-01", cal)).toBe("2027-01-30"); // 31st is a Sunday
    expect(lastWorkingDay("2027-02", cal)).toBe("2027-02-27"); // 28th is a Sunday
    expect(lastWorkingDay("2026-12", buildCalendar([{ date: "2026-12-31", name: "Off", isOff: true }]))).toBe("2026-12-30");
  });
  it("goes out at the set time, once, and late only if the server was asleep", () => {
    expect(dueMonth(on, cal, at("2026-12-31T18:59"))).toBeNull();
    expect(dueMonth(on, cal, at("2026-12-31T19:00"))).toBe("2026-12");
    expect(dueMonth(on, cal, at("2027-01-02T09:00"))).toBe("2026-12");
    expect(dueMonth(on, cal, at("2027-01-05T09:00"))).toBeNull();
    expect(dueMonth({ ...on, lastMonth: "2026-12" }, cal, at("2026-12-31T19:05"))).toBeNull();
    expect(dueMonth({ ...on, enabledAt: null }, cal, at("2026-12-31T19:05"))).toBeNull();
    expect(dueMonth({ ...on, enabledAt: at("2026-12-31T20:00") }, cal, at("2026-12-31T20:05"))).toBeNull();
  });
  describe("running", () => {
    beforeEach(() => {
      deliver.mockReset();
      db.row = { id: "1", companyId: "c", emails: "a@x.com, b@x.com", ...on };
    });
    it("attaches the Excel and never sends twice", async () => {
      await runDuePayrollEmails(at("2026-12-31T19:00"));
      await runDuePayrollEmails(at("2026-12-31T19:05"));
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver.mock.calls[0][1]).toMatchObject({ to: ["a@x.com", "b@x.com"], subject: "Salary sheet — December 2026", attachments: [{ name: "PAYROLL 2026-12.xlsx" }] });
      expect(db.row.lastMonth).toBe("2026-12");
    });
    it("a failed email is tried again after an hour", async () => {
      deliver.mockRejectedValueOnce(new Error("no access"));
      await runDuePayrollEmails(at("2026-12-31T19:00"));
      expect(db.row).toMatchObject({ lastMonth: null, lastError: "no access" });
      await runDuePayrollEmails(at("2026-12-31T19:30"));
      expect(deliver).toHaveBeenCalledTimes(1);
      await runDuePayrollEmails(at("2026-12-31T20:00"));
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(db.row).toMatchObject({ lastMonth: "2026-12", lastError: null });
    });
  });
  it("says what is still open, with names escaped", () => {
    const m = buildPayrollEmail(salary as never);
    expect(m.text).toContain("Actual salary to pay: ₹93,048");
    expect(m.text).toContain("No Intimation Report for: 31 December 2026");
    expect(m.html).toContain("Asha &lt;Test&gt;");
  });
});
