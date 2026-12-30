/**
 * The month's payroll Excel, emailed to management on the last working day of
 * every month at a set time (IST). Off until an admin switches it on with the
 * addresses. Sent from the same Microsoft 365 account as the MIS emails, and
 * logged in MisEmailLog (kind PAYROLL).
 */
import { randomUUID } from "crypto";
import { prisma } from "../lib/db";
import { deliver, esc, getEmailSettings, isEmail, parseEmailList, senderStatus } from "./misEmail";
import { salaryXlsx, SalaryError } from "./salary";
import { addDaysTo, deadlineClock, getWorkCalendar, isWorkingDay, previousWorkingDay, type WorkCalendar } from "./workCalendar";
import { businessDateString } from "./msiService";
import { daysInMonth, previousMonth } from "./payrollRules";

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** How long after the set time it may still go out (e.g. the server was asleep). */
const LATE_MS = 3 * 86400_000;
/** After a failed try, wait this long before the next one. */
const RETRY_MS = 60 * 60_000;

export function lastWorkingDay(month: string, cal: WorkCalendar): string {
  const end = `${month}-${daysInMonth(month)}`;
  return isWorkingDay(end, cal) ? end : previousWorkingDay(end, cal);
}
/** The office works on Indian time, which has no daylight saving. */
export const sendMoment = (month: string, time: string, cal: WorkCalendar) => new Date(`${lastWorkingDay(month, cal)}T${time}:00+05:30`);

/** The month whose sheet should go out now, if any. */
export function dueMonth(s: { enabledAt: Date | null; sendTime: string; lastMonth: string | null; lastTryAt: Date | null }, cal: WorkCalendar, now: Date): string | null {
  if (!s.enabledAt || (s.lastTryAt && now.getTime() - s.lastTryAt.getTime() < RETRY_MS)) return null;
  const current = businessDateString(now).slice(0, 7);
  for (const month of [previousMonth(current), current]) {
    if (s.lastMonth && s.lastMonth >= month) continue;
    const at = sendMoment(month, s.sendTime, cal);
    // Switching it on never sends a month that was already due before.
    if (now >= at && now.getTime() - at.getTime() < LATE_MS && s.enabledAt <= at) return month;
  }
  return null;
}

export async function getPayrollEmail(companyId: string, now = new Date()) {
  const [s, mis, cal, sender] = await Promise.all([prisma.payrollEmail.findUnique({ where: { companyId } }), getEmailSettings(companyId), getWorkCalendar(companyId), senderStatus(companyId)]);
  const sendTime = s?.sendTime ?? "19:00";
  const current = businessDateString(now).slice(0, 7);
  const next = [current, `${addDaysTo(`${current}-${daysInMonth(current)}`, 1)}`.slice(0, 7)].find((m) => sendMoment(m, sendTime, cal) > now && s?.lastMonth !== m)!;
  return {
    enabled: !!s?.enabledAt,
    // Until it is saved: the people who already get the MIS summary.
    emails: s?.emails ?? mis.hrEmails ?? "",
    saved: !!s,
    sendTime,
    nextDate: lastWorkingDay(next, cal),
    lastMonth: s?.lastMonth ?? null,
    lastSentAt: s?.lastSentAt?.toISOString() ?? null,
    lastError: s?.lastError ?? null,
    from: sender.from,
    problem: sender.canSend ? null : sender.problem,
  };
}

function checkList(raw: string): string[] {
  const list = parseEmailList(raw);
  const bad = list.filter((e) => !isEmail(e));
  if (bad.length) throw new SalaryError(400, `Not an email address: ${bad.join(", ")}`);
  if (!list.length) throw new SalaryError(400, "Type at least one email address.");
  return list;
}

export async function savePayrollEmail(companyId: string, actorId: string, input: { enabled: boolean; emails: string; sendTime: string }, now = new Date()) {
  if (!TIME.test(input.sendTime)) throw new SalaryError(400, "Choose the time.");
  const emails = checkList(input.emails).join(", ");
  const had = await prisma.payrollEmail.findUnique({ where: { companyId } });
  const data = { emails, sendTime: input.sendTime, enabledAt: input.enabled ? (had?.enabledAt ?? now) : null, lastTryAt: null, lastError: null };
  await prisma.payrollEmail.upsert({ where: { companyId }, update: data, create: { companyId, ...data } });
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "PAYROLL_EMAIL_CHANGED", metadata: { enabled: input.enabled, emails, sendTime: input.sendTime } } });
}

type Sheet = Awaited<ReturnType<typeof salaryXlsx>>;

export function buildPayrollEmail(s: Sheet["salary"]) {
  const rs = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const subject = `Salary sheet — ${s.title}`;
  const facts: [string, string][] = [
    ["Salary period", `${day(s.period.from)} to ${day(s.period.to)}`],
    ["People", String(s.totals.people)],
    ["Total monthly salary", rs(s.totals.salary)],
    ["Unpaid leave (days cut)", String(s.totals.daysCut)],
    ["Amount cut", rs(s.totals.cutAmount)],
    ["NPS + advance", rs(s.totals.nps + s.totals.advance)],
    ["Actual salary to pay", rs(s.totals.net)],
  ];
  const names = (f: (r: (typeof s.rows)[number]) => boolean) => s.rows.filter(f).map((r) => r.name).join(", ");
  const unset = names((r) => r.salary === null && !r.contract);
  const check = names((r) => r.toCheck > 0);
  const notes = [
    !s.misStatus.final && `MIS of the last working day can be filled until ${deadlineClock()} on the next working day, so MIS cuts can still change.`,
    s.missingReports.length > 0 && `No Intimation Report for: ${s.missingReports.map(day).join(", ")}. Nothing is cut for these days.`,
    check && `Attendance still to be checked: ${check}.`,
    unset && `Salary not entered: ${unset}.`,
  ].filter((x): x is string => !!x);
  const text = [`The salary sheet for ${s.title} is attached.`, "", ...facts.map(([a, b]) => `${a}: ${b}`), ...(notes.length ? ["", "Please note:", ...notes.map((n) => `- ${n}`)] : [])].join("\n");
  const html = `<!doctype html><html><body style="margin:0;background:#f6f7f9;font-family:Segoe UI,Arial,sans-serif;color:#374151">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:20px 0"><tr><td align="center">
    <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;padding:24px;font-size:14px;line-height:1.55">
      <tr><td style="font-size:18px;font-weight:700;color:#111827;padding-bottom:10px">${esc(subject)}</td></tr>
      <tr><td style="padding-bottom:12px">The salary sheet for ${esc(s.title)} is attached as an Excel file.</td></tr>
      <tr><td><table role="presentation" cellspacing="0" cellpadding="0" style="font-size:14px">${facts
        .map(([a, b], i) => `<tr><td style="padding:4px 24px 4px 0;color:#6b7280">${esc(a)}</td><td style="padding:4px 0;font-weight:${i === facts.length - 1 ? 700 : 500};color:${i === facts.length - 1 ? "#166534" : "#111827"}">${esc(b)}</td></tr>`)
        .join("")}</table></td></tr>
      ${notes.length ? `<tr><td style="padding-top:16px"><b>Please note</b><ul style="margin:6px 0 0;padding-left:18px">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></td></tr>` : ""}
    </table>
  </td></tr></table></body></html>`;
  return { subject, html, text };
}

/** Makes the month's Excel and emails it. */
export async function sendPayrollEmail(companyId: string, month: string, to: string[], trigger: "SCHEDULE" | "MANUAL") {
  const sender = await senderStatus(companyId);
  if (!sender.canSend) throw new SalaryError(409, sender.problem ?? "Email sending isn't set up.");
  const sheet = await salaryXlsx(companyId, month);
  const mail = buildPayrollEmail(sheet.salary);
  const log = (status: "SENT" | "FAILED", error?: string) =>
    prisma.misEmailLog
      .create({ data: { companyId, runId: randomUUID(), runDate: businessDateString(), trigger, kind: "PAYROLL", employeeId: null, toEmail: to.join(", "), subject: mail.subject, status, error: error?.slice(0, 1000) ?? null } })
      .catch(() => undefined);
  try {
    await deliver(companyId, { to, ...mail, attachments: [{ name: sheet.name, content: sheet.file }] });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await log("FAILED", msg);
    throw new SalaryError(502, msg);
  }
  await log("SENT");
}

/** "Send now": the shown month to the saved addresses. Doesn't replace the month-end email. */
export async function sendPayrollEmailNow(companyId: string, actorId: string, month: string) {
  const s = await prisma.payrollEmail.findUnique({ where: { companyId } });
  if (!s) throw new SalaryError(400, "Save the email addresses first.");
  const to = checkList(s.emails);
  await sendPayrollEmail(companyId, month, to, "MANUAL");
  await prisma.auditLog.create({ data: { companyId, employeeId: actorId, action: "PAYROLL_EMAIL_SENT", metadata: { month, to } } });
  return { to };
}

/** Called every 5 minutes by the scheduler. */
export async function runDuePayrollEmails(now = new Date()) {
  for (const s of await prisma.payrollEmail.findMany({ where: { enabledAt: { not: null } } })) {
    const month = dueMonth(s, await getWorkCalendar(s.companyId), now);
    if (!month) continue;
    // Claimed first, so two servers (or two ticks) never send it twice.
    const claim = await prisma.payrollEmail.updateMany({ where: { id: s.id, lastMonth: s.lastMonth }, data: { lastMonth: month, lastTryAt: now } });
    if (!claim.count) continue;
    try {
      await sendPayrollEmail(s.companyId, month, checkList(s.emails), "SCHEDULE");
      await prisma.payrollEmail.update({ where: { id: s.id }, data: { lastSentAt: new Date(), lastError: null, lastTryAt: null } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[Payroll email] failed:", msg);
      // Give the month back: tried again in an hour.
      await prisma.payrollEmail.update({ where: { id: s.id }, data: { lastMonth: s.lastMonth, lastError: msg.slice(0, 1000) } });
    }
  }
}
