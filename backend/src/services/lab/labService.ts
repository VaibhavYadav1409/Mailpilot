/**
 * Testing Lab — the 9 December features, SANDBOXED.
 *
 * Nothing here touches the live system:
 *   - reads only (MIS files, Circle Report, email log, mail accounts);
 *   - never writes to MIS files, circles, leave, holidays or settings;
 *   - emails go ONLY to the lab's test address(es), with "[TEST]" in the
 *     subject and a yellow "this is a test" banner — never to employees;
 *   - its own small table (MisLabState) keeps the test address and drafts.
 *
 * Features (Testing Lab tabs):
 *   1 stuck      Stuck-Task Red Flag — dry run for anyone (live only for Sohan & Aman)
 *   2 digest     CEO daily digest email
 *   3 replies    Reply-time alerts (client mail unreplied for N hours → department head)
 *   4 nudge      Second MIS reminder at 11:00 AM
 *   5 my-month   Employee "My Month" view
 *   6 payroll    Monthly payroll export (red circles → deduction days)
 *   7 copied     Same-as-yesterday check
 *   8 mailboxes  Mailbox reconnect alert
 *   9 holidays   2027 holiday calendar (draft)
 */
import { prisma } from "../../lib/db";
import { Prisma } from "../../generated/prisma/client";
import { buildXlsx } from "../../lib/xlsx";
import { collectPeople, deliver, getEmailSettings, needsWarning, parseEmailList, senderStatus } from "../misEmail";
import { getCircleMonth, type CircleMonth } from "../misCircle";
import { leaveMap } from "../misLeave";
import { getMisAccessToken, readWorkbook } from "../misMicrosoft";
import { misFocusDates } from "../misService";
import { findStuckTasks } from "../misStuck";
import { getStuckSettings, listStuck, openStuckForHr } from "../misStuckJob";
import { getMisHealth } from "../misHealth";
import { businessDateString } from "../msiService";
import { addDaysTo, forPerson, getWorkCalendar, isWorkingDay, nextWorkingDay, previousWorkingDay, shortDate } from "../workCalendar";
import { TENTATIVE_NSE_2027, asTestEmail, describeHolidays, parseHolidayLines, payrollRow, sameAsYesterday, tableEmail, type PayrollRow } from "./labPure";

export class LabError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Lab storage + test emails
// ---------------------------------------------------------------------------

async function getState<T>(companyId: string, key: string, fallback: T): Promise<T> {
  const row = await prisma.misLabState.findUnique({ where: { companyId_key: { companyId, key } } });
  return row ? (row.value as unknown as T) : fallback;
}
async function setState(companyId: string, key: string, value: unknown, actorId: string) {
  await prisma.misLabState.upsert({
    where: { companyId_key: { companyId, key } },
    create: { companyId, key, value: value as Prisma.InputJsonValue, updatedById: actorId },
    update: { value: value as Prisma.InputJsonValue, updatedById: actorId },
  });
}

export async function getLabSettings(companyId: string) {
  const s = await getState<{ testEmails?: string }>(companyId, "settings", {});
  const sender = await senderStatus(companyId).catch(() => null);
  const staff = await prisma.misSource.findMany({
    where: { companyId, employee: { status: { not: "SUSPENDED" } } },
    select: { employeeId: true, employee: { select: { firstName: true, lastName: true } } },
  });
  const people = [...new Map(staff.map((s) => [s.employeeId, nameOf(s.employee)])).entries()].map(([employeeId, name]) => ({ employeeId, name })).sort((a, b) => a.name.localeCompare(b.name));
  return { testEmails: s.testEmails ?? "", sender: sender ? { from: sender.from, canSend: sender.canSend, problem: sender.problem } : null, people };
}

export async function setLabSettings(companyId: string, actorId: string, input: { testEmails: string }) {
  const list = parseEmailList(input.testEmails);
  if (list.length > 3) throw new LabError(400, "At most 3 test addresses.");
  // Guard: a test address must not be an MIS staff member's own address — tests never reach staff.
  const staff = await prisma.employee.findMany({ where: { companyId, misSources: { some: {} } }, select: { contactEmail: true, firstName: true } });
  const staffMails = new Set(staff.flatMap((s) => parseEmailList(s.contactEmail)).map((e) => e.toLowerCase()));
  const clash = list.find((e) => staffMails.has(e.toLowerCase()));
  if (clash) throw new LabError(400, `${clash} is an MIS staff member's address — use your own or a test inbox, so tests never reach staff.`);
  await setState(companyId, "settings", { testEmails: list.join(", ") }, actorId);
  return getLabSettings(companyId);
}

/** Sends one lab email to the test address(es) only. */
async function sendTest(companyId: string, feature: string, mail: { subject: string; html: string; text: string }) {
  const { testEmails } = await getLabSettings(companyId);
  const to = parseEmailList(testEmails);
  if (!to.length) throw new LabError(400, "Set a test email address first (top of the Testing Lab).");
  const m = asTestEmail(mail, feature);
  try {
    await deliver(companyId, { to, subject: m.subject, html: m.html, text: m.text });
  } catch (e) {
    throw new LabError(502, `Couldn't send the test email: ${e instanceof Error ? e.message : e}`);
  }
  await prisma.misEmailLog
    .create({ data: { companyId, runId: `lab-${Date.now()}`, runDate: businessDateString(), trigger: "TEST", kind: "LAB", employeeId: null, toEmail: to.join(", "), subject: m.subject, status: "SENT" } })
    .catch(() => undefined);
  return { sentTo: to };
}

const nameOf = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`.trim();
const hoursSince = (d: Date, now: Date) => Math.floor((now.getTime() - d.getTime()) / 3600_000);

// ---------------------------------------------------------------------------
// 1 — Stuck-Task Red Flag, dry run (no records, no writing)
// ---------------------------------------------------------------------------

export async function stuckDryRun(companyId: string, employeeId: string, now = new Date()) {
  const sources = await prisma.misSource.findMany({ where: { companyId, employeeId }, include: { employee: { select: { misSaturdaysOff: true, firstName: true, lastName: true } } } });
  if (!sources.length) throw new LabError(404, "This person has no MIS file linked.");
  const settings = await getStuckSettings(companyId);
  const token = await getMisAccessToken(companyId);
  const cal = await getWorkCalendar(companyId);
  const today = businessDateString(now);
  const leave = await leaveMap(companyId, addDaysTo(today, -100), today, employeeId).catch(() => new Map());
  const out = [];
  for (const s of sources) {
    const pcal = forPerson(cal, s.employee);
    const endDate = misFocusDates(now, pcal).yesterday;
    const targetDate = nextWorkingDay(endDate, pcal);
    if (!s.driveId || !s.itemId) {
      out.push({ file: s.fileName ?? s.label, error: "File link not resolved yet.", tasks: [] });
      continue;
    }
    try {
      const sheets = await readWorkbook(token, s.driveId, s.itemId, [endDate, targetDate], s.sheetName);
      const tasks = findStuckTasks(sheets, {
        endDate,
        targetDate,
        threshold: settings.threshold,
        phrases: settings.phrases ? settings.phrases.split("\n") : null,
        isSkipDay: (d) => !isWorkingDay(d, pcal) || leave.has(`${employeeId}|${d}`),
        sheetName: s.sheetName,
        dateColumn: s.dateColumn,
      });
      out.push({ file: s.fileName ?? s.label, endDate, targetDate, error: null, tasks });
    } catch (e) {
      out.push({ file: s.fileName ?? s.label, error: e instanceof Error ? e.message : String(e), tasks: [] });
    }
  }
  const live = await listStuck(companyId);
  return {
    name: nameOf(sources[0].employee),
    threshold: settings.threshold,
    liveFor: settings.writeAll ? "Everyone" : live.people.filter((p) => live.settings.writeFor.includes(p.employeeId)).map((p) => p.name).join(", ") || "Nobody",
    liveMode: settings.mode,
    files: out,
  };
}

// ---------------------------------------------------------------------------
// 2 — CEO daily digest
// ---------------------------------------------------------------------------

const AWAITING = { isTrashed: false, isReplied: false, isCc: false, isSecondaryTo: false, OR: [{ requiresReply: true }, { requiresReply: null }] };

function dayCounts(month: CircleMonth, date: string) {
  const c = { complete: 0, incomplete: 0, leave: 0, notDecided: 0, red: [] as string[] };
  for (const r of month.rows) {
    if (!r.hasMis) continue;
    const code = r.cells[date]?.code ?? null;
    if (code === "NC") c.complete++;
    else if (code === "CM" || code === "IN") {
      c.incomplete++;
      c.red.push(r.name);
    } else if (code && ["OL", "EL", "A", "SO", "ON", "WK"].includes(code)) c.leave++;
    else if (!code) c.notDecided++;
  }
  return c;
}

export async function buildCeoDigest(companyId: string, now = new Date()) {
  const cal = await getWorkCalendar(companyId);
  const today = businessDateString(now);
  const misDay = misFocusDates(now, cal).yesterday;
  const month = await getCircleMonth(companyId, misDay.slice(0, 7), { now });
  const mis = dayCounts(month, misDay);

  // Client mail unreplied for more than 24 hours (last 30 days).
  const pending = await prisma.email.groupBy({
    by: ["gmailAccountId"],
    where: { ...AWAITING, gmailAccount: { companyId, isActive: true }, receivedAt: { lt: new Date(now.getTime() - 24 * 3600_000), gte: new Date(now.getTime() - 30 * 86400_000) } },
    _count: { _all: true },
    _min: { receivedAt: true },
  });
  const accounts = await prisma.gmailAccount.findMany({ where: { id: { in: pending.map((p) => p.gmailAccountId) } }, select: { id: true, emailAddress: true, employee: { select: { firstName: true, lastName: true } } } });
  const acc = new Map(accounts.map((a) => [a.id, a]));
  const unreplied = pending
    .map((p) => ({ mailbox: acc.get(p.gmailAccountId)?.emailAddress ?? "?", owner: acc.get(p.gmailAccountId) ? nameOf(acc.get(p.gmailAccountId)!.employee) : "?", count: p._count._all, oldestHours: p._min.receivedAt ? hoursSince(p._min.receivedAt, now) : 0 }))
    .sort((a, b) => b.count - a.count);

  const stuck = await openStuckForHr(companyId).catch(() => []);
  const lv = await leaveMap(companyId, today, today).catch(() => new Map());
  const people = await prisma.employee.findMany({ where: { id: { in: [...lv.keys()].map((k) => k.split("|")[0]) } }, select: { id: true, firstName: true, lastName: true } });
  const onLeave = [...lv.entries()].map(([k, v]) => `${nameOf(people.find((p) => p.id === k.split("|")[0]) ?? { firstName: "?", lastName: "" })} (${v.code})`);
  const health = await getMisHealth(companyId, now).catch(() => null);

  const data = {
    today,
    misDay,
    mis,
    unreplied: unreplied.slice(0, 15),
    unrepliedTotal: unreplied.reduce((n, u) => n + u.count, 0),
    stuck: stuck.map((s) => ({ name: s.name, task: s.task, days: s.days })),
    onLeave,
    problems: health?.problems.map((p) => p.title) ?? [],
  };

  const sec = (t: string, body: string) => `<div style="margin:18px 0 6px;font-size:15px;font-weight:700;color:#111827">${t}</div>${body}`;
  const li = (items: string[]) => (items.length ? `<ul style="margin:4px 0 0 18px;padding:0;font-size:13px;color:#374151">${items.map((i) => `<li>${i}</li>`).join("")}</ul>` : `<div style="font-size:13px;color:#6b7280">None.</div>`);
  const e = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;color:#111827">
<div style="font-size:20px;font-weight:700">Good morning — Farsight Group daily digest</div>
<div style="font-size:13px;color:#6b7280">${shortDate(today)}</div>
${data.problems.length ? sec("⚠ Needs attention", li(data.problems.map(e))) : ""}
${sec(`MIS — ${shortDate(misDay)}`, `<div style="font-size:14px"><b style="color:#166534">${mis.complete} complete</b> · <b style="color:#991b1b">${mis.incomplete} incomplete</b> · ${mis.leave} on leave${mis.notDecided ? ` · ${mis.notDecided} not decided yet` : ""}</div>${mis.red.length ? li(mis.red.map((n) => `${e(n)} — red circle`)) : ""}`)}
${sec(`Client mail unreplied for 24+ hours — ${data.unrepliedTotal}`, li(data.unreplied.map((u) => `${e(u.owner)} (${e(u.mailbox)}): <b>${u.count}</b>, oldest ${u.oldestHours} h`)))}
${sec(`Stuck tasks — ${data.stuck.length}`, li(data.stuck.map((s) => `${e(s.name)}: "${e(s.task)}" — ${s.days} working days`)))}
${sec(`On leave today — ${data.onLeave.length}`, li(data.onLeave.map(e)))}
<p style="font-size:12px;color:#6b7280;margin-top:18px">Sent by MailPilot.</p></div>`;
  const text = [
    `Farsight Group daily digest — ${shortDate(today)}`,
    ...(data.problems.length ? ["", "NEEDS ATTENTION:", ...data.problems] : []),
    "",
    `MIS ${shortDate(misDay)}: ${mis.complete} complete, ${mis.incomplete} incomplete, ${mis.leave} on leave${mis.notDecided ? `, ${mis.notDecided} not decided` : ""}`,
    ...mis.red.map((n) => `  ${n} — red circle`),
    "",
    `Client mail unreplied 24h+: ${data.unrepliedTotal}`,
    ...data.unreplied.map((u) => `  ${u.owner} (${u.mailbox}): ${u.count}, oldest ${u.oldestHours} h`),
    "",
    `Stuck tasks: ${data.stuck.length}`,
    ...data.stuck.map((s) => `  ${s.name}: "${s.task}" — ${s.days} days`),
    "",
    `On leave today: ${data.onLeave.join(", ") || "none"}`,
  ].join("\n");
  return { data, subject: `Daily digest ${shortDate(today)} — MIS ${mis.complete}/${mis.complete + mis.incomplete} complete, ${data.unrepliedTotal} mails unreplied`, html, text };
}

export async function sendCeoDigestTest(companyId: string) {
  const d = await buildCeoDigest(companyId);
  return sendTest(companyId, "CEO daily digest", d);
}

// ---------------------------------------------------------------------------
// 3 — Reply-time alerts
// ---------------------------------------------------------------------------

export async function replyAlerts(companyId: string, hours: number, now = new Date()) {
  const h = Math.min(Math.max(Math.floor(hours) || 24, 2), 24 * 14);
  const rows = await prisma.email.findMany({
    where: { ...AWAITING, gmailAccount: { companyId, isActive: true }, receivedAt: { lt: new Date(now.getTime() - h * 3600_000), gte: new Date(now.getTime() - 30 * 86400_000) } },
    select: {
      id: true,
      subject: true,
      fromAddress: true,
      fromName: true,
      receivedAt: true,
      gmailAccount: {
        select: {
          emailAddress: true,
          employee: { select: { firstName: true, lastName: true, department: { select: { name: true, manager: { select: { firstName: true, lastName: true, email: true, contactEmail: true } } } } } },
        },
      },
    },
    orderBy: { receivedAt: "asc" },
    take: 500,
  });
  const groups = new Map<string, { head: string; headEmail: string | null; department: string; mails: { owner: string; mailbox: string; from: string; subject: string; hours: number }[] }>();
  for (const r of rows) {
    const dep = r.gmailAccount.employee.department;
    const head = dep?.manager ? nameOf(dep.manager) : "No department head set";
    const key = `${dep?.name ?? "—"}|${head}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { head, headEmail: dep?.manager ? (parseEmailList(dep.manager.contactEmail)[0] ?? dep.manager.email) : null, department: dep?.name ?? "No department", mails: [] }));
    g.mails.push({ owner: nameOf(r.gmailAccount.employee), mailbox: r.gmailAccount.emailAddress, from: r.fromName || r.fromAddress, subject: r.subject ?? "(no subject)", hours: hoursSince(r.receivedAt, now) });
  }
  const list = [...groups.values()].sort((a, b) => b.mails.length - a.mails.length);
  return { hours: h, total: rows.length, groups: list };
}

export async function sendReplyAlertTest(companyId: string, hours: number) {
  const r = await replyAlerts(companyId, hours);
  const g = r.groups[0];
  if (!g) throw new LabError(404, `No client mail has been waiting more than ${r.hours} hours — nothing to alert.`);
  const body = tableEmail({
    heading: `${g.mails.length} client email${g.mails.length === 1 ? "" : "s"} unreplied for ${r.hours}+ hours — ${g.department}`,
    intro: `Dear ${g.head.split(" ")[0]}, these emails to your team have been waiting for a reply for more than ${r.hours} hours:`,
    columns: ["Mailbox", "From", "Subject", "Waiting"],
    rows: g.mails.slice(0, 30).map((m) => [`${m.owner} (${m.mailbox})`, m.from, m.subject.slice(0, 80), `${m.hours} h`]),
    footer: `In the live version this goes to ${g.head}${g.headEmail ? ` (${g.headEmail})` : ""}. Sent by MailPilot.`,
  });
  return sendTest(companyId, "Reply-time alert", { subject: `${g.mails.length} client emails unreplied for ${r.hours}+ hours — ${g.department}`, ...body });
}

// ---------------------------------------------------------------------------
// 4 — Second MIS reminder at 11:00 AM
// ---------------------------------------------------------------------------

function nudgeEmail(p: { name: string; date: string; deadlineText: string; status: string; blanks: string[] }) {
  const first = p.name.split(/\s+/)[0] || p.name;
  const day = shortDate(p.date);
  const subject = `Final reminder: MIS for ${day} — 1 hour left (deadline ${p.deadlineText})`;
  const body = tableEmail({
    heading: `Final reminder — 1 hour left`,
    intro: `Dear ${first}, your MIS for ${day} is still ${p.status === "MISSING" ? "not filled" : "incomplete"}. Please complete it before ${p.deadlineText}; after that it is recorded as a red circle.`,
    columns: p.blanks.length ? ["Still blank"] : [],
    rows: p.blanks.slice(0, 10).map((b) => [b]),
    footer: "Every 5 red circles = 1 day's salary; circles left over are carried to the next month. — MIS, Farsight Group",
  });
  return { subject, ...body };
}

export async function secondNudge(companyId: string, now = new Date()) {
  const { people, t } = await collectPeople(companyId, now, {});
  const due = people.filter((p) => needsWarning(p));
  const settings = await getEmailSettings(companyId);
  return {
    misDay: t.date,
    deadline: t.deadline.day,
    deadlineIsToday: t.deadlineIsToday,
    morningWarnTime: settings.warnTime,
    wouldGet: due.map((p) => ({ employeeId: p.employeeId, name: p.name, email: p.email, status: p.status, blanks: p.blanks.length })),
    preview: due[0] ? nudgeEmail(due[0]) : nudgeEmail({ name: "Example Person", date: t.date, deadlineText: `${shortDate(t.deadline.day)}, 12:00 PM`, status: "INCOMPLETE", blanks: ["Client margin file (cell M3)"] }),
  };
}

export async function sendNudgeTest(companyId: string) {
  const r = await secondNudge(companyId);
  return sendTest(companyId, "11:00 AM second reminder", r.preview);
}

// ---------------------------------------------------------------------------
// 5 — Employee "My Month"
// ---------------------------------------------------------------------------

export async function myMonth(companyId: string, employeeId: string, month?: string, now = new Date()) {
  const data = await getCircleMonth(companyId, month, { employeeId, now });
  const row = data.rows[0];
  if (!row) throw new LabError(404, "This person isn't on the Circle Report.");
  const days = data.days
    .filter((d) => d.date <= data.today)
    .map((d) => ({ date: d.date, dow: d.dow, isOff: d.isOff, offName: d.offName, code: row.cells[d.date]?.code ?? null, reason: row.cells[d.date]?.reason ?? null, pending: row.cells[d.date]?.pending ?? false }));
  const stuck = (await listStuck(companyId)).tasks.filter((t) => t.employeeId === employeeId && ["WRITTEN", "ON_FLAGS_SHEET", "WAITING", "PREVIEW"].includes(t.status));
  const count = (codes: string[]) => days.filter((d) => d.code && codes.includes(d.code)).length;
  return {
    name: row.name,
    month: data.month,
    title: data.title,
    summary: row.summary,
    counts: { complete: count(["NC"]), red: count(["CM"]), leave: count(["OL", "EL"]), absent: count(["A"]) },
    days,
    stuck: stuck.map((s) => ({ task: s.task, since: s.sinceDate, days: s.days, status: s.status })),
    codes: data.codes,
  };
}

// ---------------------------------------------------------------------------
// 6 — Monthly payroll export
// ---------------------------------------------------------------------------

export async function payroll(companyId: string, month?: string) {
  const data = await getCircleMonth(companyId, month);
  const dates = data.days.map((d) => d.date);
  const rows: PayrollRow[] = data.rows.filter((r) => r.hasMis).map((r) => payrollRow(r.name, dates.map((d) => r.cells[d]?.code ?? null), r.summary));
  return { month: data.month, title: data.title, final: !data.status || (data.status as unknown as { final?: boolean }).final !== false, rows, totals: data.totals };
}

export async function payrollXlsx(companyId: string, month?: string): Promise<{ name: string; file: Buffer }> {
  const p = await payroll(companyId, month);
  const label = new Date(`${p.month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const file = buildXlsx({
    name: "Payroll",
    styles: [{ bold: true, fill: "1F3A5F", color: "FFFFFF", border: true }, { border: true }, { border: true, bold: true, color: "B91C1C" }, { bold: true, size: 13 }],
    rows: [
      [{ v: `MIS deductions for payroll — ${label} (TEST EXPORT from MailPilot Testing Lab)`, s: 3 }],
      [],
      ["Name", "Red circles", "Salary days to deduct", "Complete days", "Planned leave", "Emergency leave", "Absent"].map((v) => ({ v, s: 0 })),
      ...p.rows.map((r) => [
        { v: r.name, s: 1 },
        { v: r.redCircles, s: 1 },
        { v: r.deductionDays, s: r.deductionDays ? 2 : 1 },
        { v: r.complete, s: 1 },
        { v: r.plannedLeave, s: 1 },
        { v: r.emergencyLeave, s: 1 },
        { v: r.absent, s: 1 },
      ]),
      [],
      ["Rule: every 5 red circles = 1 day's salary; circles left over are carried to the next month. HR corrections on the Circle Report are included."],
    ],
    colWidths: [28, 13, 22, 15, 15, 17, 10],
    freeze: { row: 3, col: 1 },
  });
  return { name: `MIS PAYROLL ${p.month} (TEST).xlsx`, file };
}

// ---------------------------------------------------------------------------
// 7 — Same-as-yesterday check
// ---------------------------------------------------------------------------

export async function copiedCheck(companyId: string, opts: { employeeId?: string; date?: string } = {}, now = new Date()) {
  const sources = await prisma.misSource.findMany({
    where: { companyId, ...(opts.employeeId ? { employeeId: opts.employeeId } : {}), employee: { status: { not: "SUSPENDED" }, misWeeklySince: null } },
    include: { employee: { select: { firstName: true, lastName: true, misSaturdaysOff: true } } },
  });
  if (!sources.length) throw new LabError(404, "No MIS files to check.");
  const token = await getMisAccessToken(companyId);
  const cal = await getWorkCalendar(companyId);
  const results: { name: string; file: string; error: string | null; result: ReturnType<typeof sameAsYesterday> | null }[] = [];
  const queue = [...sources];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      const pcal = forPerson(cal, s.employee);
      const date = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : misFocusDates(now, pcal).yesterday;
      const prev = previousWorkingDay(date, pcal);
      const base = { name: nameOf(s.employee), file: s.fileName ?? s.label };
      if (!s.driveId || !s.itemId) {
        results.push({ ...base, error: "File link not resolved yet.", result: null });
        continue;
      }
      try {
        const sheets = await readWorkbook(token, s.driveId, s.itemId, [date, prev], s.sheetName);
        results.push({ ...base, error: null, result: sameAsYesterday(sheets, date, prev, { sheetName: s.sheetName, dateColumn: s.dateColumn }) });
      } catch (e) {
        results.push({ ...base, error: e instanceof Error ? e.message : String(e), result: null });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  results.sort((a, b) => (b.result?.pct ?? -1) - (a.result?.pct ?? -1));
  return { results };
}

// ---------------------------------------------------------------------------
// 8 — Mailbox reconnect alert
// ---------------------------------------------------------------------------

export async function mailboxes(companyId: string, now = new Date()) {
  const accounts = await prisma.gmailAccount.findMany({
    where: { companyId, isActive: true },
    select: { emailAddress: true, provider: true, status: true, lastError: true, lastErrorAt: true, lastSyncedAt: true, employee: { select: { firstName: true, lastName: true, status: true } } },
    orderBy: { emailAddress: "asc" },
  });
  const rows = accounts
    .filter((a) => a.employee.status !== "SUSPENDED")
    .map((a) => {
      const staleHours = a.lastSyncedAt ? hoursSince(a.lastSyncedAt, now) : null;
      const problem = a.status !== "CONNECTED" ? (a.lastError ?? `Status: ${a.status}`) : staleHours === null ? "Never synced." : staleHours >= 6 ? `No new mail synced for ${staleHours} hours.` : null;
      return { mailbox: a.emailAddress, provider: a.provider, owner: nameOf(a.employee), status: a.status, lastSyncedAt: a.lastSyncedAt?.toISOString() ?? null, problem };
    });
  const health = await getMisHealth(companyId, now).catch(() => null);
  const mis = health?.problems.filter((p) => p.id === "CONNECTION" || p.id === "FILES" || p.id === "EMAIL_FAILING") ?? [];
  return { rows, problems: rows.filter((r) => r.problem), misAccount: health?.account ?? null, misProblems: mis };
}

export async function sendMailboxAlertTest(companyId: string) {
  const m = await mailboxes(companyId);
  const items = [...m.misProblems.map((p) => [`MIS account ${m.misAccount ?? ""}`, p.title, p.action]), ...m.problems.map((p) => [`${p.owner} (${p.mailbox})`, p.problem!, "Employee app → Connect mail account again with the current password."])];
  const body = tableEmail({
    heading: items.length ? `${items.length} mail connection${items.length === 1 ? "" : "s"} need attention` : "All mail connections are working",
    intro: items.length ? "MailPilot can't read or send mail for these until someone reconnects them:" : "Every mailbox synced in the last 6 hours and the MIS account is fine.",
    columns: items.length ? ["Account", "Problem", "Fix"] : [],
    rows: items,
    footer: "In the live version this goes to the admins as soon as a connection breaks. Sent by MailPilot.",
  });
  return sendTest(companyId, "Mailbox reconnect alert", { subject: items.length ? `Action needed: ${items.length} mail connection(s) broken` : "Mail connections OK", ...body });
}

// ---------------------------------------------------------------------------
// 9 — 2027 holidays (draft only — the live calendar is not changed)
// ---------------------------------------------------------------------------

export async function holidays2027(companyId: string) {
  const saved = await getState<{ text?: string; savedAt?: string } | null>(companyId, "holidays2027", null);
  const text = saved?.text ?? TENTATIVE_NSE_2027.map((h) => `${h.date} ${h.name}`).join("\n");
  const { entries, bad } = parseHolidayLines(text);
  const d = describeHolidays(entries.filter((e) => e.date.startsWith("2027")));
  const live = await prisma.misHoliday.findMany({ where: { companyId, date: { gte: new Date("2027-01-01T00:00:00Z"), lt: new Date("2028-01-01T00:00:00Z") } }, select: { date: true, name: true, isOff: true } });
  return {
    text,
    savedAt: saved?.savedAt ?? null,
    isTentative: !saved?.text,
    bad,
    notIn2027: entries.filter((e) => !e.date.startsWith("2027")).map((e) => e.date),
    ...d,
    liveCount: live.length,
    source: "Tentative list (brokers, 24 Nov 2026). NSE publishes the official 2027 circular around mid-December — check nseindia.com and correct the draft.",
  };
}

export async function saveHolidays2027(companyId: string, actorId: string, text: string) {
  if (text.length > 10_000) throw new LabError(400, "Too long.");
  const { bad } = parseHolidayLines(text);
  if (bad.length) throw new LabError(400, `Couldn't read ${bad.length} line(s): ${bad.slice(0, 3).join(" · ")}. Use "2027-01-26 Republic Day" or "26/01/2027 Republic Day".`);
  await setState(companyId, "holidays2027", { text, savedAt: new Date().toISOString() }, actorId);
  return holidays2027(companyId);
}
