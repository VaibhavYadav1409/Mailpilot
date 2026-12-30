/**
 * Payroll page (Dec 2026): attendance, MIS, late circles, advances and the
 * salary to pay, one line per person for a month. The sums are in
 * payrollRules.ts; attendance is from attendance.ts, MIS from misCircle.ts.
 * Salaries live only in the database: typed on the page or read from the
 * salary Excel. Never put real names or salaries in this repository.
 */
import { prisma } from "../lib/db";
import { buildWorkbook, mergeBooks, type XlsxBook } from "../lib/xlsx";
import { readXlsx, XlsxError } from "../lib/xlsxRead";
import { attendanceBook, getAttendanceMonth } from "./attendance";
import { circleBook } from "./misCircle";
import { editDistance, matchPersonByName } from "./misEmail";
import { OUTSIDE } from "./misLeave";
import { advanceFor, circlesFor, computeSalary, daysInMonth, leaveBalanceFor, leaveStart, nextMonth, PAYROLL_RULES, PAYROLL_START, payrollColumns, previousMonth, r2, type LeaveDays, type SalaryInput } from "./payrollRules";
import { staffSummaryData } from "./staffSummary";

export class SalaryError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Headings for people without a paying company, and for "Contractual and Other". */
const NO_COMPANY = "COMPANY NOT SET";
const CONTRACT_GROUP = "CONTRACTUAL AND OTHER";
const fullDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "long", year: "numeric", timeZone: "UTC" });

const monthYear = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
/** When the running advances were given: "05 December 2026". */
const givenDates = (r: { advanceLedger: { items: { active: boolean; givenOn: string | null }[] } }) => r.advanceLedger.items.filter((i) => i.active && i.givenOn).map((i) => fullDate(i.givenOn!)).join(", ");
const monthName = (month: string, style: "long" | "short" = "long") => new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: style, timeZone: "UTC" });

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
  const monthDays = daysInMonth(month);
  const [people, entries, advances, offMis, linkRows] = await Promise.all([
    prisma.salaryPerson.findMany({ where: { companyId } }),
    // Salary, NPS, circles and advances carry forward, so earlier months are needed too.
    prisma.salaryEntry.findMany({ where: { companyId, month: { lte: month } }, orderBy: { month: "asc" } }),
    prisma.salaryAdvance.findMany({ where: { companyId }, orderBy: { startMonth: "asc" } }),
    prisma.employee.findMany({ where: { companyId, misExempt: true }, select: { id: true } }),
    prisma.payrollLinks.findMany({ where: { companyId, month: { lte: month } }, orderBy: { month: "asc" } }),
  ]);
  const exempt = new Set(offMis.map((e) => e.id));
  const entriesOf = new Map<string, typeof entries>();
  for (const e of entries) entriesOf.set(e.personId, [...(entriesOf.get(e.personId) ?? []), e]);
  // The leave balance follows from the months before: their attendance is read again, so a late correction counts.
  const attOf = new Map([[month, att as Pick<typeof att, "rows" | "outside">]]);
  const first = [leaveStart([], month), ...people.map((p) => leaveStart(entriesOf.get(p.id) ?? [], month))].sort()[0];
  const before: string[] = [];
  for (let m = first; m < month; m = nextMonth(m)) before.push(m);
  for (let i = 0; i < before.length; i += 3) await Promise.all(before.slice(i, i + 3).map(async (m) => attOf.set(m, await getAttendanceMonth(companyId, m, now))));
  const daysOf = new Map<string, LeaveDays>();
  for (const [m, a] of attOf)
    for (const { employeeId, summary: x } of [...a.rows, ...a.outside]) daysOf.set(`${employeeId}|${m}`, { present: x.present, paidAuto: x.plannedLeave, unpaidLeave: x.unplannedLeave, absent: x.absent, halfDays: x.halfDay });
  const personOf = new Map(people.filter((p) => p.employeeId).map((p) => [p.employeeId!, p]));
  const attBy = new Map([...att.rows, ...att.outside].map((r) => [r.employeeId, r]));
  const misBy = new Map(mis.rows.map((r) => [r.employeeId, r]));
  const sumBy = new Map(summary.rows.map((r) => [r.employeeId, r]));

  const build = (person: (typeof people)[number] | null, employeeId: string | null, name: string) => {
    const mine = person ? (entriesOf.get(person.id) ?? []) : [];
    const e = mine.find((x) => x.month === month);
    const last = (f: "salary" | "nps") => mine.reduce<number | null>((v, x) => x[f] ?? v, null);
    // Contractual people are not on the Intimation Report, so nothing is known about their days.
    const a = person?.contract ? undefined : attBy.get(employeeId ?? `${OUTSIDE}${person?.id}`);
    const m = employeeId ? misBy.get(employeeId) : undefined;
    const s = employeeId ? sumBy.get(employeeId) : undefined;
    const circles = circlesFor(mine, month);
    const myAdvances = person ? advances.filter((x) => x.personId === person.id) : [];
    const advance = advanceFor(myAdvances, mine, month);
    const attKey = employeeId ?? `${OUTSIDE}${person?.id}`;
    const leave = leaveBalanceFor(mine, (x) => (person?.contract ? null : (daysOf.get(`${attKey}|${x}`) ?? null)), month);
    const input: SalaryInput = {
      salary: last("salary"),
      monthDays,
      paidAuto: a?.summary.plannedLeave ?? 0,
      unpaidLeave: a?.summary.unplannedLeave ?? 0,
      absent: a?.summary.absent ?? 0,
      halfDays: a?.summary.halfDay ?? 0,
      weeklyOffs: a?.weeklyOffCut.length ?? 0,
      misDays: s?.mis?.deductionDays ?? 0,
      smallDays: circles.small.days,
      bigDays: circles.big.days,
      openBalance: leave?.open ?? 0,
      otherDays: e?.otherDays ?? null,
      heldBefore: mine.find((x) => x.month === previousMonth(month))?.holdDays ?? 0,
      holdDays: e?.holdDays ?? null,
      leaveCut: e?.leaveCut ?? null,
      daysCut: e?.daysCut ?? null,
      nps: last("nps"),
      advance: advance.deduct,
    };
    return {
      personId: person?.id ?? null,
      employeeId,
      name,
      contract: person?.contract ?? false,
      aliases: person?.aliases ?? null,
      shift: person?.shift ?? null,
      firm: person?.firm ?? null,
      ...input,
      present: a?.summary.present ?? null,
      /** Days present, a half day counted as ½. */
      payableDays: a ? r2(a.summary.present - a.summary.halfDay / 2) : null,
      late: a?.summary.late ?? 0,
      wfh: a?.summary.wfh ?? 0,
      attendancePct: a?.summary.pct ?? null,
      noReport: a?.summary.noReport ?? 0,
      toCheck: a?.summary.toCheck ?? 0,
      weeklyOffDates: a?.weeklyOffCut ?? [],
      offMis: !!employeeId && exempt.has(employeeId),
      hasMis: !!s?.mis,
      misComplete: s?.mis?.complete ?? 0,
      redCircles: s?.mis?.redCircles ?? 0,
      misBroughtForward: s?.mis?.broughtForward ?? 0,
      misCarryForward: s?.mis?.carryForward ?? 0,
      misNotChecked: s?.mis?.notChecked ?? 0,
      circles,
      leave,
      earlyLeaving: e?.earlyLeaving ?? null,
      typed: { cfMis: e?.cfMis ?? null, cfSmall: e?.cfSmall ?? null, cfBig: e?.cfBig ?? null, smallCircles: e?.smallCircles ?? null, bigCircles: e?.bigCircles ?? null, adjSmall: e?.adjSmall ?? null, adjBig: e?.adjBig ?? null, earlyComing: e?.earlyComing ?? null, cfEarly: e?.cfEarly ?? null, cfLeave: e?.cfLeave ?? null, closeLeave: e?.closeLeave ?? null, advance: e?.advance ?? null },
      advanceLedger: { ...advance, items: myAdvances.map((x) => ({ id: x.id, amount: x.amount, recovered: x.recovered, givenOn: x.givenOn, startMonth: x.startMonth, active: !!advance.start && x.startMonth >= advance.start && x.startMonth <= month, monthly: x.monthly, department: x.department, approvedBy: x.approvedBy, note: x.note })) },
      note: e?.note ?? null,
      result: computeSalary(input),
      dayRate: input.salary === null ? null : r2(input.salary / monthDays),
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
  const built: ReturnType<typeof build>[] = [];
  const seen = new Set<string>();
  // Everyone with attendance or MIS, then payroll people who are only on this page.
  for (const r of [...att.rows, ...mis.rows]) {
    if (seen.has(r.employeeId)) continue;
    seen.add(r.employeeId);
    const p = personOf.get(r.employeeId) ?? null;
    if (p?.hidden) hidden.push({ personId: p.id, name: r.name });
    else built.push(build(p, r.employeeId, r.name));
  }
  for (const p of people) {
    if (p.employeeId && seen.has(p.employeeId)) continue;
    if (p.hidden) hidden.push({ personId: p.id, name: p.name });
    else built.push(build(p, p.employeeId, p.name));
  }
  // Company by company, each numbered from 1; no company, then contractual people, at the end.
  const last = (r: { company: string }) => (r.company === CONTRACT_GROUP ? 2 : r.company === NO_COMPANY ? 1 : 0);
  const rows = built
    .map((r) => ({ ...r, company: r.contract ? CONTRACT_GROUP : r.firm?.trim().toUpperCase() || NO_COMPANY, sl: 0 }))
    .sort((x, y) => last(x) - last(y) || x.company.localeCompare(y.company) || x.name.localeCompare(y.name));
  rows.forEach((r, i) => (r.sl = rows[i - 1]?.company === r.company ? rows[i - 1].sl + 1 : 1));
  hidden.sort((x, y) => x.name.localeCompare(y.name));

  const sum = (f: (r: (typeof rows)[number]) => number | null) => r2(rows.reduce((n, r) => n + (f(r) ?? 0), 0));
  const paidRows = (f: (r: (typeof rows)[number]) => number | null) => sum((r) => (r.salary === null ? 0 : f(r)));
  const salary = {
    month,
    title: summary.title,
    /** First and last day the salary is for, and of the late circles counted in it. */
    period: { from: `${month}-01`, to: `${month}-${monthDays}` },
    circlePeriod: { from: `${previousMonth(month)}-01`, to: `${previousMonth(month)}-${daysInMonth(previousMonth(month))}` },
    links: {
      mis: linkRows.find((l) => l.month === month)?.misLink || null,
      query: linkRows.reduce<string | null>((v, l) => l.queryLink ?? v, null) || null,
    },
    today: summary.today,
    isRunning: summary.today.slice(0, 7) === month,
    /** Opening figures may be typed in this month. */
    firstMonth: month <= PAYROLL_START,
    dayDivisor: monthDays,
    /** Whole month, also when it is not finished yet. */
    workingDays: att.days.filter((d) => !d.isOff).length,
    /** The sheet counts last month's late circles in this month's salary. */
    circleMonth: monthName(previousMonth(month)),
    rows,
    hidden,
    rules: PAYROLL_RULES,
    columns: payrollColumns(monthDays, monthName(previousMonth(month))),
    missingReports: summary.missingReports,
    openHolidays: att.openHolidays,
    unmatched: [...new Set(att.unmatched.map((u) => u.name))],
    misStatus: summary.misStatus,
    totals: {
      people: rows.length,
      presentToday: summary.totals.presentToday,
      notPresentToday: summary.totals.notPresentToday,
      redCircles: summary.totals.redCircles,
      withoutSalary: rows.filter((r) => r.salary === null && !r.contract).length,
      salary: sum((r) => r.salary),
      daysCut: sum((r) => r.result.daysCut),
      approvedLeave: sum((r) => r.result.approved),
      absent: sum((r) => r.result.absentDays),
      leaveCut: sum((r) => r.result.leaveCut),
      cutAmount: sum((r) => r.result.cutAmount),
      nps: paidRows((r) => r.nps),
      advance: paidRows((r) => r.advance),
      net: sum((r) => r.result.net),
      advancePeople: rows.filter((r) => r.advanceLedger.amount > 0).length,
      advancePending: sum((r) => r.advanceLedger.open),
      advanceBalance: sum((r) => r.advanceLedger.left),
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
export const NUMBER_FIELDS = ["salary", "nps", "advance", "holdDays", "otherDays", "daysCut", "smallCircles", "bigCircles", "cfMis", "cfSmall", "cfBig", "adjSmall", "adjBig", "earlyComing", "cfEarly", "earlyLeaving", "cfLeave", "closeLeave", "leaveCut"] as const;
/** Figures from before the payroll started here: typed in its first month only. */
const OPENING_FIELDS = ["cfMis", "cfSmall", "cfBig", "cfEarly", "cfLeave"] as const;
export type EntryPatch = Partial<Record<(typeof NUMBER_FIELDS)[number], number | null>> & { note?: string | null };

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
  if (month > PAYROLL_START && OPENING_FIELDS.some((f) => patch[f] != null)) throw new SalaryError(400, "This is last month's closing figure. To correct it, correct that month.");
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

/** Other names on the report, office time and paying company. */
export async function savePersonInfo(companyId: string, key: PersonKey, info: { aliases?: string | null; shift?: string | null; firm?: string | null }) {
  const p = await findOrAddPerson(companyId, key);
  const clean = (v: string | null | undefined) => (v === undefined ? undefined : v?.replace(/\s+/g, " ").trim().slice(0, 300) || null);
  await prisma.salaryPerson.update({ where: { id: p.id }, data: { aliases: clean(info.aliases), shift: clean(info.shift), firm: clean(info.firm) } });
}

/** Links kept with the month: its MIS / circle sheet, and the query form. Empty = removed. */
export async function savePayrollLinks(companyId: string, actorId: string, month: string, links: { misLink?: string | null; queryLink?: string | null }) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const clean = (v: string | null | undefined) => {
    if (v === undefined) return undefined;
    const t = (v ?? "").trim();
    // They are opened with a click, so only web links.
    if (t && !/^https?:\/\/[^\s]+$/i.test(t)) throw new SalaryError(400, "Paste the full link, starting with https://");
    return t;
  };
  const data = { misLink: clean(links.misLink), queryLink: clean(links.queryLink) };
  await prisma.payrollLinks.upsert({ where: { companyId_month: { companyId, month } }, update: data, create: { companyId, month, ...data } });
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "PAYROLL_LINKS_CHANGED", metadata: { month, fields: Object.keys(links) } } });
}

/** Take someone off MIS (no checks, circles or MIS emails), or put them back. Attendance and salary stay. */
export async function setMisNeeded(companyId: string, actorId: string, employeeId: string, needed: boolean) {
  const { count } = await prisma.employee.updateMany({ where: { id: employeeId, companyId }, data: { misExempt: !needed } });
  if (!count) throw new SalaryError(404, "Person not found.");
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "MIS_NEEDED_CHANGED", metadata: { employeeId, needed } } });
}

export async function addAdvance(companyId: string, actorId: string, key: PersonKey, a: { amount: number; monthly: number; startMonth: string; givenOn?: string | null; department?: string | null; approvedBy?: string | null; note?: string | null }) {
  if (!MONTH.test(a.startMonth)) throw new SalaryError(400, "Choose the first month of the deduction.");
  if (a.amount <= 0 || a.monthly <= 0) throw new SalaryError(400, "Type the advance amount and the monthly deduction.");
  const p = await findOrAddPerson(companyId, key);
  await prisma.salaryAdvance.create({ data: { companyId, personId: p.id, amount: a.amount, monthly: Math.min(a.monthly, a.amount), startMonth: a.startMonth, givenOn: a.givenOn || null, department: a.department?.trim() || null, approvedBy: a.approvedBy?.trim() || null, note: a.note?.trim() || null } });
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_ADVANCE_ADDED", metadata: { personId: p.id, name: p.name, startMonth: a.startMonth } } });
}

/**
 * One advance box: `start` = owed at the start of the month (a new advance, or
 * a correction in the month it began), `amount` = the original advance,
 * `givenOn` = its date. `start` emptied (or 0) in the month the advance began
 * removes it, with its deduction; later months only through removeAdvance.
 */
export async function setAdvance(companyId: string, actorId: string, month: string, key: PersonKey, patch: { start?: number | null; amount?: number | null; givenOn?: string | null }) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  if (patch.amount === null || patch.amount === 0) throw new SalaryError(400, "To remove an advance, open the person and use the bin.");
  const p = await findOrAddPerson(companyId, key);
  const [items, typed] = await Promise.all([
    prisma.salaryAdvance.findMany({ where: { companyId, personId: p.id } }),
    prisma.salaryEntry.findMany({ where: { companyId, personId: p.id, month: { lte: month } }, select: { month: true, advance: true } }),
  ]);
  const ledger = advanceFor(items, typed, month);
  const active = ledger.start ? items.filter((i) => i.startMonth >= ledger.start! && i.startMonth <= month) : [];
  if (active.length > 1) throw new SalaryError(409, `${p.name} has ${active.length} advances. Open the person to change them.`);
  const one = active[0];
  const change = (data: { amount?: number; recovered?: number; givenOn?: string | null }) => prisma.salaryAdvance.updateMany({ where: { id: one.id, companyId }, data });
  if (patch.start === null || patch.start === 0) {
    if (!one) return;
    if (one.startMonth !== month) throw new SalaryError(400, "This is last month's closing figure. To remove the advance, open the person and use the bin.");
    await prisma.salaryAdvance.deleteMany({ where: { id: one.id, companyId } });
    // Its deduction must not stay behind and be cut without an advance.
    await prisma.salaryEntry.updateMany({ where: { companyId, personId: p.id, month: { gte: month } }, data: { advance: null, updatedById: actorId } });
    // Kept in the log, so a box emptied by mistake can be typed again.
    await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_ADVANCE_REMOVED", metadata: { personId: p.id, name: p.name, month, amount: one.amount, recovered: one.recovered, givenOn: one.givenOn } } });
    return;
  }
  if (patch.start !== undefined) {
    if (!one) await prisma.salaryAdvance.create({ data: { companyId, personId: p.id, amount: patch.start, monthly: 0, startMonth: month } });
    else if (one.startMonth !== month) throw new SalaryError(400, "This is last month's closing figure. To correct it, correct the month the advance began.");
    else await change(patch.start <= one.amount ? { recovered: r2(one.amount - patch.start) } : { amount: patch.start, recovered: 0 });
  } else {
    if (!one) throw new SalaryError(400, "Type the advance first.");
    if (patch.amount !== undefined) {
      // What is still owed stays the same; the difference was paid back earlier.
      const recovered = r2(one.recovered + patch.amount - one.amount);
      if (recovered < 0) throw new SalaryError(400, "The original advance can't be less than what is still owed.");
      await change({ amount: patch.amount, recovered });
    }
    if (patch.givenOn !== undefined) await change({ givenOn: patch.givenOn || null });
  }
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_ADVANCE_CHANGED", metadata: { personId: p.id, name: p.name, month, fields: Object.keys(patch) } } });
}

export async function removeAdvance(companyId: string, actorId: string, id: string) {
  const { count } = await prisma.salaryAdvance.deleteMany({ where: { id, companyId } });
  if (!count) throw new SalaryError(404, "Advance not found.");
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_ADVANCE_REMOVED", metadata: { id } } });
}

/** Empty "Other days" for everyone in a month. */
export async function clearOtherDays(companyId: string, actorId: string, month: string) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const had = await prisma.salaryEntry.findMany({ where: { companyId, month, otherDays: { gt: 0 } }, select: { personId: true, otherDays: true } });
  await prisma.salaryEntry.updateMany({ where: { companyId, month }, data: { otherDays: null, updatedById: actorId } });
  // Kept in the log, so the old numbers can be looked up.
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_OTHER_DAYS_CLEARED", metadata: { month, had } } });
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
  firm: string | null;
  leaveBalance: number | null;
  /** "Balance-8000" written beside the advance. */
  advanceLeft: number | null;
}
export interface FileCircles {
  name: string;
  shift: string | null;
  /** The sheet's own month, and what it carries to the next. */
  now: { small: number; big: number; earlyComing: number; earlyLeaving: number };
  next: { small: number; big: number; earlyComing: number };
  /** The month before, and what that one brought in. */
  before: { small: number; big: number; earlyComing: number; earlyLeaving: number };
  beforeCf: { small: number; big: number; earlyComing: number };
}
export interface SalaryFile {
  /** Month in the sheet's title, if written there. */
  month: string | null;
  rows: SalaryFileRow[];
  circles: FileCircles[];
  /** "Contractual and Other" tab: name + what is written beside it. */
  others: { name: string; note: string | null }[];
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
      const firmCol = find(/^company name$/);
      const balanceCol = find(/^balance leaves?$/);
      const pendingCol = find(/^pending adv/);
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
          firm: (firmCol < 0 ? "" : (row[firmCol] ?? "")).trim() || null,
          leaveBalance: balanceCol < 0 || num(row[balanceCol]) === null ? null : r2(num(row[balanceCol])!),
          advanceLeft: pendingCol < 0 ? null : num(/balance\s*[-:–]?\s*(?:rs\.?\s*)?([\d,]+)/i.exec(row[pendingCol] ?? "")?.[1]),
        });
      }
      if (!rows.length) continue;
      const title = sh.rows.slice(0, r + 1).flat().join(" ").toLowerCase();
      const m = new RegExp(`\\b(${MONTHS.join("|")})\\b[^0-9a-z]{0,6}(20\\d{2})\\b`).exec(title);
      return { month: m ? `${m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, "0")}` : null, rows, circles: readCircles(sheets), others: readOthers(sheets) };
    }
  }
  throw new SalaryError(400, 'No salary table found. The sheet needs a "Staff Name" column and a "Monthly Salary Amount" column.');
}

type Sheets = ReturnType<typeof readXlsx>;

/** The Circle Report tab: blocks of BC | SC | ED | EC columns — this month, last month, brought in, …, carried out. */
function readCircles(sheets: Sheets): FileCircles[] {
  for (const sh of sheets) {
    for (let r = 0; r < Math.min(sh.rows.length, 10); r++) {
      const head = (sh.rows[r] ?? []).map(norm);
      const nameCol = head.findIndex((h) => /^(staff|employee) name$/.test(h));
      const blocks = head.flatMap((h, i) => (h === "bc" && head[i + 1] === "sc" && head[i + 2] === "ed" && head[i + 3] === "ec" ? [i] : []));
      // This month, last month, brought in, waiver, total, carried out.
      if (nameCol < 0 || blocks.length < 4) continue;
      const above = (sh.rows[r - 1] ?? []).map(norm);
      const out = blocks[blocks.length - 1];
      if (!/c\/f/.test(above[out] ?? "")) continue;
      const shiftCol = head.findIndex((h) => h === "timing");
      const at = (row: (string | undefined)[], c: number) => Math.max(0, num(row[c]) ?? 0);
      const block = (row: (string | undefined)[], c: number) => ({ big: at(row, c), small: at(row, c + 1), earlyLeaving: at(row, c + 2), earlyComing: at(row, c + 3) });
      return sh.rows.slice(r + 1).flatMap((row) => {
        const name = (row?.[nameCol] ?? "").replace(/\s+/g, " ").trim();
        if (!name || num(row[out]) === null) return [];
        return [{ name, shift: (shiftCol < 0 ? "" : (row[shiftCol] ?? "")).replace(/\s+/g, " ").trim() || null, now: block(row, blocks[0]), next: block(row, out), before: block(row, blocks[1]), beforeCf: block(row, blocks[2]) }];
      });
    }
  }
  return [];
}

function readOthers(sheets: Sheets): SalaryFile["others"] {
  const sh = sheets.find((x) => /contract/i.test(x.name));
  if (!sh) return [];
  return sh.rows.slice(1).flatMap((row) => {
    const name = (row?.[0] ?? "").replace(/\s+/g, " ").trim();
    return name ? [{ name, note: [row[1], row[2] ? `Salary by: ${row[2]}` : null].map((x) => (x ?? "").trim()).filter(Boolean).join(" · ") || null }] : [];
  });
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
  // Last month's sheet: its own circles are counted now, with what it carries over.
  // This month's sheet: the "previous month" circles it already counts.
  const isLast = file.month === previousMonth(month);
  const isThis = file.month === month;
  // People taken off the payroll stay off, unless ticked again.
  const off = await prisma.salaryPerson.findMany({ where: { companyId, hidden: true }, select: { employeeId: true, name: true } });
  const isOff = (employeeId: string | null, name: string) => off.some((p) => (employeeId ? p.employeeId === employeeId : !p.employeeId && norm(p.name) === norm(name)));
  const asStaff = file.circles.map((c, i) => ({ employeeId: String(i), name: c.name, email: "" }));
  return {
    fileMonth: file.month,
    /** Held days, leave balance and circles are only right for the month after the sheet (circles: or its own month). */
    useHold: isLast,
    circlesFrom: file.circles.length && (isLast || isThis) ? monthName(previousMonth(month)) : null,
    staff: staff.map((s) => ({ employeeId: s.employeeId, name: s.name })),
    rows: file.rows.map((r, i) => {
      const hit = /\(/.test(r.name) ? null : matchPersonByName(asStaff, r.name);
      const c = hit ? file.circles[Number(hit.employeeId)] : null;
      const cur = c && (isLast ? c.now : isThis ? c.before : null);
      const cf = c && (isLast ? c.next : isThis ? c.beforeCf : null);
      return {
        ...r,
        ...links[i],
        shift: c?.shift ?? null,
        leaveBalance: isLast ? r.leaveBalance : null,
        circles: cur && cf ? { smallCircles: cur.small, bigCircles: cur.big, earlyComing: cur.earlyComing, earlyLeaving: cur.earlyLeaving, cfSmall: cf.small, cfBig: cf.big, cfEarly: cf.earlyComing } : null,
        include: !/abscond|\bleft\b|resigned/i.test(r.remarks ?? "") && !isOff(links[i].employeeId, r.name),
      };
    }),
    // People on "Contractual and Other" who are not staff and not on the salary table.
    others: file.others.filter((o) => !matchPersonByName(staff, o.name) && !file.rows.some((r) => norm(r.name) === norm(o.name)) && !isOff(null, o.name)),
  };
}

export interface SalaryImportRow {
  name: string;
  employeeId: string | null;
  salary: number;
  nps: number | null;
  otherDays: number | null;
  shift?: string | null;
  firm?: string | null;
  leaveBalance?: number | null;
  circles?: { smallCircles: number; bigCircles: number; earlyComing: number; earlyLeaving: number; cfSmall: number; cfBig: number; cfEarly: number } | null;
  advanceLeft?: number | null;
  advanceMonthly?: number | null;
}

export async function applySalaryImport(companyId: string, actorId: string, month: string, rows: SalaryImportRow[], others: { name: string; note: string | null }[] = []) {
  if (!MONTH.test(month)) throw new SalaryError(400, "Invalid month — use YYYY-MM.");
  const linked = rows.map((r) => r.employeeId).filter((x): x is string => !!x);
  if (new Set(linked).size !== linked.length) throw new SalaryError(400, "Two rows are linked to the same person. Choose a different person for one of them.");
  const staff = await salaryStaff(companyId);
  const byName = async (raw: string) => {
    const name = raw.replace(/\s+/g, " ").trim();
    return (await prisma.salaryPerson.findFirst({ where: { companyId, employeeId: null, name: { equals: name, mode: "insensitive" } } })) ?? (await prisma.salaryPerson.create({ data: { companyId, name } }));
  };
  for (const r of rows) {
    const p = r.employeeId ? await findOrAddPerson(companyId, { employeeId: r.employeeId }) : await byName(r.name);
    // Linked by hand or by guess: remember the sheet's spelling, so the Intimation Report finds this person too.
    const names = (p.aliases ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (r.employeeId && matchPersonByName(staff, r.name)?.employeeId !== r.employeeId && !names.some((n) => norm(n) === norm(r.name))) names.push(r.name.replace(/[,\s]+/g, " ").trim());
    await prisma.salaryPerson.update({ where: { id: p.id }, data: { hidden: false, aliases: names.join(", ") || null, shift: r.shift ?? p.shift, firm: p.firm ?? r.firm } });
    await writeEntry(companyId, actorId, p.id, month, {
      salary: r.salary,
      nps: r.nps ?? 0,
      // Never wipe days HR already typed when the sheet holds none.
      ...(r.otherDays !== null ? { otherDays: r.otherDays } : {}),
      ...(r.circles ? { smallCircles: r.circles.smallCircles, bigCircles: r.circles.bigCircles, earlyComing: r.circles.earlyComing, earlyLeaving: r.circles.earlyLeaving } : {}),
      ...(r.circles && month <= PAYROLL_START ? { cfSmall: r.circles.cfSmall, cfBig: r.circles.cfBig, cfEarly: r.circles.cfEarly } : {}),
      ...(r.leaveBalance != null && month <= PAYROLL_START ? { cfLeave: r.leaveBalance } : {}),
    });
    if (r.advanceLeft && r.advanceMonthly && !(await prisma.salaryAdvance.findFirst({ where: { companyId, personId: p.id }, select: { id: true } })))
      await prisma.salaryAdvance.create({ data: { companyId, personId: p.id, amount: r.advanceLeft, monthly: Math.min(r.advanceMonthly, r.advanceLeft), startMonth: month, note: "Balance on the salary sheet" } });
  }
  for (const o of others) {
    const p = await byName(o.name);
    await prisma.salaryPerson.update({ where: { id: p.id }, data: { contract: true } });
    if (o.note) await writeEntry(companyId, actorId, p.id, month, { note: o.note });
  }
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "SALARY_IMPORTED", metadata: { month, people: rows.length } } });
  return { saved: rows.length + others.length };
}

// ---------------------------------------------------------------------------
// Excel: Payroll (everything in one line) + Advances + Rules + Attendance + MIS tabs
// ---------------------------------------------------------------------------

export async function salaryXlsx(companyId: string, month?: string): Promise<{ name: string; file: Buffer; salary: Awaited<ReturnType<typeof getSalaryMonth>> }> {
  const { att, mis, salary } = await salaryData(companyId, month);
  const misTabs = circleBook(mis);
  misTabs.sheets = misTabs.sheets.map((sh) => ({ ...sh, name: sh.name.startsWith("MIS") ? sh.name : `MIS ${sh.name}` }));
  return { salary, name: `PAYROLL ${salary.month}.xlsx`, file: buildWorkbook(mergeBooks([salaryBook(salary), attendanceBook(att), misTabs])) };
}

export function salaryBook(s: Awaited<ReturnType<typeof getSalaryMonth>>): XlsxBook {
  type Row = (typeof s.rows)[number];
  const v = (x: number | null) => x ?? "";
  const sum = (f: (r: Row) => number | null) => r2(s.rows.reduce((n, r) => n + (f(r) ?? 0), 0));
  // [heading, width, style, value, total]
  const cols: [string, number, number, (r: Row) => string | number, (number | string)?][] = [
    ["Sl. No", 7, 2, (r) => r.sl],
    ["Name", 34, 1, (r) => r.name, "TOTAL"],
    ["Office time", 22, 1, (r) => r.shift ?? ""],
    ["Advance: start of month", 11, 5, (r) => r.advanceLedger.open, s.totals.advancePending],
    ["Advance: deducted", 11, 5, (r) => r.advance, s.totals.advance],
    ["Advance: closing", 11, 5, (r) => r.advanceLedger.left, s.totals.advanceBalance],
    ["NPS", 9, 5, (r) => r.nps ?? 0, s.totals.nps],
    ["Monthly salary", 12, 5, (r) => r.salary ?? "Not set", s.totals.salary],
    ["Total working days", 9, 2, (r) => (r.payableDays === null ? "" : s.workingDays)],
    ["Payable days", 9, 2, (r) => v(r.payableDays)],
    ["UNPAID LEAVE (total days cut)", 12, 3, (r) => r.result.daysCut, s.totals.daysCut],
    ["MIS approved", 9, 2, (r) => (r.offMis ? "Off MIS" : r.misComplete)],
    ["MIS not approved (red)", 11, 2, (r) => r.redCircles, sum((r) => r.redCircles)],
    ["MIS brought forward", 10, 2, (r) => r.misBroughtForward, sum((r) => r.misBroughtForward)],
    ["MIS cut", 8, 2, (r) => r.misDays, sum((r) => r.misDays)],
    ["MIS carry forward", 10, 2, (r) => r.misCarryForward, sum((r) => r.misCarryForward)],
    ...(["small", "big"] as const).flatMap((k): [string, number, number, (r: Row) => string | number, (number | string)?][] => {
      const t = k === "small" ? "Small" : "Big";
      return [
        [`${t} circles: brought forward`, 10, 2, (r) => r.circles[k].cf],
        [`${t} circles: ${s.circleMonth}`, 10, 2, (r) => r.circles[k].current],
        [`${t} circles: removed for early coming`, 11, 2, (r) => r.circles[k].adjusted],
        [`${t} circles: waived`, 9, 2, (r) => r.circles[k].waived],
        [`${t} circles: cut`, 9, 2, (r) => r.circles[k].days, sum((r) => r.circles[k].days)],
        [`${t} circles: carry forward`, 11, 2, (r) => r.circles[k].next],
      ];
    }),
    ["Early coming (EC)", 9, 2, (r) => r.circles.early.current],
    ["Early leaving (ED)", 9, 2, (r) => r.earlyLeaving ?? 0],
    ["Half day", 7, 2, (r) => r.halfDays],
    ["Late", 6, 2, (r) => r.late],
    ["WFH", 6, 2, (r) => r.wfh],
    ["Opening balance", 10, 2, (r) => v(r.leave?.open ?? null)],
    ["Available", 10, 2, (r) => v(r.leave?.available ?? null)],
    ["Leave availed", 10, 2, (r) => r.result.approved, s.totals.approvedLeave],
    ["Absent", 9, 2, (r) => r.result.absentDays, s.totals.absent],
    ["Closing balance", 10, 2, (r) => v(r.leave?.close ?? null)],
    ["Deduction (days)", 10, 3, (r) => r.result.leaveCut, s.totals.leaveCut],
    ["Note", 44, 8, (r) => [r.leaveCut !== null && `Leave deduction typed by HR (automatic: ${r.result.autoLeaveCut})`, r.typed.closeLeave !== null && r.leave && `Closing balance typed by HR (automatic: ${r.leave.autoClose})`, r.daysCut !== null && `Unpaid leave typed by HR (automatic: ${r.result.autoDays})`, r.heldBefore > 0 && `${r.heldBefore} days held last month, cut now`, !!r.holdDays && `${r.holdDays} days on hold, cut next month`, !!r.otherDays && `${r.otherDays} other days cut`, r.note].filter(Boolean).join(" · ")],
    ["MIS sheet", 14, 1, () => s.links.mis ?? ""],
    ["Query form", 14, 1, () => s.links.query ?? ""],
    [`One day's salary (÷ ${s.dayDivisor})`, 11, 5, (r) => v(r.dayRate)],
    ["Amount cut", 11, 5, (r) => v(r.result.cutAmount), s.totals.cutAmount],
    ["ACTUAL SALARY", 14, 6, (r) => v(r.result.net), s.totals.net],
  ];
  const adv = s.rows.filter((r) => r.advanceLedger.amount > 0);
  const join = (r: Row, f: "department" | "approvedBy") => [...new Set(r.advanceLedger.items.filter((i) => i.active && i[f]).map((i) => i[f]))].join(", ");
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
      { border: true, bold: true, fill: "DBEAFE", color: "1E3A8A" },
    ],
    sheets: [
      {
        name: "Payroll",
        rows: [
          [{ v: `PAYROLL — ${s.title.toUpperCase()}`, s: 4 }],
          [{ v: `Salary period: ${fullDate(s.period.from)} to ${fullDate(s.period.to)} (${s.dayDivisor} days)${s.isRunning ? `. Month not finished: attendance up to ${fullDate(s.today)}` : ""}. Late circles: ${fullDate(s.circlePeriod.from)} to ${fullDate(s.circlePeriod.to)}.` }],
          cols.map((c) => ({ v: c[0], s: 0 })),
          ...s.rows.flatMap((r) => {
            const line = cols.map((c) => ({ v: c[3](r), s: c[2] }));
            if (r.sl > 1) return [line];
            const n = s.rows.filter((x) => x.company === r.company).length;
            return [cols.map((_, i) => ({ v: i === 1 ? `${r.company} (${n})` : "", s: 9 })), line];
          }),
          cols.map((c) => ({ v: c[4] ?? "", s: 7 })),
        ],
        colWidths: cols.map((c) => c[1]),
        freeze: { row: 3, col: 2 },
        tabColor: "166534",
      },
      {
        name: "Advances",
        rows: [
          [{ v: `ADVANCES — ${s.title.toUpperCase()}: ${adv.length} ${adv.length === 1 ? "PERSON" : "PEOPLE"}`, s: 4 }],
          [],
          ["Sl. No", "Name", "Company", "Original advance", "Advance date", "Pending before this month", "Deducted this month", "Balance", "Paid back by", "Department", "Approved by"].map((x) => ({ v: x, s: 0 })),
          ...adv.map((r, i) => [{ v: i + 1, s: 2 }, { v: r.name, s: 1 }, { v: r.company, s: 1 }, { v: r.advanceLedger.amount, s: 5 }, { v: givenDates(r), s: 2 }, { v: r.advanceLedger.open, s: 5 }, { v: r.advanceLedger.deduct, s: 5 }, { v: r.advanceLedger.left, s: 5 }, { v: r.advanceLedger.finish ? monthYear(r.advanceLedger.finish) : "", s: 2 }, { v: join(r, "department"), s: 1 }, { v: join(r, "approvedBy"), s: 1 }]),
          ["", "TOTAL", "", sum((r) => r.advanceLedger.amount), "", s.totals.advancePending, sum((r) => r.advanceLedger.deduct), s.totals.advanceBalance, "", "", ""].map((x) => ({ v: x, s: 7 })),
          [],
          [{ v: "DATE-WISE", s: 4 }],
          ["Sl. No", "Name", "Company", "Date", "Entry", "Pending before", "Deducted", "Balance"].map((x) => ({ v: x, s: 0 })),
          ...adv.flatMap((r) => {
            const who = [{ v: r.name, s: 1 }, { v: r.company, s: 1 }];
            const l = r.advanceLedger;
            return [
              ...l.items.filter((i) => i.active).map((i) => [...who, { v: i.givenOn ? fullDate(i.givenOn) : "Date not set", s: 2 }, { v: `Advance given ₹${i.amount.toLocaleString("en-IN")}${i.recovered ? `, ₹${i.recovered.toLocaleString("en-IN")} paid back earlier` : ""}`, s: 1 }, { v: "", s: 5 }, { v: "", s: 5 }, { v: "", s: 5 }]),
              ...l.history.map((h) => [...who, { v: fullDate(`${h.month}-${daysInMonth(h.month)}`), s: 2 }, { v: `${monthYear(h.month)} salary`, s: 1 }, { v: h.open, s: 5 }, { v: h.deduct, s: 5 }, { v: h.left, s: 5 }]),
            ];
          }).map((row, i) => [{ v: i + 1, s: 2 }, ...row]),
        ],
        colWidths: [7, 28, 30, 18, 44, 14, 14, 14, 16, 20, 20],
      },
      { name: "What columns mean", rows: [[{ v: "WHAT EACH COLUMN MEANS", s: 4 }], [], ...s.columns.map(([a, b]) => [{ v: a, s: 1 }, { v: b, s: 8 }])], colWidths: [30, 110] },
      { name: "Payroll rules", rows: [[{ v: "PAYROLL RULES", s: 4 }], [], ...s.rules.map((x, i) => [{ v: `${i + 1}. ${x}` }])], colWidths: [140] },
    ],
  };
}
