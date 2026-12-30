/**
 * MIS emails — two emails on every working day, about the LAST WORKING DAY's
 * MIS (deadline: 12:00 PM on the next working day, MIS_DEADLINE_TIME):
 *
 *   1. WARNING (default 9:30 AM) — only to people whose MIS for that day is
 *      not submitted or incomplete: "complete it by 12:00 PM, or a red circle
 *      is marked", with the blank cells listed.
 *   2. RESULT (at the deadline, 12:00 PM) — to everyone, after re-reading the
 *      files and locking the day: red circle marked (not submitted), yellow
 *      (incomplete — no circle) or green (submitted — no circle), plus the
 *      month's red circles and salary deduction. HR gets one summary table.
 *
 * Nothing is sent on days off: the deadline only falls on working days.
 *
 * Sending is free:
 *   - "graph" (default): Microsoft Graph sendMail from the Microsoft 365
 *     account MailPilot already uses for the MIS files (contactus@…). Needs the
 *     Mail.Send permission ("Allow sending"). A copy of every email stays in
 *     that mailbox's Sent Items.
 *   - "brevo": Brevo's free HTTP API (300 emails/day), MIS_EMAIL_DRIVER=brevo,
 *     BREVO_API_KEY, MIS_EMAIL_FROM.
 *   - "console": only writes to the server log (testing).
 * Render's free plan blocks SMTP ports, so plain SMTP is not an option there.
 *
 * Triggers (safe together — each email goes out once per day):
 *   - the backend's own scheduler (checks every 5 minutes);
 *   - optional outside timer (cron-job.org) calling
 *     /api/mis/email/cron/<token>?type=warn|result at the right times.
 */
import crypto from "node:crypto";
import { prisma } from "../lib/db";
import { Prisma } from "../generated/prisma/client";
import { MisGraphError, getMisAccessToken, scopesAllowMail, sendGraphMail } from "./misMicrosoft";
import { COMPLETE_PERCENT, boxesNeeded, percentOf } from "./misSheet";
import { getMisStatusForDate, matchExistingStaff, misFocusDates, runMisChecks, type MisEmployeeDay } from "./misService";
import { CIRCLES_PER_DEDUCTION, getCircleMonth, recordAutoMarks, redCircleEntries, type CircleCell } from "./misCircle";
import { deadlineFor, fmtWhen } from "./misEvidence";
import { businessDateString, getMsiTimezone } from "./msiService";
import { addDaysTo, deadlineClock, forPerson, getWorkCalendar, saturdaysOffSet, shortDate } from "./workCalendar";

export class MisEmailError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type EmailTrigger = "SCHEDULE" | "CRON" | "MANUAL" | "TEST";
export type EmailKind = "WARN" | "RESULT";

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
export const isEmail = (s: string) => EMAIL_RE.test(s.trim());
const SEND_GAP_MS = Number(process.env.MIS_EMAIL_GAP_MS ?? 2500); // Exchange allows 30 messages a minute
/** How late the backend's own timer may still send (e.g. the server was asleep). */
const WARN_WINDOW_MIN = 90;
const RESULT_WINDOW_MIN = 180;

export const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getEmailSettings(companyId: string) {
  const existing = await prisma.misEmailSettings.findUnique({ where: { companyId } });
  if (existing) return existing;
  return prisma.misEmailSettings.upsert({
    where: { companyId },
    create: { companyId, cronToken: crypto.randomBytes(24).toString("hex") },
    update: {},
  });
}

export interface EmailSettingsInput {
  enabled?: boolean;
  warnEnabled?: boolean;
  warnTime?: string;
  resultEnabled?: boolean;
  audience?: "ALL" | "ISSUES";
  skipOffDays?: boolean;
  hrSummary?: boolean;
  hrEmails?: string | null;
  subject?: string | null;
  intro?: string | null;
  footer?: string | null;
}

export function parseEmailList(raw: string | null | undefined): string[] {
  return [
    ...new Set(
      (raw ?? "")
        .split(/[,;\s]+/)
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

export async function updateEmailSettings(companyId: string, actorId: string, input: EmailSettingsInput) {
  await getEmailSettings(companyId);
  if (input.warnTime !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.warnTime)) throw new MisEmailError(400, "Warning time must be HH:mm, e.g. 09:30.");
  if (input.audience !== undefined && !["ALL", "ISSUES"].includes(input.audience)) throw new MisEmailError(400, "Unknown audience.");
  let hrEmails: string | null | undefined = undefined;
  if (input.hrEmails !== undefined) {
    const list = parseEmailList(input.hrEmails);
    const bad = list.filter((e) => !isEmail(e));
    if (bad.length) throw new MisEmailError(400, `Not an email address: ${bad.join(", ")}`);
    hrEmails = list.join(", ") || null;
  }
  const clean = (v: string | null | undefined, max: number) => (v === undefined ? undefined : v?.trim() ? v.trim().slice(0, max) : null);
  return prisma.misEmailSettings.update({
    where: { companyId },
    data: {
      enabled: input.enabled,
      warnEnabled: input.warnEnabled,
      warnTime: input.warnTime,
      resultEnabled: input.resultEnabled,
      audience: input.audience,
      skipOffDays: input.skipOffDays,
      hrSummary: input.hrSummary,
      hrEmails,
      subject: clean(input.subject, 150),
      intro: clean(input.intro, 2000),
      footer: clean(input.footer, 1000),
      updatedById: actorId,
    },
  });
}

export async function rotateCronToken(companyId: string) {
  await getEmailSettings(companyId);
  return prisma.misEmailSettings.update({ where: { companyId }, data: { cronToken: crypto.randomBytes(24).toString("hex") } });
}

// ---------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------

const driver = () => (process.env.MIS_EMAIL_DRIVER ?? "graph").toLowerCase();

export interface SenderStatus {
  driver: string;
  from: string | null;
  canSend: boolean;
  problem: string | null;
  /** Reconnecting the Microsoft account would fix it. */
  needsReconnect: boolean;
}

export async function senderStatus(companyId: string): Promise<SenderStatus> {
  const d = driver();
  if (d === "console") return { driver: d, from: "server log", canSend: true, problem: "Test mode — emails are only written to the server log (MIS_EMAIL_DRIVER=console).", needsReconnect: false };
  if (d === "brevo") {
    const from = process.env.MIS_EMAIL_FROM ?? null;
    const ok = !!process.env.BREVO_API_KEY && !!from;
    return { driver: d, from, canSend: ok, problem: ok ? null : "Set BREVO_API_KEY and MIS_EMAIL_FROM on the server.", needsReconnect: false };
  }
  const conn = await prisma.misConnection.findUnique({ where: { companyId } });
  if (!conn) return { driver: "graph", from: null, canSend: false, problem: "Connect the Microsoft 365 account first (Employees → MIS staff).", needsReconnect: true };
  if (conn.status === "NEEDS_RECONNECT")
    return { driver: "graph", from: conn.accountEmail, canSend: false, problem: `Microsoft access for ${conn.accountEmail} expired — connect it again.`, needsReconnect: true };
  if (!scopesAllowMail(conn.scopes))
    return {
      driver: "graph",
      from: conn.accountEmail,
      canSend: false,
      problem: `${conn.accountEmail} can read the MIS files but isn't allowed to send email yet. Click "Allow sending" and sign in once more as ${conn.accountEmail}.`,
      needsReconnect: true,
    };
  return { driver: "graph", from: conn.accountEmail, canSend: true, problem: null, needsReconnect: false };
}

export interface OutMail {
  to: string[];
  cc?: string[];
  subject: string;
  html: string;
  text: string;
  attachments?: { name: string; content: Buffer }[];
}

export async function deliver(companyId: string, msg: OutMail): Promise<void> {
  const d = driver();
  if (d === "console") {
    console.log(`[MIS email:console] To: ${msg.to.join(", ")} | Subject: ${msg.subject}${msg.attachments?.map((a) => ` | Attached: ${a.name} (${a.content.length} bytes)`).join("") ?? ""}\n${msg.text}`);
    return;
  }
  if (d === "brevo") {
    const from = process.env.MIS_EMAIL_FROM ?? "";
    const m = /^(.*)<(.+)>$/.exec(from.trim());
    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY ?? "", "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: m ? { name: m[1].trim().replace(/^"|"$/g, ""), email: m[2].trim() } : { email: from.trim() },
        to: msg.to.map((email) => ({ email })),
        ...(msg.cc?.length ? { cc: msg.cc.map((email) => ({ email })) } : {}),
        subject: msg.subject,
        htmlContent: msg.html,
        textContent: msg.text,
        ...(msg.attachments?.length ? { attachment: msg.attachments.map((a) => ({ name: a.name, content: a.content.toString("base64") })) } : {}),
      }),
    });
    if (!res.ok) throw new MisEmailError(res.status, `Brevo couldn't send the email: ${(await res.text()).slice(0, 300)}`);
    return;
  }
  const token = await getMisAccessToken(companyId);
  await sendGraphMail(token, msg);
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

export interface Recipient {
  employeeId: string;
  name: string;
  username: string;
  email: string | null;
  /** Where the address came from. */
  emailSource: "CONTACT" | "LOGIN" | null;
  hasMis: boolean;
}

/** Everyone on the Circle Report (MIS staff + anyone with an MIS file), with the address their MIS email goes to. */
export async function listRecipients(companyId: string): Promise<Recipient[]> {
  const people = await prisma.employee.findMany({
    where: {
      companyId,
      misExempt: false, // taken off MIS
      status: { not: "SUSPENDED" }, // people who left (suspended) get no MIS emails
      OR: [{ NOT: { email: { contains: "@" } } }, { misSources: { some: {} } }],
    },
    select: { id: true, firstName: true, lastName: true, email: true, contactEmail: true, _count: { select: { misSources: true } } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
  });
  return people.map((p) => {
    const login = p.email.includes("@") ? p.email : null;
    return {
      employeeId: p.id,
      name: `${p.firstName} ${p.lastName}`.trim(),
      username: p.email.toUpperCase(),
      email: p.contactEmail ?? login,
      emailSource: p.contactEmail ? "CONTACT" : login ? "LOGIN" : null,
      hasMis: p._count.misSources > 0,
    };
  });
}

/** "a@x.com, b@y.com" -> the cleaned list to store (one person can have several addresses). */
export function cleanAddressList(raw: string | null | undefined): { value: string | null; bad: string[] } {
  const list = parseEmailList(raw);
  const bad = list.filter((e) => !isEmail(e));
  return { value: list.length ? list.join(", ") : null, bad };
}

export async function setRecipientEmail(companyId: string, employeeId: string, email: string | null) {
  const { value, bad } = cleanAddressList(email);
  if (bad.length) throw new MisEmailError(400, `Not an email address: ${bad.join(", ")}`);
  const { count } = await prisma.employee.updateMany({ where: { id: employeeId, companyId }, data: { contactEmail: value } });
  if (!count) throw new MisEmailError(404, "Person not found.");
}

/** Edit distance, for names typed slightly differently ("Deepskhikha" ~ "Deepshikha"). */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The one person a pasted name means: login, full name, first name, or a first name with a small typo. Null when unsure. */
export function matchPersonByName<T extends { name: string; email: string }>(staff: T[], raw: string): T | null {
  const name = raw.trim();
  const lower = name.toLowerCase();
  const word = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
  const firstOf = (s: string) => word(s.trim().split(/\s+/)[0] ?? "");
  // One person may be in the list under several names (aliases).
  const idOf = (p: T) => (p as { employeeId?: string }).employeeId ?? p;
  const one = (list: T[]) => (new Set(list.map(idOf)).size === 1 ? list[0] : null);
  const surname = (s: string) => word(s.trim().split(/\s+/).slice(1).join(""));
  // Two different surnames = two different people, however alike the first names are.
  const surnamesFit = (x: string, y: string) => {
    const [a, b] = [surname(x), surname(y)];
    return !a || !b || a.startsWith(b) || b.startsWith(a) || editDistance(a, b) <= 2;
  };
  return (
    matchExistingStaff(staff, name) ??
    staff.find((p) => p.name.toLowerCase() === lower) ??
    one(staff.filter((p) => firstOf(p.name) === firstOf(name) || word(p.email) === firstOf(name))) ??
    one(
      staff.filter((p) => {
        const a = firstOf(name);
        const b = firstOf(p.name);
        const shorter = Math.min(a.length, b.length);
        // Short names differ by a letter or two between different people (e.g. "Ravina" / "Rabina"): allow one slip, two only in long names.
        const slips = Math.max(a.length, b.length) >= 8 && shorter >= 5 ? 2 : shorter >= 4 ? 1 : 0;
        return slips > 0 && editDistance(a, b) <= slips && surnamesFit(name, p.name);
      }),
    ) ??
    // Same first name, surname spelt differently: "Manoj Goel" → Manoj Goyal (not Manoj Kapoor).
    one(
      staff.filter((p) => {
        const [pf, ...pr] = p.name.trim().split(/\s+/);
        const [nf, ...nr] = name.split(/\s+/);
        const ps = word(pr.join(""));
        const ns = word(nr.join(""));
        return word(pf) === word(nf ?? "") && ps.length >= 3 && ns.length >= 3 && editDistance(ps, ns) <= 2;
      }),
    ) ??
    // Whole name with one slip: "Jogi Xavier" → Joji Xavier.
    one(staff.filter((p) => word(name).length >= 8 && editDistance(word(name), word(p.name)) <= 1)) ??
    // Only the surname: "Mr. Fernandes Ji" → the one Fernandes.
    one(staff.filter((p) => !/\s/.test(name) && word(name).length >= 4 && /\s/.test(p.name.trim()) && word(p.name.trim().split(/\s+/).pop() ?? "") === word(name)))
  );
}

/** Pasted "Name <tab> email" rows -> contact emails, matched by login or name. */
export async function bulkSetEmails(companyId: string, rows: { name: string; email: string }[]) {
  const people = await listRecipients(companyId);
  const staff = people.map((p) => ({ ...p, email: p.username.toLowerCase() }));
  const updated: { name: string; matched: string; email: string }[] = [];
  const notFound: string[] = [];
  const invalid: string[] = [];
  for (const r of rows) {
    const name = r.name.trim();
    const { value: email, bad } = cleanAddressList(r.email);
    if (!name) continue;
    if (!email || bad.length) {
      invalid.push(`${name}: ${bad.join(", ") || r.email}`);
      continue;
    }
    const hit = matchPersonByName(staff, name);
    if (!hit) {
      notFound.push(name);
      continue;
    }
    await prisma.employee.update({ where: { id: hit.employeeId }, data: { contactEmail: email } });
    updated.push({ name, matched: hit.name, email });
  }
  return { updated, notFound, invalid };
}

// ---------------------------------------------------------------------------
// Content
// ---------------------------------------------------------------------------

/** One person's MIS for the day the emails are about. */
export interface PersonData {
  employeeId: string;
  name: string;
  email: string | null;
  hasMis: boolean;
  /** The MIS day ("YYYY-MM-DD") and its label ("Yesterday" / "Last working day"). */
  date: string;
  label: string;
  /** "Mon 5 Oct, 12:00 PM" */
  deadlineText: string;
  /** Live status from the file (warning). */
  status: string;
  blanks: string[];
  note: string | null;
  /** Circle Report cell (result): CM / IN / NC / OL / … */
  code: string | null;
  manual: boolean;
  /** On approved leave that day (leave form / added in MailPilot). */
  leave?: boolean;
  reason: string | null;
  circles: number;
  pendingCircles: number;
  deductionDays: number;
  untilNext: number;
  circleDates: string[];
  monthLabel: string;
}

const fill = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);

interface Look {
  label: string;
  color: string;
  bg: string;
}
// Only two outcomes: Complete (green circle) or Incomplete (red circle).
const RED: Look = { label: "Incomplete — red circle", color: "#991b1b", bg: "#fee2e2" };
const AMBER: Look = { label: "Incomplete", color: "#92400e", bg: "#fef3c7" };
const GREEN: Look = { label: "Complete — green circle", color: "#166534", bg: "#dcfce7" };

/** "39 of 50 boxes filled (78%)" in a check note -> numbers. */
export function boxShare(text: string | null | undefined): { filled: number; boxes: number; pct: number; needed: number } | null {
  const m = /(\d+) of (\d+) boxes filled/.exec(text ?? "");
  if (!m) return null;
  const filled = Number(m[1]);
  const boxes = Number(m[2]);
  return { filled, boxes, pct: percentOf(filled, boxes), needed: boxesNeeded(boxes) };
}

/** "Copied from 16-10-2026" in a check note -> "Fri 16 Oct". */
function copiedFrom(text: string | null | undefined): string | null {
  const m = /Copied from (\d\d)-(\d\d)-(\d{4})/.exec(text ?? "");
  return m ? shortDate(`${m[3]}-${m[2]}-${m[1]}`) : null;
}

/** The likely reason, in plain words, for the 9:30 alert (what the file shows right now). */
export function alertReason(p: Pick<PersonData, "status" | "note" | "date">): string {
  const day = shortDate(p.date);
  const copy = copiedFrom(p.note);
  if (copy) return `Your entries for ${day} are identical to ${copy} and count as not filled.`;
  const share = boxShare(p.note);
  if (share && p.status === "INCOMPLETE") return `Your MIS for ${day} is ${share.pct}% complete (${share.filled} of ${share.boxes}); at least ${COMPLETE_PERCENT}% is required.`;
  if (/No entry dated|no column/i.test(p.note ?? "")) return `No entry for ${day} was found in your MIS file.`;
  if (/all \d+ boxes are blank|Not filled/i.test(p.note ?? "")) return `Your MIS for ${day} has not been filled.`;
  return `Your MIS for ${day} has not been filled.`;
}

/** Why a red circle was marked, in 1–2 plain lines. */
export function circleReason(p: Pick<PersonData, "reason" | "note" | "date" | "deadlineText" | "manual">): string {
  const day = shortDate(p.date);
  if (p.manual) return p.reason ? `Marked by HR: ${p.reason.replace(/\.$/, "")}.` : "Marked by HR.";
  const text = `${p.reason ?? ""} ${p.note ?? ""}`;
  const copy = copiedFrom(text);
  if (copy) return `Your entries for ${day} were exactly the same as on ${copy} (copied), so the day counts as not filled.`;
  const share = boxShare(p.reason) ?? boxShare(p.note);
  if (share && share.filled > 0) return `Only ${share.filled} of ${share.boxes} boxes were filled (${share.pct}%) by ${p.deadlineText}. At least ${COMPLETE_PERCENT}% (${share.needed} boxes) is needed.`;
  if (/No entry dated|no column/i.test(text)) return `There was no column for ${day} in your MIS file by ${p.deadlineText}.`;
  return `Your MIS for ${day} was not filled by ${p.deadlineText}.`;
}

function layout(opts: {
  heading: string;
  first: string;
  intro: string;
  title: string;
  look: Look;
  lines: string[];
  footer: string | null;
  from: string | null;
}): string {
  const p = (t: string) =>
    t.startsWith("• ")
      ? `<div style="font-size:13px;color:#374151;margin-top:3px;padding-left:10px">${esc(t)}</div>`
      : `<div style="font-size:13px;color:#374151;margin-top:8px">${esc(t)}</div>`;
  return `<!doctype html><html><body style="margin:0;background:#f6f7f9;font-family:Segoe UI,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f7f9;padding:20px 0">
    <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;padding:22px">
        <tr><td style="font-size:18px;font-weight:700;color:#111827;padding-bottom:4px">${esc(opts.heading)}</td></tr>
        <tr><td style="font-size:14px;color:#374151;padding-bottom:16px">Hi ${esc(opts.first)},<br>${esc(opts.intro).replace(/\n/g, "<br>")}</td></tr>
        <tr><td style="padding:0 0 12px 0">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e5e7eb;border-radius:10px;border-left:5px solid ${opts.look.color}">
            <tr><td style="padding:12px 14px">
              <div style="font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.04em">${esc(opts.title)}</div>
              <div style="margin-top:4px"><span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${opts.look.bg};color:${opts.look.color};font-weight:600;font-size:13px">${esc(opts.look.label)}</span></div>
              ${opts.lines.map((l) => p(l)).join("")}
            </td></tr>
          </table>
        </td></tr>
        ${opts.footer ? `<tr><td style="font-size:13px;color:#374151;padding-bottom:12px">${esc(opts.footer).replace(/\n/g, "<br>")}</td></tr>` : ""}
      </table>
    </td></tr>
  </table></body></html>`;
}

const textOf = (first: string, intro: string, title: string, look: Look, lines: string[], footer: string | null) =>
  [`Hi ${first},`, intro, "", `${title}: ${look.label}`, ...lines.map((l) => `  ${l}`), footer ? `\n${footer}` : ""]
    .filter((l, i, a) => !(l === "" && a[i - 1] === ""))
    .join("\n")
    .trim();

/** 9:30 AM MIS Alert: "your MIS for <day> is incomplete — please complete it by <deadline>". */
export function buildWarningEmail(
  p: PersonData,
  settings: { intro: string | null; footer: string | null },
  from: string | null,
): { subject: string; html: string; text: string } {
  const first = p.name.split(/\s+/)[0] || p.name;
  const vars = { name: p.name, first, date: shortDate(p.date), month: p.monthLabel };
  const day = shortDate(p.date);
  const subject = `MIS Alert: ${day} — please complete by ${p.deadlineText}`;
  const intro = settings.intro ? fill(settings.intro, vars) : "This is an automatic message about your daily MIS report.";
  // Short and professional: the status and the deadline only. (Details are in the staff portal.)
  const lines: string[] = [`Your MIS for ${day} is incomplete.`, `Please complete it by ${p.deadlineText}.`];
  const look: Look = AMBER;
  const title = `${p.label} · ${day}`;
  const footer = settings.footer ? fill(settings.footer, vars) : null;
  return {
    subject,
    html: layout({ heading: `MIS Alert — ${day}`, first, intro, title, look, lines, footer, from }),
    text: textOf(first, intro, title, look, lines, footer),
  };
}

/** Deadline (12:00 PM) MIS Status: Complete (green circle) or Incomplete (red circle). Null = nothing to report (leave, holiday, unreadable file). */
export function buildResultEmail(
  p: PersonData,
  settings: { intro: string | null; footer: string | null },
  from: string | null,
): { subject: string; html: string; text: string; outcome: "RED" | "YELLOW" | "GREEN" } | null {
  const first = p.name.split(/\s+/)[0] || p.name;
  const vars = { name: p.name, first, date: shortDate(p.date), month: p.monthLabel };
  const day = shortDate(p.date);
  let look: Look;
  let outcome: "RED" | "YELLOW" | "GREEN";
  let subject: string;
  const lines: string[] = [];
  // Two outcomes only: Complete = green circle, Incomplete = red circle.
  if (p.code === "CM") {
    look = RED;
    outcome = "RED";
    subject = `MIS Status for ${day}: incomplete — red circle`;
    lines.push(`Your MIS for ${day} was incomplete at the deadline (${p.deadlineText}). A red circle has been marked.`);
    if (p.manual) lines.push("This was marked by HR.");
  } else if (p.code === "NC") {
    look = GREEN;
    outcome = "GREEN";
    subject = `MIS Status for ${day}: complete — green circle`;
    lines.push(`Your MIS for ${day} is complete. Thank you.`);
  } else return null;
  const intro = settings.intro ? fill(settings.intro, vars) : "This is your daily MIS status from MailPilot.";
  const title = `${p.label} · ${day} · checked at ${deadlineClock()}`;
  const footer = settings.footer ? fill(settings.footer, vars) : null;
  return {
    subject,
    outcome,
    html: layout({ heading: `MIS Status — ${day}`, first, intro, title, look, lines, footer, from }),
    text: textOf(first, intro, title, look, lines, footer),
  };
}

/** The staff wording for HR: "your MIS file" -> "their MIS file". */
const theirs = (t: string) => t.replace(/\bYour\b/g, "Their").replace(/\byour\b/g, "their");

/**
 * The result email for a preview / test send, before the day is decided:
 * based on what the file shows now — Complete (green) or Incomplete (red).
 * Never null (a null here used to crash the preview for anyone below 80%).
 */
export function resultEmailForPreview(p: PersonData, settings: { intro: string | null; footer: string | null }, from: string | null) {
  return buildResultEmail(p, settings, from) ?? buildResultEmail({ ...p, code: p.status === "COMPLETE" ? "NC" : "CM" }, settings, from)!;
}

/** One table for HR after the deadline check. */
/** One stuck task for HR's report (Stuck-Task Red Flag). */
export interface HrStuckRow {
  name: string;
  task: string;
  sinceDate: string;
  days: number;
  where: string;
}

export function buildHrSummary(people: PersonData[], from: string | null, stuck: HrStuckRow[] = []): { subject: string; html: string; text: string } {
  // The day most people are about; anyone on a personal calendar (Saturday off) shows their own day.
  const counts = new Map<string, number>();
  for (const p of people) counts.set(p.date, (counts.get(p.date) ?? 0) + 1);
  const mainDate = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const day = mainDate ? shortDate(mainDate) : "";
  const res = (p: PersonData) =>
    p.code === "CM"
      ? { t: "Incomplete — red", c: "#b91c1c" }
      : p.code === "IN"
        ? { t: "Incomplete (marked by HR)", c: "#b45309" }
        : p.code === "NC"
          ? { t: "Complete — green", c: "#15803d" }
          : p.code === "A"
            ? { t: "Absent", c: "#7c3aed" }
            : p.code === "SO"
              ? { t: "Saturday off", c: "#6b7280" }
              : p.code === "OL"
            ? { t: "On leave (planned)", c: "#1d4ed8" }
            : p.code === "EL"
              ? { t: "Emergency leave", c: "#1d4ed8" }
              : { t: p.code ?? "—", c: "#6b7280" };
  const red = people.filter((p) => p.code === "CM").length;
  const yellow = people.filter((p) => p.code === "IN").length;
  const green = people.filter((p) => p.code === "NC").length;
  const onLeave = people.filter((p) => p.code === "OL" || p.code === "EL").length;
  const rows = [...people]
    .sort((a, b) => ["CM", "IN", "NC", "EL", "OL"].indexOf(a.code ?? "") - ["CM", "IN", "NC", "EL", "OL"].indexOf(b.code ?? "") || a.name.localeCompare(b.name))
    .map((p) => {
      const r = res(p);
      return `<tr>
        <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">${esc(p.name)}${p.date !== mainDate ? ` <span style="color:#6b7280">(for ${esc(shortDate(p.date))})</span>` : ""}${p.email ? "" : ' <span style="color:#b45309">(no email)</span>'}${
          p.code === "CM" ? `<div style="font-size:12px;color:#6b7280;margin-top:2px">${esc(theirs(circleReason(p)))}</div>` : ""
        }</td>
        <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;color:${r.c};font-weight:600">${esc(r.t)}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;text-align:center;font-weight:700;color:${p.circles ? "#b91c1c" : "#15803d"}">${p.circles}</td>
        <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;text-align:center;font-weight:700;color:${p.deductionDays ? "#b91c1c" : "#6b7280"}">${p.deductionDays}</td>
      </tr>`;
    })
    .join("");
  const html = `<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;background:#f6f7f9;margin:0;padding:20px">
    <div style="max-width:720px;margin:0 auto;background:#fff;border-radius:12px;padding:22px">
      <div style="font-size:18px;font-weight:700;color:#111827">MIS Status Report — ${esc(day)}</div>
      <div style="font-size:13px;color:#6b7280;margin:4px 0 14px">${green} complete · ${red} incomplete (red circle${red === 1 ? "" : "s"})${onLeave ? ` · ${onLeave} on leave` : ""} · ${people.reduce((n, p) => n + p.deductionDays, 0)} salary day(s) to deduct this month so far.</div>
      <table width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;color:#374151;border-collapse:collapse">
        <tr style="background:#f9fafb;color:#6b7280;font-size:12px;text-align:left">
          <th style="padding:6px 8px">Name</th><th style="padding:6px 8px">${esc(day)}</th><th style="padding:6px 8px">Red circles (month)</th><th style="padding:6px 8px">Salary days</th>
        </tr>
        ${rows}
      </table>${
        stuck.length
          ? `
      <div style="font-size:15px;font-weight:700;color:#b91c1c;margin:22px 0 4px">Stuck tasks — "to be done" for days (${stuck.length})</div>
      <div style="font-size:12px;color:#6b7280;margin-bottom:8px">MailPilot has written a red reminder in each person's MIS. Not a red circle — for follow-up.</div>
      <table width="100%" cellspacing="0" cellpadding="0" style="font-size:13px;color:#374151;border-collapse:collapse">
        <tr style="background:#f9fafb;color:#6b7280;font-size:12px;text-align:left">
          <th style="padding:6px 8px">Name</th><th style="padding:6px 8px">Task</th><th style="padding:6px 8px">Pending since</th><th style="padding:6px 8px">Working days</th>
        </tr>
        ${stuck
          .map(
            (s) => `<tr>
          <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">${esc(s.name)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">${esc(s.task)}<div style="font-size:12px;color:#6b7280;margin-top:2px">${esc(s.where)}</div></td>
          <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6">${esc(shortDate(s.sinceDate))}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #f3f4f6;text-align:center;font-weight:700;color:#b91c1c">${s.days}</td>
        </tr>`,
          )
          .join("")}
      </table>`
          : ""
      }
    </div></body></html>`;
  const text = [
    `MIS Status Report — ${day}: ${green} complete, ${red} incomplete`,
    ...people.map((p) => `${p.name}: ${res(p).t}${p.code === "CM" ? ` (${theirs(circleReason(p))})` : ""} · red circles ${p.circles} · salary days ${p.deductionDays}`),
    ...(stuck.length ? ["", `Stuck tasks ("to be done" for days): ${stuck.length}`, ...stuck.map((s) => `${s.name}: "${s.task}" pending since ${shortDate(s.sinceDate)} (${s.days} working days) — ${s.where}`)] : []),
  ].join("\n");
  return { subject: `MIS Status Report ${day} — ${green} complete, ${red} incomplete${onLeave ? `, ${onLeave} on leave` : ""}`, html, text };
}

/** The day the emails are about: the last working day, whose deadline is today at 12:00 PM (if today is a working day). */
async function target(companyId: string, now: Date) {
  const cal = await getWorkCalendar(companyId);
  const f = misFocusDates(now, cal);
  const dl = deadlineFor(f.yesterday, cal);
  return { cal, today: f.today, date: f.yesterday, label: f.labels.last, deadline: dl, deadlineIsToday: dl.day === f.today };
}

/**
 * Everyone's MIS for the target day. `refresh` re-reads the files and records the circle marks first.
 * People with a personal calendar (every Saturday off) are about THEIR last working day, and only on
 * the day its deadline falls (e.g. on a Monday: Friday's MIS, whose deadline moved from Saturday to Monday).
 */
async function collect(companyId: string, now: Date, opts: { employeeId?: string; refresh?: boolean; includeNotDue?: boolean } = {}) {
  const t = await target(companyId, now);
  const satOff = await saturdaysOffSet(companyId);
  const recipients = (await listRecipients(companyId)).filter((r) => !opts.employeeId || r.employeeId === opts.employeeId);
  // Each person's day and deadline.
  const plan = recipients.map((r) => {
    if (!satOff.has(r.employeeId)) return { r, date: t.date, label: t.label, deadline: t.deadline, due: true };
    const pcal = forPerson(t.cal, { misSaturdaysOff: true });
    const f = misFocusDates(now, pcal);
    const dl = deadlineFor(f.yesterday, pcal);
    return { r, date: f.yesterday, label: f.labels.last, deadline: dl, due: dl.day === t.today };
  });
  const dates = [...new Set(plan.map((x) => x.date))];
  if (opts.refresh) {
    await Promise.race([runMisChecks(companyId, { employeeId: opts.employeeId }).catch(() => undefined), new Promise((r) => setTimeout(r, 120_000))]);
    await recordAutoMarks(companyId, dates, now).catch((e) => console.error("[MIS email] recording marks failed:", e instanceof Error ? e.message : e));
  }
  const statusBy = new Map(await Promise.all(dates.map(async (d) => [d, await getMisStatusForDate(companyId, d, opts.employeeId)] as const)));
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  const monthBy = new Map(await Promise.all(months.map(async (m) => [m, await getCircleMonth(companyId, m, { employeeId: opts.employeeId, now })] as const)));
  const people: PersonData[] = [];
  for (const { r, date, label, deadline, due } of plan) {
    if (!due && !opts.includeNotDue) continue; // nothing of theirs is due today (e.g. Saturday off: Friday's MIS is due on Monday)
    const month = monthBy.get(date.slice(0, 7))!;
    const monthLabel = new Date(`${month.month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
    const row = month.rows.find((x) => x.employeeId === r.employeeId);
    const cell: CircleCell | null = row?.cells[date] ?? null;
    const mis = statusBy.get(date)?.get(r.employeeId) ?? null;
    const entries = row ? redCircleEntries(row, month.days.map((d) => d.date)).filter((e) => !e.pending) : [];
    people.push({
      employeeId: r.employeeId,
      name: r.name,
      email: r.email,
      hasMis: r.hasMis,
      date,
      label,
      deadlineText: `${shortDate(deadline.day)}, ${deadlineClock()}`,
      status: mis?.status ?? "NOT_CHECKED",
      blanks: (mis?.sources ?? []).flatMap((s) => s.blanks.map((b) => `${b.field} (cell ${b.cell})`)),
      note: mis?.sources.find((s) => s.note)?.note ?? null,
      code: cell?.code ?? null,
      manual: cell?.source === "MANUAL",
      leave: cell?.source === "LEAVE" || cell?.source === "CALENDAR",
      reason: cell?.reason ?? null,
      circles: row?.summary.circles ?? 0,
      pendingCircles: row?.summary.pendingCircles ?? 0,
      deductionDays: row?.summary.deductionDays ?? 0,
      untilNext: row?.summary.untilNextDeduction ?? CIRCLES_PER_DEDUCTION,
      circleDates: entries.map((e) => shortDate(e.date)),
      monthLabel,
    });
  }
  return { people, t };
}

/** Everyone's MIS for the due day, as the 9:30 / 12:00 emails see it (Testing Lab uses it read-only). */
export const collectPeople = collect;

/** Who gets the 9:30 warning: an MIS file, not submitted / incomplete, and not marked leave/holiday by HR. */
export const needsWarning = (p: PersonData) =>
  p.hasMis && !p.leave && (p.status === "MISSING" || p.status === "INCOMPLETE") && !(p.manual && p.code !== "CM");

/** The email one person would get (for the preview). */
export async function previewEmail(companyId: string, kind: EmailKind, employeeId: string | undefined, now = new Date()) {
  const settings = await getEmailSettings(companyId);
  const sender = await senderStatus(companyId);
  const { people } = await collect(companyId, now, { employeeId, includeNotDue: true });
  const p = people.find((x) => x.hasMis) ?? people[0];
  if (!p) throw new MisEmailError(404, "Nobody to preview — add MIS staff first.");
  if (kind === "WARN") {
    const mail = buildWarningEmail(p, settings, sender.from);
    return { kind, employeeId: p.employeeId, name: p.name, to: p.email, wouldSend: needsWarning(p), why: needsWarning(p) ? null : `${p.name}'s MIS for ${shortDate(p.date)} is ${p.status === "COMPLETE" ? "already submitted" : p.status.toLowerCase().replace("_", " ")}, so no warning goes to them — this is what it would look like.`, ...mail };
  }
  const mail = resultEmailForPreview(p, settings, sender.from);
  return { kind, employeeId: p.employeeId, name: p.name, to: p.email, wouldSend: !!buildResultEmail(p, settings, sender.from), why: p.code && ["CM", "IN", "NC"].includes(p.code) ? null : `Not decided yet (${p.code ?? `before ${deadlineClock()}`}) — preview based on the file right now.`, subject: mail.subject, html: mail.html, text: mail.text };
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/** The most recent occurrence of HH:mm (business time zone), with a 5-minute early tolerance. */
export function scheduledOccurrence(now: Date, sendTime: string, tz: string = getMsiTimezone()): { date: string; minutesSince: number } {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const nowMin = Number(p.find((x) => x.type === "hour")?.value) * 60 + Number(p.find((x) => x.type === "minute")?.value);
  const [h, m] = sendTime.split(":").map(Number);
  const raw = (nowMin - (h * 60 + m) + 1440) % 1440;
  const today = businessDateString(now, tz);
  if (raw > 1440 - 5) {
    // A few minutes early counts as on time (e.g. 23:59 for a midnight run belongs to the coming date).
    const at = nowMin + (1440 - raw);
    return { date: at >= 1440 ? addDaysTo(today, 1) : today, minutesSince: 0 };
  }
  return { date: nowMin - raw < 0 ? addDaysTo(today, -1) : today, minutesSince: raw };
}

export interface RunSummary {
  runId: string;
  kind: EmailKind;
  runDate: string;
  misDate: string | null;
  trigger: EmailTrigger;
  startedAt: string;
  finishedAt: string | null;
  sent: number;
  failed: number;
  skipped: number;
  noEmail: string[];
  outcomes: { red: number; yellow: number; green: number } | null;
  hr: "SENT" | "FAILED" | "OFF" | null;
  note: string | null;
  errors: string[];
}

const runningCompanies = new Set<string>();
const done = (s: RunSummary, note: string): RunSummary => ({ ...s, note, finishedAt: new Date().toISOString() });

/**
 * Sends the warning or the result emails. Scheduled runs (SCHEDULE / CRON)
 * happen once per working day each, claimed atomically, so the backend's own
 * timer and cron-job.org never double-send.
 */
export async function runMisEmails(
  companyId: string,
  opts: { kind: EmailKind; trigger: EmailTrigger; force?: boolean; testTo?: string; employeeId?: string; now?: Date },
): Promise<RunSummary> {
  const now = opts.now ?? new Date();
  const settings = await getEmailSettings(companyId);
  const t = await target(companyId, now);
  const summary: RunSummary = {
    runId: crypto.randomUUID(),
    kind: opts.kind,
    runDate: t.today,
    misDate: t.date,
    trigger: opts.trigger,
    startedAt: now.toISOString(),
    finishedAt: null,
    sent: 0,
    failed: 0,
    skipped: 0,
    noEmail: [],
    outcomes: null,
    hr: null,
    note: null,
    errors: [],
  };
  const scheduled = opts.trigger === "SCHEDULE" || opts.trigger === "CRON";
  const lastField = opts.kind === "WARN" ? "lastWarnDate" : "lastResultDate";

  if (scheduled) {
    if (!settings.enabled) return done(summary, "MIS emails are switched off.");
    if (opts.kind === "WARN" && !settings.warnEnabled) return done(summary, "The warning email is switched off.");
    if (opts.kind === "RESULT" && !settings.resultEnabled) return done(summary, "The result email is switched off.");
    if (!t.deadlineIsToday) return done(summary, "Today is a day off — no MIS deadline today.");
    if (opts.kind === "WARN" && now >= t.deadline.at) return done(summary, `Too late for the warning — the ${deadlineClock()} deadline has passed.`);
    if (opts.kind === "RESULT" && now < t.deadline.at) return done(summary, `Too early — the result goes out after the ${deadlineClock()} deadline.`);
  }
  if (runningCompanies.has(companyId)) {
    if (scheduled) return done(summary, "Emails are already being sent.");
    throw new MisEmailError(409, "Emails are already being sent — try again in a minute.");
  }
  if (scheduled) {
    const claim = await prisma.misEmailSettings.updateMany({
      where: { companyId, ...(opts.force ? {} : { OR: [{ [lastField]: null }, { [lastField]: { not: t.today } }] }) },
      data: { [lastField]: t.today, lastRunAt: now },
    });
    if (!claim.count) return done(summary, `Already sent today (${t.today}).`);
  }
  runningCompanies.add(companyId);
  try {
    const sender = await senderStatus(companyId);
    if (!sender.canSend) throw new MisEmailError(409, sender.problem ?? "Email sending isn't set up.");
    const { people } = await collect(companyId, now, { employeeId: opts.employeeId, refresh: opts.trigger !== "TEST" });
    const log = (employeeId: string | null, to: string, subject: string, status: "SENT" | "FAILED" | "SKIPPED", error?: string, kind: string = opts.kind) =>
      prisma.misEmailLog
        .create({ data: { companyId, runId: summary.runId, runDate: t.today, trigger: opts.trigger, kind, employeeId, toEmail: to, subject, status, error: error?.slice(0, 1000) ?? null } })
        .catch(() => undefined);

    if (opts.trigger === "TEST") {
      const to = opts.testTo?.trim().toLowerCase();
      if (!to || !isEmail(to)) throw new MisEmailError(400, "Enter the email address to send the test to.");
      const p = people.find((x) => x.hasMis) ?? people[0];
      if (!p) throw new MisEmailError(404, "Nobody to build a test email for — add MIS staff first.");
      const mail =
        opts.kind === "WARN"
          ? buildWarningEmail({ ...p, status: p.status === "INCOMPLETE" ? "INCOMPLETE" : "MISSING" }, settings, sender.from)
          : resultEmailForPreview(p, settings, sender.from);
      try {
        await deliver(companyId, { to: [to], subject: `[TEST] ${mail.subject}`, html: mail.html, text: mail.text });
        summary.sent++;
        await log(p.employeeId, to, `[TEST] ${mail.subject}`, "SENT");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await log(p.employeeId, to, `[TEST] ${mail.subject}`, "FAILED", msg);
        throw e instanceof MisEmailError || e instanceof MisGraphError ? e : new MisEmailError(502, msg);
      }
      return done(summary, `Test ${opts.kind === "WARN" ? "warning" : "result"} email (for ${p.name}) sent to ${to}.`);
    }

    let first = true;
    const send = async (p: PersonData, mail: { subject: string; html: string; text: string }) => {
      if (!first) await new Promise((r) => setTimeout(r, SEND_GAP_MS));
      first = false;
      try {
        await deliver(companyId, { to: parseEmailList(p.email), subject: mail.subject, html: mail.html, text: mail.text });
        summary.sent++;
        await log(p.employeeId, p.email!, mail.subject, "SENT");
        return true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        summary.failed++;
        summary.errors.push(`${p.name}: ${msg}`);
        await log(p.employeeId, p.email!, mail.subject, "FAILED", msg);
        return !(e instanceof MisGraphError && e.reconnect); // stop: every other email would fail the same way
      }
    };

    if (opts.kind === "WARN") {
      for (const p of people) {
        if (!needsWarning(p)) continue;
        if (!p.email) {
          summary.noEmail.push(p.name);
          summary.skipped++;
          continue;
        }
        if (!(await send(p, buildWarningEmail(p, settings, sender.from)))) break;
      }
      if (!summary.sent && !summary.failed && !summary.noEmail.length) summary.note = "Everyone has submitted — no warnings needed.";
    } else {
      summary.outcomes = { red: 0, yellow: 0, green: 0 };
      for (const p of people) {
        if (!p.hasMis) continue;
        const mail = buildResultEmail(p, settings, sender.from);
        if (!mail) {
          summary.skipped++;
          continue;
        }
        summary.outcomes[mail.outcome === "RED" ? "red" : mail.outcome === "YELLOW" ? "yellow" : "green"]++;
        if (!p.email) {
          summary.noEmail.push(p.name);
          summary.skipped++;
          continue;
        }
        if (settings.audience === "ISSUES" && mail.outcome === "GREEN") {
          summary.skipped++;
          continue;
        }
        if (!(await send(p, mail))) break;
      }
      const hrList = parseEmailList(settings.hrEmails);
      const reportable = people.filter((p) => p.hasMis && ["CM", "IN", "NC", "OL", "EL"].includes(p.code ?? ""));
      if (!opts.employeeId && settings.hrSummary && hrList.length && reportable.length) {
        // Stuck-Task Red Flag: run it first (it is due at the same 12:00 PM), then list what is open.
        let stuck: HrStuckRow[] = [];
        try {
          const job = await import("./misStuckJob");
          if (t.deadlineIsToday && now >= t.deadline.at) await job.runStuckTasks(companyId, { trigger: "SCHEDULE", now }).catch((e) => console.error("[Stuck] run before HR summary failed:", e instanceof Error ? e.message : e));
          stuck = (await job.openStuckForHr(companyId)).map((s) => ({
            name: s.name,
            task: s.task,
            sinceDate: s.sinceDate,
            days: s.days,
            where:
              s.status === "WRITTEN" && s.targetCell
                ? `Reminder in ${s.targetSheet}!${s.targetCell}`
                : s.status === "ON_FLAGS_SHEET"
                  ? `Reminder on the "MailPilot Flags" sheet`
                  : s.status === "WAITING"
                    ? "Reminder waiting for the next day's box"
                    : `Couldn't write: ${(s.note ?? "").slice(0, 80)}`,
          }));
        } catch (e) {
          console.error("[Stuck] HR list failed:", e instanceof Error ? e.message : e);
        }
        const hr = buildHrSummary(reportable, sender.from, stuck);
        await new Promise((r) => setTimeout(r, first ? 0 : SEND_GAP_MS));
        try {
          await deliver(companyId, { to: hrList, subject: hr.subject, html: hr.html, text: hr.text });
          summary.hr = "SENT";
          await log(null, hrList.join(", "), hr.subject, "SENT", undefined, "SUMMARY");
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          summary.hr = "FAILED";
          summary.errors.push(`HR summary: ${msg}`);
          await log(null, hrList.join(", "), hr.subject, "FAILED", msg, "SUMMARY");
        }
      } else summary.hr = "OFF";
    }

    summary.finishedAt = new Date().toISOString();
    await prisma.misEmailSettings.update({ where: { companyId }, data: { lastRunAt: now, lastRunSummary: summary as unknown as Prisma.InputJsonValue } });
    return summary;
  } catch (e) {
    // A scheduled run that couldn't start gives the day back, so the next attempt can try again.
    if (scheduled) {
      const msg = e instanceof Error ? e.message : String(e);
      await prisma.misEmailSettings
        .update({ where: { companyId }, data: { [lastField]: null, lastRunSummary: { ...summary, note: `Not sent: ${msg}`, finishedAt: new Date().toISOString() } as unknown as Prisma.InputJsonValue } })
        .catch(() => undefined);
    }
    throw e;
  } finally {
    runningCompanies.delete(companyId);
  }
}

/** Which email is due right now, if any. */
export function dueKind(
  s: { warnEnabled: boolean; warnTime: string; resultEnabled: boolean; lastWarnDate: string | null; lastResultDate: string | null },
  t: { today: string; deadlineIsToday: boolean; deadline: { at: Date } },
  now: Date,
): EmailKind | null {
  if (!t.deadlineIsToday) return null;
  const warn = scheduledOccurrence(now, s.warnTime);
  if (s.warnEnabled && s.lastWarnDate !== t.today && warn.date === t.today && warn.minutesSince < WARN_WINDOW_MIN && now < t.deadline.at) return "WARN";
  const since = (now.getTime() - t.deadline.at.getTime()) / 60_000;
  if (s.resultEnabled && s.lastResultDate !== t.today && since >= 0 && since < RESULT_WINDOW_MIN) return "RESULT";
  return null;
}

/** Called every 5 minutes by the backend's scheduler. */
export async function runDueMisEmails(now = new Date()) {
  const all = await prisma.misEmailSettings.findMany({ where: { enabled: true } });
  for (const s of all) {
    const t = await target(s.companyId, now);
    const kind = dueKind(s, t, now);
    if (!kind) continue;
    await runMisEmails(s.companyId, { kind, trigger: "SCHEDULE", now }).catch((e) => console.error(`[MIS email] scheduled ${kind} failed:`, e instanceof Error ? e.message : e));
  }
}

/** The outside timer's call (cron-job.org). Returns at once; the emails go out in the background. */
export async function triggerFromCron(token: string, opts: { type?: string; force?: boolean } = {}) {
  if (!/^[a-f0-9]{48}$/.test(token)) throw new MisEmailError(404, "Unknown link.");
  const s = await prisma.misEmailSettings.findUnique({ where: { cronToken: token } });
  if (!s) throw new MisEmailError(404, "Unknown link.");
  if (!s.enabled) return { accepted: false, note: "MIS emails are switched off in MailPilot." };
  const now = new Date();
  const t = await target(s.companyId, now);
  const kind: EmailKind | null =
    opts.type === "warn" ? "WARN" : opts.type === "result" ? "RESULT" : now < t.deadline.at ? "WARN" : "RESULT";
  if (!t.deadlineIsToday) return { accepted: false, note: "Today is a day off — no MIS deadline today." };
  if (!opts.force && (kind === "WARN" ? s.lastWarnDate : s.lastResultDate) === t.today) return { accepted: false, note: `Already sent today.` };
  // A backup timer still set for an earlier time must not send the result before the deadline.
  if (!opts.force && kind === "RESULT" && now < t.deadline.at) return { accepted: false, note: `Too early — the result goes out at the ${deadlineClock()} deadline.` };
  void runMisEmails(s.companyId, { kind, trigger: "CRON", force: opts.force, now }).catch((e) => console.error(`[MIS email] cron ${kind} failed:`, e instanceof Error ? e.message : e));
  return { accepted: true, note: `Sending the ${kind === "WARN" ? "warning" : "result"} emails for ${shortDate(t.date)}.` };
}

/** Last runs for the admin page, newest first. */
export async function recentEmailLog(companyId: string, limit = 200) {
  const rows = await prisma.misEmailLog.findMany({ where: { companyId }, orderBy: { createdAt: "desc" }, take: Math.min(limit, 500) });
  const names = new Map(
    (await prisma.employee.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.employeeId).filter((x): x is string => !!x))] } }, select: { id: true, firstName: true, lastName: true } })).map(
      (e) => [e.id, `${e.firstName} ${e.lastName}`.trim()],
    ),
  );
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), name: r.employeeId ? names.get(r.employeeId) ?? null : r.kind === "PAYROLL" ? "Salary sheet" : "HR summary" }));
}
