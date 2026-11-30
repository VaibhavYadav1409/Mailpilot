import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));
import { findStuckTasks, findUpdate, isPendingText, reminderText } from "../src/services/misStuck";
import { MAILPILOT_MARK, checkMisWorkbook, type MisSheetInput } from "../src/services/misSheet";
import { DEFAULT_CALENDAR, isWorkingDay, nextWorkingDay } from "../src/services/workCalendar";

const serial = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000 + 25569;
const off = (d: string) => !isWorkingDay(d, DEFAULT_CALENDAR);

// Working days 23 Nov – 7 Dec 2026 (24 Nov is a holiday, 29 Nov and 6 Dec are Sundays).
const DAYS = ["2026-11-23", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-07"];

/** A day-columns MIS: dates across the top, tasks down the side. cells[task][date] = value. */
function columnsSheet(rows: Record<string, Record<string, unknown>>, days = DAYS): MisSheetInput {
  const header = ["Particulars", ...days.map(serial)];
  const values: unknown[][] = [["MIS — Operations"], header];
  for (const [label, byDate] of Object.entries(rows)) values.push([label, ...days.map((d) => byDate[d] ?? "")]);
  return { name: "Dec 26", values };
}

const fill = (v: unknown, from = DAYS[0], to = "2026-12-05") => Object.fromEntries(DAYS.filter((d) => d >= from && d <= to).map((d) => [d, v]));
const work = (prefix: string) => Object.fromEntries(DAYS.map((d, i) => [d, `${prefix} ${i + 1}`]));

const base = { endDate: "2026-12-05", targetDate: nextWorkingDay("2026-12-05"), threshold: 3, isSkipDay: off };

describe("isPendingText", () => {
  it.each(["to be done", "To Be Done.", "tobe done", "to be don", "TBD", "WIP", "pending", "Work in progress", "under process", "yet to be done", "Pending with bank", "baki hai"])(
    "%s is pending",
    (s) => expect(isPendingText(s)).toBe(true),
  );
  it.each(["Done", "Completed", "Sent to client", "no pending", "Pending: NIL", "5 pending", "Pending - 12 cases", "0 pending", "Wipro", "", 12, null, `${MAILPILOT_MARK} pending since 01-12-2026 (5 working days) — please update`])(
    "%s is not pending",
    (s) => expect(isPendingText(s)).toBe(false),
  );
  it("uses the admin's own list when given", async () => {
    const { pendingMatcher } = await import("../src/services/misStuck");
    expect(isPendingText("kal karenge", pendingMatcher(["kal karenge"]))).toBe(true);
    expect(isPendingText("to be done", pendingMatcher(["kal karenge"]))).toBe(false);
  });
});

describe("findStuckTasks — dates across the top", () => {
  it("the user's example: to be done 1–5 Dec → reminder in Monday 7 Dec's box", () => {
    expect(base.targetDate).toBe("2026-12-07");
    const sheet = columnsSheet({
      "Client margin file": { ...work("sent"), ...fill("to be done", "2026-12-01"), "2026-12-07": "" },
      "Bank reconciliation": work("ok"),
    });
    const out = findStuckTasks([sheet], base);
    expect(out).toHaveLength(1);
    const t = out[0];
    expect(t).toMatchObject({ layout: "DAY_COLUMNS", task: "Client margin file", since: "2026-12-01", days: 5, lastText: "to be done", sheet: "Dec 26" });
    // Row 3 (title, header, then the task); 7 Dec is the 12th date column → column M.
    expect(t.target).toEqual({ sheet: "Dec 26", cell: "M3" });
    expect(t.lastCell).toBe("L3");
    expect(reminderText(t)).toBe(`${MAILPILOT_MARK} pending since 01-12-2026 (5 working days) — please update`);
  });

  it("below the threshold is not stuck", () => {
    const sheet = columnsSheet({ "Client margin file": { ...work("sent"), ...fill("to be done", "2026-12-04") } });
    expect(findStuckTasks([sheet], base)).toHaveLength(0);
    expect(findStuckTasks([sheet], { ...base, threshold: 2 })).toHaveLength(1);
  });

  it("real work in between ends the streak", () => {
    const sheet = columnsSheet({ "Client margin file": { ...fill("to be done", "2026-11-25"), "2026-12-02": "Sent to client" } });
    const [t] = findStuckTasks([sheet], base);
    expect(t).toMatchObject({ since: "2026-12-03", days: 3 });
  });

  it("holidays, Sundays, leave and days not filled at all don't break it", () => {
    const rows = {
      "Client margin file": { ...fill("to be done", "2026-11-23"), "2026-12-02": "" },
      "Bank reconciliation": { ...work("ok"), "2026-12-02": "" }, // the whole of 2 Dec is empty (absent)
    };
    const [t] = findStuckTasks([columnsSheet(rows)], base);
    // 23 Nov … 5 Dec minus the 24 Nov holiday, both Sundays and the empty 2 Dec = 10 working days with "to be done".
    expect(t).toMatchObject({ since: "2026-11-23", days: 10 });
    // On approved leave on 3 Dec: skipped too.
    const onLeave = (d: string) => off(d) || d === "2026-12-03";
    expect(findStuckTasks([columnsSheet(rows)], { ...base, isSkipDay: onLeave })[0].days).toBe(9);
  });

  it("the task box left blank on a filled day ends the streak", () => {
    const rows = { "Client margin file": { ...fill("to be done"), "2026-12-01": "" }, "Bank reconciliation": work("ok") };
    expect(findStuckTasks([columnsSheet(rows)], base)[0]).toMatchObject({ since: "2026-12-02", days: 4 });
  });

  it("not pending on the last day = not stuck (already updated)", () => {
    const sheet = columnsSheet({ "Client margin file": { ...fill("to be done"), "2026-12-05": "Done" } });
    expect(findStuckTasks([sheet], base)).toHaveLength(0);
  });

  it("no box when the next day's column isn't there yet, or already filled", () => {
    const noCol = columnsSheet({ "Client margin file": fill("to be done") }, DAYS.slice(0, -1));
    const [a] = findStuckTasks([noCol], base);
    expect(a.target).toBeNull();
    expect(a.noBoxReason).toMatch(/date column isn't in the sheet/);
    const typed = columnsSheet({ "Client margin file": { ...fill("to be done"), "2026-12-07": "will finish today" } });
    expect(findStuckTasks([typed], base)[0].noBoxReason).toMatch(/already has the employee's text/);
  });

  it("an old MailPilot reminder in the box is replaced, not treated as the employee's text", () => {
    const sheet = columnsSheet({ "Client margin file": { ...fill("to be done"), "2026-12-07": `${MAILPILOT_MARK} pending since 01-12-2026 (4 working days) — please update` } });
    expect(findStuckTasks([sheet], base)[0].target).toEqual({ sheet: "Dec 26", cell: "M3" });
  });

  it("counts like '5 pending' are not stuck tasks; manager rows are ignored", () => {
    const sheet = columnsSheet({ "KYC files": fill("5 pending"), "Approved by": fill("pending") });
    expect(findStuckTasks([sheet], base)).toHaveLength(0);
  });
});

describe("MailPilot's reminder never fills a box", () => {
  it("the 80% check treats it as blank", () => {
    const rows: Record<string, Record<string, unknown>> = {};
    for (let i = 1; i <= 5; i++) rows[`Task ${i}`] = work("ok");
    const note = `${MAILPILOT_MARK} pending since 01-12-2026 (5 working days) — please update`;
    rows["Task 5"]["2026-12-07"] = note;
    rows["Task 4"]["2026-12-07"] = note;
    const r = checkMisWorkbook([columnsSheet(rows)], { date: "2026-12-07", isOffDay: off, detectCopies: false });
    expect(r.status).toBe("INCOMPLETE"); // 3 of 5 = 60%
    expect(r.blanks.map((b) => b.field).sort()).toEqual(["Task 4", "Task 5"]);
  });
});

describe("findStuckTasks — one block of rows per day", () => {
  function blocks(perDay: Record<string, string>): MisSheetInput {
    const values: unknown[][] = [];
    for (const d of DAYS) {
      values.push(["DATE:", serial(d)]);
      values.push(["MARGIN FILE SENT", perDay[d] ?? `sent ${d}`]);
      values.push(["MTM", Math.round(Math.random() * 1000) + 1]);
      values.push(["CLIENT CODE", "C5"]);
      values.push([]);
    }
    return { name: "19 AUG TO 29 OCT", values };
  }
  it("same row in the next day's block", () => {
    const perDay = Object.fromEntries(["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"].map((d) => [d, "TO BE DONE"]));
    perDay["2026-12-07"] = "";
    const [t] = findStuckTasks([blocks(perDay)], base);
    expect(t).toMatchObject({ layout: "DAY_BLOCKS", task: "MARGIN FILE SENT", since: "2026-12-02", days: 4 });
    // 7 Dec is the 12th block (5 rows each) → its "MARGIN FILE SENT" row is row 57, value in column B.
    expect(t.target).toEqual({ sheet: "19 AUG TO 29 OCT", cell: "B57" });
  });
});

describe("findStuckTasks — a table with a Date column", () => {
  it("same task on consecutive dates → flags sheet (no box)", () => {
    const values: unknown[][] = [["Date", "Work", "Status"]];
    for (const d of DAYS) {
      values.push([serial(d), "GST return filing", d >= "2026-12-01" ? "Pending" : "Filed"]);
      values.push([serial(d), `Client call ${d}`, "Done"]);
    }
    const [t] = findStuckTasks([{ name: "Log", values }], base);
    expect(t).toMatchObject({ layout: "DAY_ROWS", task: "GST return filing", since: "2026-12-01", days: 5, target: null });
  });
});

describe("findUpdate", () => {
  it("finds the first real entry after the last pending day", () => {
    const sheet = columnsSheet({ "Client margin file": { ...fill("to be done"), "2026-12-07": "Sent at 4 PM" } });
    const [t] = findStuckTasks([columnsSheet({ "Client margin file": fill("to be done") })], base);
    expect(findUpdate([sheet], t, "2026-12-05", "2026-12-07", {})).toEqual({ date: "2026-12-07", text: "Sent at 4 PM" });
    const stillPending = columnsSheet({ "Client margin file": { ...fill("to be done"), "2026-12-07": "to be done" } });
    expect(findUpdate([stillPending], t, "2026-12-05", "2026-12-07", {})).toBeNull();
  });
});

describe("the job's timing and email (no database)", async () => {
  const { finalDayFor, buildStuckEmail, writesFor } = await import("../src/services/misStuckJob");

  it("Monday 12:01 PM: Saturday 5 Dec is final, reminder for Monday 7 Dec, due today", () => {
    expect(finalDayFor(new Date("2026-12-07T06:31:00Z"), DEFAULT_CALENDAR)).toEqual({ endDate: "2026-12-05", targetDate: "2026-12-07", dueToday: true });
  });
  it("Monday 10:30 AM: Saturday isn't final yet — Friday is the last final day", () => {
    expect(finalDayFor(new Date("2026-12-07T05:00:00Z"), DEFAULT_CALENDAR)).toEqual({ endDate: "2026-12-04", targetDate: "2026-12-05", dueToday: false });
  });
  it("every-Saturday-off staff: Friday's reminder goes on Monday", () => {
    expect(finalDayFor(new Date("2026-12-07T06:31:00Z"), { ...DEFAULT_CALENDAR, saturdaysOff: true })).toEqual({ endDate: "2026-12-04", targetDate: "2026-12-07", dueToday: true });
  });
  it("writing is per person unless switched on for everyone", () => {
    expect(writesFor({ mode: "WRITE", writeAll: false, writeFor: ["a"] }, "a")).toBe(true);
    expect(writesFor({ mode: "WRITE", writeAll: false, writeFor: ["a"] }, "b")).toBe(false);
    expect(writesFor({ mode: "WRITE", writeAll: true, writeFor: [] }, "b")).toBe(true);
    expect(writesFor({ mode: "PREVIEW", writeAll: true, writeFor: [] }, "b")).toBe(false);
  });
  it("the employee's email names the task, the days and the box", () => {
    const m = buildStuckEmail(
      { first: "Mamta", fileName: "MIS NEW ACCOUNT.xlsx", webUrl: "https://x.sharepoint.com/f" },
      { task: "Client margin file", sinceDate: "2026-12-01", days: 5, lastText: "to be done", status: "WRITTEN", targetDate: "2026-12-07", targetSheet: "Dec 26", targetCell: "M3" },
    );
    expect(m.subject).toBe('MIS: "Client margin file" pending for 5 working days — please update');
    expect(m.text).toContain("since 01-12-2026 — 5 working days");
    expect(m.text).toContain('07-12-2026 box for this task (sheet "Dec 26", cell M3)');
    expect(m.html).toContain("Open your MIS");
  });
});
