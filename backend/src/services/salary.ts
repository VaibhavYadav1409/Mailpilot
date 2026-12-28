/**
 * Salary page (Dec 2026): each person's salary for a month after the days cut.
 *
 *   leave + absent days (Attendance)  −  paid leave   = attendance days cut
 *   every 5 red circles (MIS)                         = 1 MIS day cut
 *   + other days (e.g. held from last month)
 *   = days to cut — HR can type a different number for anyone
 *   salary to pay = salary − salary / 30 × days − NPS − advance
 *
 * Paid leave starts as the planned leave of the month and can be edited.
 * Salaries live only in the database: typed on the page or read from the
 * salary Excel. Never put real names or salaries in this repository.
 */
import { prisma } from "../lib/db";
import { buildWorkbook, mergeBooks, type XlsxBook } from "../lib/xlsx";
import { readXlsx, XlsxError } from "../lib/xlsxRead";
import { attendanceBook } from "./attendance";
import { circleBook } from "./misCircle";
import { editDistance, matchPersonByName } from "./misEmail";
import { staffSummaryData, summaryBook } from "./staffSummary";

export class SalaryError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One day's salary = monthly salary ÷ 30, in every month (as on the company's salary sheet). */
export const DAYS_IN_SALARY_MONTH = 30;

// ---------------------------------------------------------------------------
// The sum (pure)
// ---------------------------------------------------------------------------

export interface SalaryInput {
  salary: number | null;
  planned: number;
  unplanned: number;
  absent: number;
  misDays: number;
  paidLeave: number | null;
  otherDays: number | null;
  daysCut: number | null;
  nps: number | null;
  advance: number | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function computeSalary(i: SalaryInput) {
  const leaveDays = i.planned + i.unplanned + i.absent;
  const paidLeave = i.paidLeave ?? i.planned;
  const attendanceDays = r2(Math.max(0, leaveDays - paidLeave));
  const autoDays = r2(attendanceDays + i.misDays + (i.otherDays ?? 0));
  const daysCut = i.daysCut ?? autoDays;
  const cutAmount = i.salary === null ? null : Math.min(i.salary, Math.round((i.salary / DAYS_IN_SALARY_MONTH) * daysCut));
  const net = i.salary === null || cutAmount === null ? null : Math.round(i.salary - cutAmount - (i.nps ?? 0) - (i.advance ?? 0));
  return { leaveDays, paidLeave, attendanceDays, autoDays, daysCut, cutAmount, net };
}

// ---------------------------------------------------------------------------
// The month
// ---------------------------------------------------------------------------

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function getSalaryMonth(companyId: string, month?: string, now = new Date()) {
  return (await salaryData(companyId, month, now)).salary;
}

async function salaryData(companyId: string, monthParam?: string, now = new Date()) {
  if (monthParam !== undefined && !MONTH.test(monthParam)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const data = await staffSummaryData(companyId, monthParam, now);
  const { att, mis, summary } = data;
  const month = summary.month;
  const [people, entries] = await Promise.all([
    prisma.salaryPerson.findMany({ where: { companyId } }),
    // Salary and NPS carry forward, so earlier months are needed too.
    prisma.salaryEntry.findMany({ where: { companyId, month: { lte: month } }, orderBy: { month: "asc" } }),
  ]);
  const mine = new Map<string, (typeof entries)[number]>();
  const salaryOf = new Map<string, number>();
  const npsOf = new Map<string, number>();
  for (const e of entries) {
    if (e.salary !== null) salaryOf.set(e.personId, e.salary);
    if (e.nps !== null) npsOf.set(e.personId, e.nps);
    if (e.month === month) mine.set(e.personId, e);
  }
  const personOf = new Map(people.filter((p) => p.employeeId).map((p) => [p.employeeId!, p]));
  const attBy = new Map(att.rows.map((r) => [r.employeeId, r]));
  const misBy = new Map(mis.rows.map((r) => [r.employeeId, r]));

  const build = (personId: string | null, employeeId: string | null, name: string, s: (typeof summary.rows)[number] | null) => {
    const e = personId ? mine.get(personId) : undefined;
    const input: SalaryInput = {
      salary: (personId ? salaryOf.get(personId) : undefined) ?? null,
      planned: s?.attendance?.plannedLeave ?? 0,
      unplanned: s?.attendance?.unplannedLeave ?? 0,
      absent: s?.attendance?.absent ?? 0,
      misDays: s?.salary.misDays ?? 0,
      paidLeave: e?.paidLeave ?? null,
      otherDays: e?.otherDays ?? null,
      daysCut: e?.daysCut ?? null,
      nps: (personId ? npsOf.get(personId) : undefined) ?? null,
      advance: e?.advance ?? null,
    };
    const a = employeeId ? attBy.get(employeeId) : undefined;
    const m = employeeId ? misBy.get(employeeId) : undefined;
    return {
      personId,
      employeeId,
      name,
      ...input,
      present: s?.attendance?.present ?? null,
      late: s?.attendance?.late ?? 0,
      halfDay: s?.attendance?.halfDay ?? 0,
      noReport: s?.attendance?.noReport ?? 0,
      toCheck: a?.summary.toCheck ?? 0,
      hasMis: !!s?.mis,
      misComplete: s?.mis?.complete ?? 0,
      redCircles: s?.mis?.redCircles ?? 0,
      note: e?.note ?? null,
      edited: { paidLeave: input.paidLeave !== null, daysCut: input.daysCut !== null },
      result: computeSalary(input),
      /** Day by day: attendance code + note, MIS code. */
      cells: a
        ? att.days.map((d) => ({
            date: d.date,
            att: a.cells[d.date]?.code ?? null,
            note: a.cells[d.date]?.note ?? null,
            mis: d.date <= mis.today ? (m?.cells[d.date]?.code ?? null) : null,
          }))
        : null,
    };
  };

  const hidden: { personId: string; name: string }[] = [];
  const rows: ReturnType<typeof build>[] = [];
  const seen = new Set<string>();
  for (const s of summary.rows) {
    seen.add(s.employeeId);
    const p = personOf.get(s.employeeId);
    if (p?.hidden) hidden.push({ personId: p.id, name: s.name });
    else rows.push(build(p?.id ?? null, s.employeeId, s.name, s));
  }
  // People on the salary list who are not on the Staff Summary (not in MailPilot, or suspended).
  for (const p of people) {
    if (p.employeeId && seen.has(p.employeeId)) continue;
    if (p.hidden) hidden.push({ personId: p.id, name: p.name });
    else rows.push(build(p.id, p.employeeId, p.name, null));
  }
  rows.sort((x, y) => x.name.localeCompare(y.name));
  hidden.sort((x, y) => x.name.localeCompare(y.name));

  const sum = (f: (r: (typeof rows)[number]) => number | null) => rows.reduce((n, r) => n + (f(r) ?? 0), 0);
  const salary = {
    month,
    title: summary.title,
    today: summary.today,
    isRunning: summary.today.slice(0, 7) === month,
    dayDivisor: DAYS_IN_SALARY_MONTH,
    rows,
    hidden,
    missingReports: summary.missingReports,
    misStatus: summary.misStatus,
    totals: {
      people: rows.length,
      withoutSalary: rows.filter((r) => r.salary === null).length,
      salary: sum((r) => r.salary),
      daysCut: r2(sum((r) => r.result.daysCut)),
      paidLeave: r2(sum((r) => r.result.paidLeave)),
      cutAmount: sum((r) => r.result.cutAmount),
      nps: sum((r) => (r.salary === null ? 0 : r.nps)),
      advance: sum((r) => (r.salary === null ? 0 : r.advance)),
      net: sum((r) => r.result.net),
    },
  };
  return { ...data, salary };
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

export interface PersonKey {
  personId?: string | null;
  employeeId?: string | null;
}
export interface EntryPatch {
  salary?: number | null;
  nps?: number | null;
  paidLeave?: number | null;
  otherDays?: number | null;
  daysCut?: number | null;
  advance?: number | null;
  note?: string | null;
}

/** The salary-list record for a person (made the first time an employee is edited). */
async function findOrAddPerson(companyId: string, key: PersonKey) {
  if (key.personId) {
    const p = await prisma.salaryPerson.findFirst({ where: { id: key.personId, companyId } });
    if (!p) throw new SalaryError(404, "Person not found.");
    return p;
  }
  if (!key.employeeId) throw new SalaryError(400, "Choose the person.");
  const e = await prisma.employee.findFirst({ where: { id: key.employeeId, companyId }, select: { id: true, firstName: true, lastName: true } });
  if (!e) throw new SalaryError(404, "Person not found.");
  const name = `${e.firstName} ${e.lastName}`.trim();
  return prisma.salaryPerson.upsert({
    where: { companyId_employeeId: { companyId, employeeId: e.id } },
    update: {},
    create: { companyId, employeeId: e.id, name },
  });
}

async function writeEntry(companyId: string, actorId: string, personId: string, month: string, patch: EntryPatch) {
  await prisma.salaryEntry.upsert({
    where: { companyId_personId_month: { companyId, personId, month } },
    update: { ...patch, updatedById: actorId },
    create: { companyId, personId, month, ...patch, updatedById: actorId },
  });
}

export async function saveSalaryEntry(companyId: string, actorId: string, month: string, key: PersonKey, patch: EntryPatch) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const person = await findOrAddPerson(companyId, key);
  const clean: EntryPatch = { ...patch };
  if (typeof clean.note === "string") clean.note = clean.note.trim().slice(0, 500) || null;
  await writeEntry(companyId, actorId, person.id, month, clean);
  // Who changed whose pay, and what (the amounts stay in the salary tables).
  await prisma.auditLog.create({
    data: { companyId, employeeId: actorId, action: "SALARY_EDITED", metadata: { personId: person.id, name: person.name, month, fields: Object.keys(patch) } },
  });
}

export async function setSalaryHidden(companyId: string, key: PersonKey, hidden: boolean) {
  const p = await findOrAddPerson(companyId, key);
  await prisma.salaryPerson.update({ where: { id: p.id }, data: { hidden } });
}

export async function addSalaryPerson(companyId: string, rawName: string) {
  const name = rawName.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) throw new SalaryError(400, "Type the person's name.");
  const same = await prisma.salaryPerson.findFirst({ where: { companyId, name: { equals: name, mode: "insensitive" } } });
  if (same) throw new SalaryError(409, same.hidden ? `${same.name} is under "Not on the salary list" — put them back from there.` : `${same.name} is already on the list.`);
  await prisma.salaryPerson.create({ data: { companyId, name } });
}

// ---------------------------------------------------------------------------
// Salary Excel → salaries
// ---------------------------------------------------------------------------

export interface SalaryFileRow {
  line: number;
  name: string;
  salary: number;
  nps: number | null;
  /** Days held on that sheet, to be cut in the next month. */
  hold: number | null;
  /** Advance deducted on that sheet (shown only — not deducted again). */
  advance: number | null;
  remarks: string | null;
}
export interface SalaryFile {
  /** Month in the sheet's title, if written there. */
  month: string | null;
  rows: SalaryFileRow[];
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const norm = (s: string | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const num = (s: string | undefined): number | null => {
  const t = (s ?? "").replace(/[₹,\s]/g, "");
  return /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(t) ? Number(t) : null;
};

export function parseSalaryFile(buf: Buffer): SalaryFile {
  let sheets;
  try {
    sheets = readXlsx(buf);
  } catch (e) {
    throw new SalaryError(400, e instanceof XlsxError ? e.message : "Could not read the Excel file.");
  }
  for (const sh of sheets) {
    for (let r = 0; r < Math.min(sh.rows.length, 30); r++) {
      const head = (sh.rows[r] ?? []).map(norm);
      const nameCol = head.findIndex((h) => /^(staff|employee|emp)?\.? ?name$/.test(h));
      const find = (re: RegExp) => head.findIndex((h) => re.test(h));
      let salaryCol = find(/salary amount/);
      if (salaryCol < 0) salaryCol = find(/^(monthly |gross |actual )?salary$/);
      if (nameCol < 0 || salaryCol < 0) continue;
      const npsCol = find(/\bnps\b/);
      const holdCol = find(/^hold$/);
      const advCol = find(/^(avd|adv|advance)\b.*deduct/);
      const remarkCols = head.flatMap((h, i) => (/remarks?/.test(h) ? [i] : []));
      const rows: SalaryFileRow[] = [];
      for (let i = r + 1; i < sh.rows.length; i++) {
        const row = sh.rows[i] ?? [];
        const name = (row[nameCol] ?? "").replace(/\s+/g, " ").trim();
        const salary = num(row[salaryCol]);
        if (!name || salary === null || salary <= 0) continue;
        const pos = (c: number) => {
          const v = c < 0 ? null : num(row[c]);
          return v !== null && v > 0 ? v : null;
        };
        rows.push({
          line: i + 1,
          name,
          salary,
          nps: pos(npsCol),
          hold: pos(holdCol),
          advance: pos(advCol),
          remarks: remarkCols.map((c) => (row[c] ?? "").trim()).filter(Boolean).join(" · ") || null,
        });
      }
      if (!rows.length) continue;
      const title = sh.rows.slice(0, r + 1).flat().join(" ").toLowerCase();
      const m = new RegExp(`\\b(${MONTHS.join("|")})\\b[^0-9a-z]{0,6}(20\\d{2})\\b`).exec(title);
      return { month: m ? `${m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, "0")}` : null, rows };
    }
  }
  throw new SalaryError(400, 'No salary table found. The sheet needs a "Staff Name" column and a "Monthly Salary Amount" column.');
}

/** Who each row is in MailPilot. `check` = a guess from a similar name. Nobody is used twice. */
export function linkSalaryRows(rows: { name: string }[], staff: { employeeId: string; name: string; email: string }[]) {
  const used = new Set<string>();
  const out: { employeeId: string | null; check: boolean }[] = rows.map((r) => {
    // "Name (night shift)" is a second pay line, not the same one.
    const hit = matchPersonByName(staff, r.name.replace(/\s*\(.*$/, "").trim());
    if (!hit || used.has(hit.employeeId)) return { employeeId: null, check: false };
    used.add(hit.employeeId);
    return { employeeId: hit.employeeId, check: false };
  });
  const words = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 5);
  rows.forEach((r, i) => {
    if (out[i].employeeId || /\(/.test(r.name)) return;
    const near = staff.filter((p) => !used.has(p.employeeId) && words(p.name).some((a) => words(r.name).some((b) => editDistance(a, b) <= 2)));
    if (near.length !== 1) return;
    used.add(near[0].employeeId);
    out[i] = { employeeId: near[0].employeeId, check: true };
  });
  return out;
}

async function salaryStaff(companyId: string) {
  const e = await prisma.employee.findMany({
    where: {
      companyId,
      status: { not: "SUSPENDED" },
      OR: [{ NOT: { email: { contains: "@" } } }, { misSources: { some: {} } }, { misWeeklySince: { not: null } }],
    },
    select: { id: true, firstName: true, lastName: true, email: true },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
  });
  return e.map((x) => ({ employeeId: x.id, name: `${x.firstName} ${x.lastName}`.trim(), email: x.email }));
}

export async function previewSalaryFile(companyId: string, month: string, buf: Buffer) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const file = parseSalaryFile(buf);
  const staff = await salaryStaff(companyId);
  const links = linkSalaryRows(file.rows, staff);
  return {
    fileMonth: file.month,
    /** Held days belong to the month after the sheet. */
    useHold: file.month !== null && file.month < month,
    staff: staff.map((s) => ({ employeeId: s.employeeId, name: s.name })),
    rows: file.rows.map((r, i) => ({ ...r, ...links[i], include: !/abscond|\bleft\b|resigned/i.test(r.remarks ?? "") })),
  };
}

export interface SalaryImportRow {
  name: string;
  employeeId: string | null;
  salary: number;
  nps: number | null;
  otherDays: number | null;
}

export async function applySalaryImport(companyId: string, actorId: string, month: string, rows: SalaryImportRow[]) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const linked = rows.map((r) => r.employeeId).filter((x): x is string => !!x);
  if (new Set(linked).size !== linked.length) throw new SalaryError(400, "Two rows are linked to the same person. Choose a different person for one of them.");
  for (const r of rows) {
    let personId: string;
    if (r.employeeId) personId = (await findOrAddPerson(companyId, { employeeId: r.employeeId })).id;
    else {
      const name = r.name.replace(/\s+/g, " ").trim();
      const had = await prisma.salaryPerson.findFirst({ where: { companyId, employeeId: null, name: { equals: name, mode: "insensitive" } } });
      personId = (had ?? (await prisma.salaryPerson.create({ data: { companyId, name } }))).id;
    }
    await prisma.salaryPerson.update({ where: { id: personId }, data: { hidden: false } });
    await writeEntry(companyId, actorId, personId, month, {
      salary: r.salary,
      nps: r.nps ?? 0,
      // Never wipe days HR already typed when the sheet holds none.
      ...(r.otherDays !== null ? { otherDays: r.otherDays } : {}),
    });
  }
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_IMPORTED", metadata: { month, people: rows.length } } });
  return { saved: rows.length };
}

// ---------------------------------------------------------------------------
// Excel: Salary + Staff Summary + Attendance + MIS tabs
// ---------------------------------------------------------------------------

export async function salaryXlsx(companyId: string, month?: string): Promise<{ name: string; file: Buffer }> {
  const { att, mis, summary, salary } = await salaryData(companyId, month);
  const misTabs = circleBook(mis);
  misTabs.sheets = misTabs.sheets.map((sh) => ({ ...sh, name: sh.name.startsWith("MIS") ? sh.name : `MIS ${sh.name}` }));
  return {
    name: `SALARY ${salary.month}.xlsx`,
    file: buildWorkbook(mergeBooks([salaryBook(salary), summaryBook(summary), attendanceBook(att), misTabs])),
  };
}

export function salaryBook(s: Awaited<ReturnType<typeof getSalaryMonth>>): XlsxBook {
  const head = ["Name", "Monthly salary", "Present", "Planned leave", "Unplanned leave", "Absent", "Paid leave", "Red circles", "Days cut: attendance", "Days cut: MIS", "Days cut: other", "TOTAL DAYS CUT", "Salary cut", "NPS", "Advance", "SALARY TO PAY", "Note"];
  const t = s.totals;
  const v = (x: number | null) => x ?? "";
  return {
    styles: [
      { bold: true, fill: "1F3A5F", color: "FFFFFF", border: true, align: "center", wrap: true },
      { border: true },
      { border: true, align: "center" },
      { border: true, align: "center", bold: true, color: "B91C1C" },
      { bold: true, size: 13 },
      { border: true, align: "right" },
      { border: true, align: "right", bold: true, fill: "DCFCE7", color: "166534" },
      { border: true, bold: true, fill: "F3F4F6", align: "right" },
      { border: true, wrap: true },
    ],
    sheets: [
      {
        name: "Salary",
        rows: [
          [{ v: `SALARY — ${s.title.toUpperCase()}${s.isRunning ? ` (up to ${s.today}, month not finished)` : ""}`, s: 4 }],
          [],
          head.map((h) => ({ v: h, s: 0 })),
          ...s.rows.map((r) => [
            { v: r.name, s: 1 },
            { v: r.salary ?? "Not set", s: 5 },
            { v: v(r.present), s: 2 },
            { v: r.planned, s: 2 },
            { v: r.unplanned, s: 2 },
            { v: r.absent, s: 2 },
            { v: r.result.paidLeave, s: 2 },
            { v: r.redCircles, s: 2 },
            { v: r.result.attendanceDays, s: 2 },
            { v: r.misDays, s: 2 },
            { v: r.otherDays ?? 0, s: 2 },
            { v: r.result.daysCut, s: r.result.daysCut ? 3 : 2 },
            { v: v(r.result.cutAmount), s: 5 },
            { v: r.nps ?? 0, s: 5 },
            { v: r.advance ?? 0, s: 5 },
            { v: v(r.result.net), s: 6 },
            { v: [r.edited.daysCut ? `Days cut typed by HR (automatic: ${r.result.autoDays})` : null, r.note].filter(Boolean).join(" · "), s: 8 },
          ]),
          [{ v: "TOTAL", s: 7 }, { v: t.salary, s: 7 }, ...Array.from({ length: 4 }, () => ({ v: "", s: 7 })), { v: t.paidLeave, s: 7 }, ...Array.from({ length: 4 }, () => ({ v: "", s: 7 })), { v: t.daysCut, s: 7 }, { v: t.cutAmount, s: 7 }, { v: t.nps, s: 7 }, { v: t.advance, s: 7 }, { v: t.net, s: 7 }, { v: "", s: 7 }],
          [],
          [`Days cut = (planned + unplanned + absent − paid leave) + 1 day for every 5 red circles + other days. One day = monthly salary ÷ ${s.dayDivisor}.`],
        ],
        colWidths: [28, 13, 9, 9, 11, 8, 8, 8, 12, 10, 10, 11, 12, 10, 11, 14, 44],
        freeze: { row: 3, col: 1 },
        tabColor: "166534",
      },
    ],
  };
}
