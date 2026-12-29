/**
 * MIS health — problems that silently stop MailPilot from working, shown as a
 * red banner on every admin page.
 *
 * Why (Dec 2026): the Microsoft account was switched to admin@ (which can't
 * open the MIS files and has no mailbox). For a week every MIS check failed
 * with "Access denied", no MIS Alert / MIS Status email was sent and the HR
 * report failed — and nothing on screen said so.
 *
 * Checks:
 *   1. Microsoft connection missing / needs reconnect.
 *   2. Most MIS files can't be opened (permission / not found).
 *   3. MIS emails failing (recent FAILED entries in the email log).
 *   4. MIS emails switched on but none sent for 2+ working days.
 *   5. Working days with no MIS result for anyone (an outage) → "Re-check these days".
 */
import { prisma } from "../lib/db";
import { getEmailSettings } from "./misEmail";
import { runMisChecks } from "./misService";
import { businessDateString, dateColumnValue } from "./msiService";
import { deadlineFor } from "./misEvidence";
import { addDaysTo, getWorkCalendar, isWorkingDay } from "./workCalendar";

export interface HealthProblem {
  id: "CONNECTION" | "FILES" | "EMAIL_FAILING" | "EMAIL_SILENT" | "MISSED_DAYS";
  title: string;
  detail: string;
  /** What to do, in plain words. */
  action: string;
  /** For MISSED_DAYS: the days that can be re-checked. */
  days?: string[];
}

const ACCESS = /permission|access denied|not found|moved, renamed or deleted|accessDenied|itemNotFound/i;
const dmyShort = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export async function getMisHealth(companyId: string, now = new Date()): Promise<{ ok: boolean; checkedAt: string; account: string | null; problems: HealthProblem[] }> {
  const problems: HealthProblem[] = [];
  const conn = await prisma.misConnection.findUnique({ where: { companyId } });
  const account = conn?.accountEmail ?? null;
  const sources = await prisma.misSource.findMany({
    where: { companyId, employee: { misExempt: false, status: { not: "SUSPENDED" }, misWeeklySince: null } },
    select: { lastError: true },
  });

  if (!conn) {
    if (sources.length)
      problems.push({ id: "CONNECTION", title: "Microsoft account not connected", detail: "MailPilot can't read any MIS file or send MIS emails.", action: "Employees → MIS staff → Connect, and sign in as contactus@farsightshares.com." });
  } else if (conn.status === "NEEDS_RECONNECT" || conn.status === "REVOKED") {
    problems.push({
      id: "CONNECTION",
      title: `Microsoft account ${conn.accountEmail} needs to be reconnected`,
      detail: conn.lastError ?? "Microsoft stopped accepting the saved sign-in.",
      action: "Employees → MIS staff → Reconnect, and sign in as contactus@farsightshares.com.",
    });
  }

  const denied = sources.filter((s) => s.lastError && ACCESS.test(s.lastError)).length;
  if (sources.length && denied >= Math.max(2, Math.ceil(sources.length / 2)))
    problems.push({
      id: "FILES",
      title: `${denied} of ${sources.length} MIS files can't be opened${account ? ` by ${account}` : ""}`,
      detail: "No MIS results, MIS Alert or MIS Status emails until this is fixed.",
      action: `Employees → MIS staff → Reconnect, and choose the account that owns the MIS files (contactus@farsightshares.com)${account && !/^contactus@/i.test(account) ? `, not ${account}` : ""}.`,
    });

  // Email log, last 3 days.
  const since = new Date(now.getTime() - 3 * 86400_000);
  const logs = await prisma.misEmailLog.findMany({
    where: { companyId, createdAt: { gte: since }, trigger: { not: "TEST" } },
    select: { status: true, error: true, kind: true, runDate: true },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  const failed = logs.filter((l) => l.status === "FAILED");
  if (failed.length) {
    const sent = logs.filter((l) => l.status === "SENT").length;
    const top = Object.entries(failed.reduce<Record<string, number>>((m, l) => ((m[l.error ?? "unknown"] = (m[l.error ?? "unknown"] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1])[0];
    if (!sent || failed.length >= sent)
      problems.push({
        id: "EMAIL_FAILING",
        title: `${failed.length} MIS email${failed.length === 1 ? "" : "s"} failed in the last 3 days${sent ? ` (${sent} sent)` : " — none sent"}`,
        detail: top[0].slice(0, 300),
        action: /mailbox is either inactive|soft-deleted|on-premise/i.test(top[0])
          ? `The sending account${account ? ` (${account})` : ""} has no working mailbox. Reconnect as contactus@farsightshares.com.`
          : "Open MIS Emails → log for details.",
      });
  }

  const cal = await getWorkCalendar(companyId);
  const today = businessDateString(now);
  const settings = await getEmailSettings(companyId).catch(() => null);
  if (settings?.enabled && sources.length) {
    // The last two full working days before today: MIS emails go out every working day.
    const due: string[] = [];
    for (let d = addDaysTo(today, -1); due.length < 2 && d > addDaysTo(today, -15); d = addDaysTo(d, -1)) if (isWorkingDay(d, cal)) due.unshift(d);
    if (due.length === 2) {
      const sentPeople = await prisma.misEmailLog.count({ where: { companyId, runDate: { in: due }, kind: { in: ["WARN", "RESULT"] }, status: "SENT" } });
      if (!sentPeople && !problems.some((p) => p.id === "FILES"))
        problems.push({
          id: "EMAIL_SILENT",
          title: `No MIS Alert or MIS Status email sent on ${due.map(dmyShort).join(" or ")}`,
          detail: "The emails are switched on, but nobody got one.",
          action: "Open MIS Emails and check the last run and the log.",
        });
    }
  }

  // Working days in the last 3 weeks whose deadline has passed and where nobody has any MIS result.
  const misPeople = new Set((await prisma.misSource.findMany({ where: { companyId, employee: { misExempt: false, status: { not: "SUSPENDED" }, misWeeklySince: null } }, select: { employeeId: true } })).map((s) => s.employeeId));
  if (misPeople.size >= 3) {
    const days: string[] = [];
    for (let i = 1; i <= 21; i++) {
      const d = addDaysTo(today, -i);
      if (!isWorkingDay(d, cal)) continue;
      if (now < deadlineFor(d, cal).at) continue;
      days.push(d);
    }
    if (days.length) {
      const marks = await prisma.misCircleMark.groupBy({
        by: ["date"],
        where: { companyId, date: { in: days.map(dateColumnValue) }, employeeId: { in: [...misPeople] } },
        _count: { _all: true },
      });
      const have = new Map(marks.map((m) => [m.date.toISOString().slice(0, 10), m._count._all]));
      const missed = days.filter((d) => !have.get(d)).sort();
      if (missed.length)
        problems.push({
          id: "MISSED_DAYS",
          title: `No MIS result for anyone on ${missed.length} working day${missed.length === 1 ? "" : "s"}: ${missed.map(dmyShort).join(", ")}`,
          detail: "MailPilot couldn't read the MIS files on those days, so they are blank on the Circle Report.",
          action: "Once the files open again, click \"Re-check these days\". Each day is checked as the file is NOW (an entry filled late counts as filled), then locked.",
          days: missed,
        });
    }
  }
  return { ok: problems.length === 0, checkedAt: now.toISOString(), account, problems };
}

/**
 * Re-reads every MIS file for the given past working days and records their
 * Circle Report marks (locked straight away — the deadline has passed).
 */
export async function recheckDays(companyId: string, days: string[]): Promise<{ days: string[] }> {
  const cal = await getWorkCalendar(companyId);
  const today = businessDateString();
  const list = [...new Set(days)].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < today && d >= addDaysTo(today, -45) && isWorkingDay(d, cal)).sort().slice(0, 25);
  if (!list.length) throw new Error("No past working days to re-check (last 45 days only).");
  // Two days per read, like the normal check (each workbook read covers both).
  for (let i = 0; i < list.length; i += 2) await runMisChecks(companyId, { force: true, dates: list.slice(i, i + 2) });
  return { days: list };
}
