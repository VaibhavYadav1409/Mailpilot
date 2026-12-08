import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";

vi.mock("../src/lib/db", () => ({ prisma: {} }));
vi.mock("../src/sockets", () => ({ emitToCompany: vi.fn() }));

import { buildWorkbook, mergeBooks } from "../src/lib/xlsx";
import { attendanceBook } from "../src/services/attendance";

describe("one Excel file with several reports", () => {
  it("keeps each report's styles and makes tab names unique", () => {
    const a = { styles: [{ bold: true }], sheets: [{ name: "Summary", rows: [[{ v: "x", s: 0 }, "plain"]] }] };
    const b = { styles: [{ color: "FF0000" }, { fill: "00FF00" }], sheets: [{ name: "Summary", rows: [[{ v: "y", s: 1 }, { v: "z" }]] }] };
    const m = mergeBooks([a, b]);
    expect(m.styles).toHaveLength(3);
    expect(m.sheets.map((s) => s.name)).toEqual(["Summary", "Summary (2)"]);
    expect(m.sheets[1].rows[0][0]).toEqual({ v: "y", s: 2 });
    expect(m.sheets[1].rows[0][1]).toEqual({ v: "z" }); // unstyled stays unstyled
    expect(m.sheets[0].rows[0][1]).toBe("plain");
  });
  it("attendance grid + another tab build into a valid workbook", () => {
    const att = {
      month: "2026-12",
      title: "December 2026",
      days: [
        { date: "2026-12-01", day: 1, dow: "Tue" },
        { date: "2026-12-02", day: 2, dow: "Wed" },
      ],
      rows: [{ name: "Anjali", cells: { "2026-12-01": { code: "P" }, "2026-12-02": { code: "A" } }, summary: { present: 1, late: 0, halfDay: 0, wfh: 0, absent: 1, leave: 0, pct: 50, noReport: 0 } }],
    } as never;
    const other = { styles: [{ bold: true, fill: "1F3A5F", color: "FFFFFF" }], sheets: [{ name: "Staff Summary", rows: [[{ v: "Name", s: 0 }]] }] };
    const file = buildWorkbook(mergeBooks([other, attendanceBook(att)]));
    writeFileSync("/tmp/merged-test.xlsx", file);
    expect(file.length).toBeGreaterThan(1000);
  });
});
