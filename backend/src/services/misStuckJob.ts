/**
 * Stuck-Task Red Flag — the job (reads the MIS files, writes the reminders,
 * emails, keeps the records). The spreadsheet logic is in misStuck.ts.
 *
 * WHEN: once a day, at the MIS deadline (12:00 PM on the next working day),
 * when the last working day's MIS is final. Example: "to be done" 1–5 Dec
 * (Tue–Sat) → on Mon 7 Dec at 12:00 PM the 5 Dec entry is final → MailPilot
 * writes "⚠ MailPilot: pending since 01-12-2026 (5 working days) — please
 * update" in red in the task's 7 Dec box.
 *
 * MODES (admin, Stuck Tasks page):
 *   OFF     — nothing runs.
 *   PREVIEW — test mode: stuck tasks are found and shown with the exact box
 *             MailPilot WOULD write in. Nothing is written, nobody is emailed.
 *   WRITE   — writes, for everyone or only the people switched on.
 *
 * SAFEGUARDS:
 *   - Never overwrites the employee's text: the box must be empty (or hold an
 *     older MailPilot reminder) at the moment of writing — re-read just before.
 *   - No empty box: if the next day's column/block isn't there yet, MailPilot
 *     waits (re-checks every 10 minutes) until 6 PM that day, then puts the
 *     reminder on a "MailPilot Flags" sheet in the same file. If the box
 *     already has the employee's text, or the MIS is a one-row-per-entry
 *     table, the reminder goes on the flags sheet straight away.
 *   - The reminder never counts as a filled box (misSheet.isBlank).
 *   - When the employee writes a real update for the task, the record is
 *     RESOLVED: a reminder still sitting in a box is cleared and the box's
 *     font put back; the flags-sheet row is marked "Resolved".
 *   - Needs "Allow writing" (Files.ReadWrite.All) on the Microsoft account.
 */
import { prisma } from "../lib/db";
import { Prisma } from "../generated/prisma/client";
import {
  FLAGS_SHEET_NAME,
  MisGraphError,
  ensureFlagsSheet,
  getMisAccessToken,
  readCell,
  readWorkbook,
  scopesAllowWrite,
  setFont,
  writeRange,
  type CellFont,
} from "./misMicrosoft";
import { isMailPilotNote, type MisSheetInput } from "./misSheet";
import { DEFAULT_PENDING_PHRASES, FLAGS_HEADER, dmy, findStuckTasks, findUpdate, reminderText, type StuckTask } from "./misStuck";
import { misFocusDates } from "./misService";
import { deadlineFor } from "./misEvidence";
import { leaveMap } from "./misLeave";
import { addDaysTo, forPerson, getWorkCalendar, isWorkingDay, nextWorkingDay, previousWorkingDay, type WorkCalendar } from "./workCalendar";
import { businessDateString, dateColumnValue, startOfBusinessDay } from "./msiService";

export class StuckError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export type StuckMode = "OFF" | "PREVIEW" | "WRITE";
export type StuckStatus = "PREVIEW" | "WAITING" | "WRITTEN" | "ON_FLAGS_SHEET" | "FAILED" | "RESOLVED" | "EXPIRED";
const OPEN: StuckStatus[] = ["PREVIEW", "WAITING", "WRITTEN", "ON_FLAGS_SHEET", "FAILED"];
/** Red, bold — the reminder's font. */
export const REMINDER_FONT = { color: "#C00000", bold: true };
/** A reminder still waiting for its box goes on the flags sheet at this time (India) on the target day. */
const GIVE_UP_HOUR = 18;
/** Open records whose last "pending" day is older than this are closed as EXPIRED. */
const EXPIRE_DAYS = 30;

const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getStuckSettings(companyId: string) {
  return prisma.misStuckSettings.upsert({ where: { companyId }, create: { companyId }, update: {} });
}

export interface StuckSettingsInput {
  mode?: StuckMode;
  writeAll?: boolean;
  writeFor?: string[];
  threshold?: number;
  phrases?: string | null;
  emailEmployee?: boolean;
}

export async function updateStuckSettings(companyId: string, actorId: string, input: StuckSettingsInput) {
  await getStuckSettings(companyId);
  if (input.threshold !== undefined && (!Number.isInteger(input.threshold) || input.threshold < 2 || input.threshold > 20))
    throw new StuckError(400, "Working days in a row must be a whole number from 2 to 20.");
  const phrases = input.phrases === undefined ? undefined : (input.phrases ?? "").split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean).slice(0, 100).join("\n") || null;
  return prisma.misStuckSettings.update({
    where: { companyId },
    data: {
      mode: input.mode,
      writeAll: input.writeAll,
      writeFor: input.writeFor === undefined ? undefined : ([...new Set(input.writeFor)] as unknown as Prisma.InputJsonValue),
      threshold: input.threshold,
      phrases,
      emailEmployee: input.emailEmployee,
      updatedById: actorId,
    },
  });
}

const phraseList = (s: { phrases: string | null }) => (s.phrases ? s.phrases.split("\n").map((x) => x.trim()).filter(Boolean) : null);
const writeForList = (s: { writeFor: unknown }) => (Array.isArray(s.writeFor) ? (s.writeFor as unknown[]).map(String) : []);

/** Whether MailPilot writes for this person (WRITE mode, and everyone or this person switched on). */
export function writesFor(s: { mode: string; writeAll: boolean; writeFor: unknown }, employeeId: string): boolean {
  return s.mode === "WRITE" && (s.writeAll || writeForList(s).includes(employeeId));
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface StuckRunSummary {
  at: string;
  trigger: string;
  checkedFiles: number;
  found: number;
  written: number;
  onFlagsSheet: number;
  waiting: number;
  preview: number;
  resolved: number;
  emailed: number;
  errors: string[];
  note: string | null;
}

const runningCompanies = new Set<string>();

type SourceRow = Awaited<ReturnType<typeof loadSources>>[number];

async function loadSources(companyId: string, sourceIds?: string[]) {
  return prisma.misSource.findMany({
    where: {
      companyId,
      ...(sourceIds ? { id: { in: sourceIds } } : {}),
      employee: { misExempt: false, status: { not: "SUSPENDED" }, misWeeklySince: null }, // left / weekly reporters: no daily MIS
    },
    include: { employee: { select: { id: true, firstName: true, lastName: true, misSaturdaysOff: true, contactEmail: true, email: true } } },
  });
}

/**
 * The day whose MIS is final for this person (its deadline has passed) and the
 * next working day (where the reminder goes). `dueToday` = that deadline is today.
 */
export function finalDayFor(now: Date, pcal: WorkCalendar): { endDate: string; targetDate: string; dueToday: boolean } {
  const today = businessDateString(now);
  let endDate = misFocusDates(now, pcal).yesterday;
  let dl = deadlineFor(endDate, pcal);
  if (now < dl.at) {
    endDate = previousWorkingDay(endDate, pcal);
    dl = deadlineFor(endDate, pcal);
  }
  return { endDate, targetDate: nextWorkingDay(endDate, pcal), dueToday: dl.day === today };
}

/**
 * The daily run for one company. `trigger`:
 *   SCHEDULE — at the deadline, once a day (claims the day);
 *   MANUAL   — "Run now" on the Stuck Tasks page (any time; uses the last final day).
 */
export async function runStuckTasks(companyId: string, opts: { trigger: "SCHEDULE" | "MANUAL"; now?: Date } = { trigger: "SCHEDULE" }): Promise<StuckRunSummary> {
  const now = opts.now ?? new Date();
  const today = businessDateString(now);
  const summary: StuckRunSummary = { at: now.toISOString(), trigger: opts.trigger, checkedFiles: 0, found: 0, written: 0, onFlagsSheet: 0, waiting: 0, preview: 0, resolved: 0, emailed: 0, errors: [], note: null };
  const settings = await getStuckSettings(companyId);
  if (settings.mode === "OFF" && opts.trigger !== "MANUAL") return { ...summary, note: "Stuck-task flags are switched off." };
  if (runningCompanies.has(companyId)) {
    if (opts.trigger === "MANUAL") throw new StuckError(409, "Already running — try again in a minute.");
    return { ...summary, note: "Already running." };
  }
  if (opts.trigger === "SCHEDULE") {
    const claim = await prisma.misStuckSettings.updateMany({ where: { companyId, OR: [{ lastRunDate: null }, { lastRunDate: { not: today } }] }, data: { lastRunDate: today, lastRunAt: now } });
    if (!claim.count) return { ...summary, note: `Already ran today (${today}).` };
  }
  runningCompanies.add(companyId);
  try {
    const conn = await prisma.misConnection.findUnique({ where: { companyId } });
    if (!conn) throw new StuckError(409, "Connect the Microsoft 365 account first (Employees → MIS staff).");
    const canWrite = scopesAllowWrite(conn.scopes);
    const token = await getMisAccessToken(companyId);
    const cal = await getWorkCalendar(companyId);
    const leave = await leaveMap(companyId, addDaysTo(today, -100), today).catch(() => new Map());
    const sources = await loadSources(companyId);
    const phrases = phraseList(settings);

    for (const s of sources) {
      const pcal = forPerson(cal, s.employee);
      const { endDate, targetDate, dueToday } = finalDayFor(now, pcal);
      if (opts.trigger === "SCHEDULE" && !dueToday) continue; // e.g. every-Saturday-off staff on a Saturday
      if (!s.driveId || !s.itemId) continue; // not resolved yet — the MIS check does that
      try {
        const sheets = await readWorkbook(token, s.driveId, s.itemId, [endDate, targetDate], s.sheetName);
        summary.checkedFiles++;
        const isSkipDay = (d: string) => !isWorkingDay(d, pcal) || leave.has(`${s.employeeId}|${d}`);
        const stuck = findStuckTasks(sheets, { endDate, targetDate, threshold: settings.threshold, phrases, isSkipDay, sheetName: s.sheetName, dateColumn: s.dateColumn });
        summary.found += stuck.length;
        const seen = new Set<string>();
        for (const st of stuck) {
          const id = await recordStuck(companyId, s, st, { settings, canWrite, token, now, summary });
          if (id) seen.add(id);
        }
        await resolveFinished(companyId, s, sheets, { endDate, targetDate, seen, token, now, summary, phrases });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        summary.errors.push(`${s.employee.firstName} ${s.employee.lastName} (${s.label}): ${msg}`);
        if (e instanceof MisGraphError && e.reconnect) break;
      }
    }
    if (settings.mode === "WRITE" && !canWrite) summary.note = 'Writing is switched on but the Microsoft account can only read files — click "Allow writing". Until then everything is shown as a preview.';
    await prisma.misStuckSettings.update({ where: { companyId }, data: { lastRunAt: now, lastRunSummary: summary as unknown as Prisma.InputJsonValue } });
    return summary;
  } catch (e) {
    if (opts.trigger === "SCHEDULE") await prisma.misStuckSettings.updateMany({ where: { companyId }, data: { lastRunDate: null } }).catch(() => undefined); // try again on the next tick
    throw e;
  } finally {
    runningCompanies.delete(companyId);
  }
}

interface RunCtx {
  settings: Awaited<ReturnType<typeof getStuckSettings>>;
  canWrite: boolean;
  token: string;
  now: Date;
  summary: StuckRunSummary;
}

/** Saves one stuck task and (in WRITE mode) writes its reminder. Returns the record id. */
async function recordStuck(companyId: string, s: SourceRow, st: StuckTask, ctx: RunCtx): Promise<string> {
  const key = { sourceId_taskKey_sinceDate: { sourceId: s.id, taskKey: st.taskKey, sinceDate: dateColumnValue(st.since) } };
  const existing = await prisma.misStuckTask.findUnique({ where: key });
  // HR closed this one by hand ("it's fine"): it stays closed for this streak.
  if (existing && existing.status === "RESOLVED" && /^Closed by /.test(existing.resolvedNote ?? "")) return existing.id;
  const write = writesFor(ctx.settings, s.employeeId) && ctx.canWrite;
  const base = {
    task: st.task.slice(0, 500),
    layout: st.layout,
    sheet: st.sheet,
    lastDate: dateColumnValue(st.lastDate),
    days: st.days,
    lastText: st.lastText,
    lastCell: st.lastCell,
    targetDate: dateColumnValue(st.targetDate),
    targetSheet: st.target?.sheet ?? null,
    targetCell: st.target?.cell ?? null,
  };
  // Already handled for this day (a second run the same day).
  if (existing && iso(existing.lastDate) === st.lastDate && ["WRITTEN", "ON_FLAGS_SHEET", "WAITING"].includes(existing.status) && write) return existing.id;

  if (!write) {
    const why =
      ctx.settings.mode !== "WRITE"
        ? "Test mode — nothing written."
        : !writesFor(ctx.settings, s.employeeId)
          ? "Writing isn't switched on for this person yet."
          : 'Needs "Allow writing" on the Microsoft account.';
    const note = `${why} ${st.target ? `Would write in ${st.target.sheet}!${st.target.cell}.` : `Would go on the "${FLAGS_SHEET_NAME}" sheet: ${st.noBoxReason ?? ""}`}`.trim();
    const row = await prisma.misStuckTask.upsert({
      where: key,
      create: { companyId, employeeId: s.employeeId, sourceId: s.id, taskKey: st.taskKey, sinceDate: dateColumnValue(st.since), status: "PREVIEW", note, ...base },
      // Switched back to test mode: a reminder already written stays as it is.
      update: existing && ["WRITTEN", "ON_FLAGS_SHEET", "WAITING", "FAILED"].includes(existing.status) ? { days: st.days, lastDate: base.lastDate, lastText: base.lastText } : { ...base, status: "PREVIEW", note, resolvedAt: null, resolvedNote: null },
    });
    ctx.summary.preview++;
    return row.id;
  }

  const row = await prisma.misStuckTask.upsert({
    where: key,
    create: { companyId, employeeId: s.employeeId, sourceId: s.id, taskKey: st.taskKey, sinceDate: dateColumnValue(st.since), status: "WAITING", ...base },
    update: { ...base, status: "WAITING", resolvedAt: null, resolvedNote: null },
  });
  const giveUpNow = !st.target && !/isn't in the sheet yet|isn't in the next working day's block/.test(st.noBoxReason ?? "");
  await placeReminder(row.id, s, ctx.token, ctx.now, { flagsNow: giveUpNow, note: st.noBoxReason }, ctx.summary);
  if (ctx.settings.emailEmployee && !existing?.emailedAt) {
    const fresh = await prisma.misStuckTask.findUnique({ where: { id: row.id } });
    if (fresh && fresh.status !== "FAILED") {
      const ok = await emailEmployee(companyId, s, fresh).catch((e) => {
        ctx.summary.errors.push(`Email to ${s.employee.firstName}: ${e instanceof Error ? e.message : e}`);
        return false;
      });
      if (ok) {
        ctx.summary.emailed++;
        await prisma.misStuckTask.update({ where: { id: row.id }, data: { emailedAt: ctx.now } });
      }
    }
  }
  return row.id;
}

/**
 * Puts the reminder in its box (when the box exists and is still empty) or on
 * the flags sheet. `flagsNow`: don't wait for the box.
 */
async function placeReminder(
  id: string,
  s: { driveId: string | null; itemId: string | null },
  token: string,
  now: Date,
  opts: { flagsNow: boolean; note?: string | null },
  summary?: StuckRunSummary,
): Promise<void> {
  const rec = await prisma.misStuckTask.findUnique({ where: { id } });
  if (!rec || !s.driveId || !s.itemId) return;
  const text = reminderText({ since: iso(rec.sinceDate)!, days: rec.days });
  const writes = Array.isArray(rec.writes) ? (rec.writes as unknown[]) : [];
  try {
    if (rec.targetSheet && rec.targetCell) {
      const cur = await readCell(token, s.driveId, s.itemId, rec.targetSheet, rec.targetCell);
      const empty = cur.value === null || cur.value === undefined || String(cur.value).trim() === "" || isMailPilotNote(cur.value);
      if (empty) {
        // Keep the box's own font only the first time (an older reminder's red font is ours).
        const prev: CellFont = isMailPilotNote(cur.value) && rec.prevFontColor ? { color: rec.prevFontColor, bold: rec.prevFontBold } : cur.font;
        await writeRange(token, s.driveId, s.itemId, rec.targetSheet, rec.targetCell, [[text]], REMINDER_FONT);
        await prisma.misStuckTask.update({
          where: { id },
          data: {
            status: "WRITTEN",
            note: null,
            prevFontColor: prev.color,
            prevFontBold: prev.bold,
            writes: [...writes, { at: now.toISOString(), sheet: rec.targetSheet, cell: rec.targetCell, text }] as unknown as Prisma.InputJsonValue,
          },
        });
        if (summary) summary.written++;
        return;
      }
      opts = { flagsNow: true, note: "The next working day's box for this task already has the employee's text." };
    }
    if (!opts.flagsNow) {
      await prisma.misStuckTask.update({ where: { id }, data: { status: "WAITING", note: `${opts.note ?? "Waiting for the next working day's box."} MailPilot checks again every 10 minutes; at ${GIVE_UP_HOUR - 12} PM it goes on the "${FLAGS_SHEET_NAME}" sheet instead.` } });
      if (summary) summary.waiting++;
      return;
    }
    // The flags sheet: one row per stuck task, updated while the task stays stuck.
    const flags = await ensureFlagsSheet(token, s.driveId, s.itemId, FLAGS_HEADER);
    const row = rec.flagsRow ?? flags.nextRow;
    const values = [[rec.task, dmy(iso(rec.sinceDate)!), rec.days, `${rec.lastText ?? "pending"} (${dmy(iso(rec.lastDate)!)}, ${rec.sheet}!${rec.lastCell ?? ""})`, rec.targetDate ? dmy(iso(rec.targetDate)!) : "", text]];
    await writeRange(token, s.driveId, s.itemId, FLAGS_SHEET_NAME, `A${row}:F${row}`, values, REMINDER_FONT);
    await prisma.misStuckTask.update({
      where: { id },
      data: {
        status: "ON_FLAGS_SHEET",
        flagsRow: row,
        note: opts.note ?? null,
        writes: [...writes, { at: now.toISOString(), sheet: FLAGS_SHEET_NAME, cell: `A${row}:F${row}`, text }] as unknown as Prisma.InputJsonValue,
      },
    });
    if (summary) summary.onFlagsSheet++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await prisma.misStuckTask.update({ where: { id }, data: { status: e instanceof MisGraphError && e.status === 423 ? "WAITING" : "FAILED", note: msg.slice(0, 1000) } });
    if (summary) summary.errors.push(msg);
  }
}

/**
 * Open records of this file that weren't found stuck today: updated by the
 * employee → RESOLVED (and the reminder tidied up); very old → EXPIRED.
 */
async function resolveFinished(
  companyId: string,
  s: SourceRow,
  sheets: MisSheetInput[],
  ctx: { endDate: string; targetDate: string; seen: Set<string>; token: string; now: Date; summary: StuckRunSummary; phrases: string[] | null },
) {
  const open = await prisma.misStuckTask.findMany({ where: { companyId, sourceId: s.id, status: { in: OPEN } } });
  for (const rec of open) {
    if (ctx.seen.has(rec.id)) continue;
    const last = iso(rec.lastDate)!;
    const upd = findUpdate(sheets, { taskKey: rec.taskKey, layout: rec.layout as StuckTask["layout"] }, last, ctx.targetDate, { phrases: ctx.phrases, sheetName: s.sheetName, dateColumn: s.dateColumn });
    if (upd) {
      await closeRecord(rec.id, s, ctx.token, `Updated on ${dmy(upd.date)}: "${upd.text.slice(0, 120)}"`, ctx.now);
      ctx.summary.resolved++;
    } else if (rec.status === "PREVIEW" && last < ctx.endDate) {
      // A preview that is no longer stuck today (e.g. the threshold changed): drop it.
      await prisma.misStuckTask.update({ where: { id: rec.id }, data: { status: "EXPIRED", resolvedAt: ctx.now, resolvedNote: "No longer stuck." } });
    } else if (last < addDaysTo(ctx.endDate, -EXPIRE_DAYS)) {
      await closeRecord(rec.id, s, ctx.token, `No update for ${EXPIRE_DAYS} days — closed.`, ctx.now, "EXPIRED");
    }
  }
}

/** Closes a record: clears a reminder still in its box, puts the box's font back, marks the flags row. */
export async function closeRecord(id: string, s: { driveId: string | null; itemId: string | null }, token: string | null, note: string, now: Date, status: StuckStatus = "RESOLVED") {
  const rec = await prisma.misStuckTask.findUnique({ where: { id } });
  if (!rec) return;
  const problems: string[] = [];
  if (token && s.driveId && s.itemId) {
    // Every box MailPilot wrote in for this task (one per day while it stayed stuck).
    const boxes = (Array.isArray(rec.writes) ? (rec.writes as { sheet?: string; cell?: string }[]) : []).filter((w) => w.sheet && w.cell && w.sheet !== FLAGS_SHEET_NAME);
    const done = new Set<string>();
    for (const w of boxes) {
      const k = `${w.sheet}!${w.cell}`;
      if (done.has(k)) continue;
      done.add(k);
      try {
        const cur = await readCell(token, s.driveId, s.itemId, w.sheet!, w.cell!);
        const font = { color: rec.prevFontColor, bold: rec.prevFontBold };
        if (isMailPilotNote(cur.value)) await writeRange(token, s.driveId, s.itemId, w.sheet!, w.cell!, [[""]]);
        await setFont(token, s.driveId, s.itemId, w.sheet!, w.cell!, font);
      } catch (e) {
        problems.push(`${k}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (rec.flagsRow) {
      await writeRange(token, s.driveId, s.itemId, FLAGS_SHEET_NAME, `F${rec.flagsRow}`, [[`${status === "RESOLVED" ? "Resolved" : "Closed"} — ${note}`]], { color: "#15803D", bold: false }).catch((e) =>
        problems.push(`flags row: ${e instanceof Error ? e.message : e}`),
      );
      await setFont(token, s.driveId, s.itemId, FLAGS_SHEET_NAME, `A${rec.flagsRow}:E${rec.flagsRow}`, { color: "#6B7280", bold: false }).catch(() => undefined);
    }
  }
  await prisma.misStuckTask.update({
    where: { id },
    data: { status, resolvedAt: now, resolvedNote: `${note}${problems.length ? ` (couldn't tidy the file: ${problems.join("; ").slice(0, 400)})` : ""}`.slice(0, 1000) },
  });
}

/** "Close" on the Stuck Tasks page (HR decided it's fine). */
export async function dismissStuckTask(companyId: string, id: string, actorName: string) {
  const rec = await prisma.misStuckTask.findFirst({ where: { id, companyId } });
  if (!rec) throw new StuckError(404, "Not found.");
  if (!OPEN.includes(rec.status as StuckStatus)) throw new StuckError(409, "Already closed.");
  const src = await prisma.misSource.findUnique({ where: { id: rec.sourceId }, select: { driveId: true, itemId: true } });
  const conn = await prisma.misConnection.findUnique({ where: { companyId } });
  const token = conn && scopesAllowWrite(conn.scopes) && rec.status !== "PREVIEW" ? await getMisAccessToken(companyId).catch(() => null) : null;
  await closeRecord(id, src ?? { driveId: null, itemId: null }, token, `Closed by ${actorName}.`, new Date());
}

/**
 * Every 10 minutes: reminders waiting for their box. Writes as soon as the
 * box appears empty; at GIVE_UP_HOUR on the target day, the flags sheet.
 */
export async function retryWaiting(companyId: string, now = new Date()) {
  const waiting = await prisma.misStuckTask.findMany({ where: { companyId, status: "WAITING" } });
  if (!waiting.length) return 0;
  const conn = await prisma.misConnection.findUnique({ where: { companyId } });
  if (!conn || !scopesAllowWrite(conn.scopes)) return 0;
  const token = await getMisAccessToken(companyId);
  const settings = await getStuckSettings(companyId);
  const cal = await getWorkCalendar(companyId);
  const sources = new Map((await loadSources(companyId, [...new Set(waiting.map((w) => w.sourceId))])).map((s) => [s.id, s]));
  let done = 0;
  for (const rec of waiting) {
    const s = sources.get(rec.sourceId);
    if (!s || !s.driveId || !s.itemId) continue;
    const targetDate = iso(rec.targetDate) ?? businessDateString(now);
    const giveUp = now.getTime() >= startOfBusinessDay(targetDate).getTime() + GIVE_UP_HOUR * 3600_000;
    try {
      if (!rec.targetCell && !giveUp) {
        // Has the box appeared? Re-read and look again for this task.
        const pcal = forPerson(cal, s.employee);
        const sheets = await readWorkbook(token, s.driveId, s.itemId, [iso(rec.lastDate)!, targetDate], s.sheetName);
        const st = findStuckTasks(sheets, {
          endDate: iso(rec.lastDate)!,
          targetDate,
          threshold: 2,
          phrases: phraseList(settings),
          isSkipDay: (d) => !isWorkingDay(d, pcal),
          sheetName: s.sheetName,
          dateColumn: s.dateColumn,
        }).find((x) => x.taskKey === rec.taskKey);
        if (!st?.target) continue;
        await prisma.misStuckTask.update({ where: { id: rec.id }, data: { targetSheet: st.target.sheet, targetCell: st.target.cell } });
      }
      await placeReminder(rec.id, s, token, now, { flagsNow: giveUp, note: giveUp ? "The next working day's box wasn't there by 6 PM." : rec.note });
      done++;
    } catch (e) {
      console.error("[Stuck] retry failed:", e instanceof Error ? e.message : e);
    }
  }
  return done;
}

/** Scheduler entry point (every 10 minutes): the daily run at the deadline, and waiting reminders. */
export async function runDueStuckTasks(now = new Date()) {
  const all = await prisma.misStuckSettings.findMany({ where: { mode: { not: "OFF" } } });
  for (const s of all) {
    try {
      const cal = await getWorkCalendar(s.companyId);
      const today = businessDateString(now);
      const f = misFocusDates(now, cal);
      const dl = deadlineFor(f.yesterday, cal);
      if (dl.day === today && now >= dl.at && s.lastRunDate !== today) await runStuckTasks(s.companyId, { trigger: "SCHEDULE", now });
      if (s.mode === "WRITE") await retryWaiting(s.companyId, now);
    } catch (e) {
      console.error(`[Stuck] scheduled run failed for ${s.companyId}:`, e instanceof Error ? e.message : e);
    }
  }
}

// ---------------------------------------------------------------------------
// Emails and lists
// ---------------------------------------------------------------------------

const escHtml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function buildStuckEmail(
  p: { first: string; fileName: string | null; webUrl: string | null },
  t: { task: string; sinceDate: string; days: number; lastText: string | null; status: string; targetDate: string | null; targetSheet: string | null; targetCell: string | null },
) {
  const where =
    t.status === "WRITTEN" && t.targetCell
      ? `MailPilot has written a red reminder in the ${t.targetDate ? dmy(t.targetDate) : "next working day"} box for this task (sheet "${t.targetSheet}", cell ${t.targetCell}).`
      : t.status === "ON_FLAGS_SHEET"
        ? `MailPilot has added it in red on the "${FLAGS_SHEET_NAME}" sheet of your MIS file.`
        : `MailPilot will add a red reminder in your MIS for ${t.targetDate ? dmy(t.targetDate) : "the next working day"}.`;
  const subject = `MIS: "${t.task.slice(0, 60)}" pending for ${t.days} working days — please update`;
  const text = [
    `Dear ${p.first},`,
    "",
    `In your MIS${p.fileName ? ` (${p.fileName})` : ""}, the task "${t.task}" has been marked "${t.lastText ?? "to be done"}" every working day since ${dmy(t.sinceDate)} — ${t.days} working days.`,
    where,
    "",
    "Please complete the task, or write its actual status in your MIS (what is done, what is waiting and on whom).",
    p.webUrl ? `Open your MIS: ${p.webUrl}` : "",
    "",
    "Regards,",
    "MIS — Farsight Group",
  ].join("\n");
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111;line-height:1.55">
<p>Dear ${escHtml(p.first)},</p>
<p>In your MIS${p.fileName ? ` (<b>${escHtml(p.fileName)}</b>)` : ""}, the task <b>"${escHtml(t.task)}"</b> has been marked <span style="color:#C00000;font-weight:700">"${escHtml(t.lastText ?? "to be done")}"</span> every working day since <b>${dmy(t.sinceDate)}</b> — <b>${t.days} working days</b>.</p>
<p>${escHtml(where)}</p>
<p>Please complete the task, or write its actual status in your MIS (what is done, what is waiting and on whom).</p>
${p.webUrl ? `<p><a href="${escHtml(p.webUrl)}" style="color:#1d4ed8">Open your MIS</a></p>` : ""}
<p>Regards,<br/>MIS — Farsight Group</p></div>`;
  return { subject, text, html };
}

async function emailEmployee(companyId: string, s: SourceRow, rec: { task: string; sinceDate: Date; days: number; lastText: string | null; status: string; targetDate: Date | null; targetSheet: string | null; targetCell: string | null }): Promise<boolean> {
  const { deliver, parseEmailList, senderStatus } = await import("./misEmail");
  const to = parseEmailList(s.employee.contactEmail ?? (s.employee.email.includes("@") ? s.employee.email : null));
  if (!to.length) return false;
  const sender = await senderStatus(companyId);
  if (!sender.canSend) throw new Error(sender.problem ?? "Email sending isn't set up.");
  const mail = buildStuckEmail(
    { first: s.employee.firstName, fileName: s.fileName, webUrl: s.webUrl ?? s.shareUrl },
    { ...rec, sinceDate: iso(rec.sinceDate)!, targetDate: iso(rec.targetDate) },
  );
  await deliver(companyId, { to, subject: mail.subject, html: mail.html, text: mail.text });
  await prisma.misEmailLog
    .create({ data: { companyId, runId: `stuck-${Date.now()}`, runDate: businessDateString(), trigger: "SCHEDULE", kind: "STUCK", employeeId: s.employeeId, toEmail: to.join(", "), subject: mail.subject, status: "SENT" } })
    .catch(() => undefined);
  return true;
}

export interface StuckListItem {
  id: string;
  employeeId: string;
  name: string;
  file: string;
  fileUrl: string | null;
  task: string;
  sinceDate: string;
  lastDate: string;
  days: number;
  lastText: string | null;
  lastCell: string | null;
  sheet: string;
  status: StuckStatus;
  targetDate: string | null;
  targetSheet: string | null;
  targetCell: string | null;
  flagsRow: number | null;
  note: string | null;
  emailedAt: string | null;
  resolvedAt: string | null;
  resolvedNote: string | null;
}

/** Open stuck tasks (for HR's 12:00 summary), WRITE mode only — previews are for admins. */
export async function openStuckForHr(companyId: string): Promise<StuckListItem[]> {
  return (await listStuck(companyId)).tasks.filter((t) => ["WRITTEN", "ON_FLAGS_SHEET", "WAITING", "FAILED"].includes(t.status));
}

/** Everything the Stuck Tasks page shows. */
export async function listStuck(companyId: string, now = new Date()) {
  const settings = await getStuckSettings(companyId);
  const conn = await prisma.misConnection.findUnique({ where: { companyId } });
  const since = new Date(now.getTime() - 30 * 86400_000);
  const rows = await prisma.misStuckTask.findMany({
    where: { companyId, OR: [{ status: { in: OPEN } }, { resolvedAt: { gte: since } }] },
    orderBy: [{ days: "desc" }, { sinceDate: "asc" }],
    take: 500,
  });
  const sources = await prisma.misSource.findMany({
    where: { companyId },
    select: { id: true, label: true, fileName: true, webUrl: true, shareUrl: true, employeeId: true, employee: { select: { firstName: true, lastName: true, status: true, misWeeklySince: true, misExempt: true } } },
  });
  const src = new Map(sources.map((s) => [s.id, s]));
  const people = new Map<string, string>();
  for (const s of sources) if (s.employee.status !== "SUSPENDED" && !s.employee.misWeeklySince && !s.employee.misExempt) people.set(s.employeeId, `${s.employee.firstName} ${s.employee.lastName}`.trim());
  const tasks: StuckListItem[] = rows
    .filter((r) => src.has(r.sourceId))
    .map((r) => {
      const s = src.get(r.sourceId)!;
      return {
        id: r.id,
        employeeId: r.employeeId,
        name: `${s.employee.firstName} ${s.employee.lastName}`.trim(),
        file: s.fileName ?? s.label,
        fileUrl: s.webUrl ?? s.shareUrl,
        task: r.task,
        sinceDate: iso(r.sinceDate)!,
        lastDate: iso(r.lastDate)!,
        days: r.days,
        lastText: r.lastText,
        lastCell: r.lastCell,
        sheet: r.sheet,
        status: r.status as StuckStatus,
        targetDate: iso(r.targetDate),
        targetSheet: r.targetSheet,
        targetCell: r.targetCell,
        flagsRow: r.flagsRow,
        note: r.note,
        emailedAt: r.emailedAt?.toISOString() ?? null,
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
        resolvedNote: r.resolvedNote,
      };
    });
  return {
    settings: {
      mode: settings.mode as StuckMode,
      writeAll: settings.writeAll,
      writeFor: writeForList(settings),
      threshold: settings.threshold,
      phrases: settings.phrases ?? "",
      defaultPhrases: DEFAULT_PENDING_PHRASES.join("\n"),
      emailEmployee: settings.emailEmployee,
      lastRunAt: settings.lastRunAt?.toISOString() ?? null,
      lastRunSummary: settings.lastRunSummary as unknown as StuckRunSummary | null,
    },
    connection: conn ? { accountEmail: conn.accountEmail, status: conn.status, canWrite: scopesAllowWrite(conn.scopes) } : null,
    people: [...people].map(([employeeId, name]) => ({ employeeId, name })).sort((a, b) => a.name.localeCompare(b.name)),
    tasks,
  };
}
