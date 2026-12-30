import { getPayrollEmail, savePayrollEmail, sendPayrollEmailNow } from "../services/payrollEmail";
import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { requireMinRole } from "../middleware/rbac";
import {
  MisError,
  createMisSource,
  deleteMisSource,
  disconnectMis,
  getMisConnection,
  importMisRows,
  listMisSources,
  runMisChecks,
  updateMisSource,
} from "../services/misService";
import { MisGraphError, buildMisAuthUrl, scopesAllowWrite } from "../services/misMicrosoft";
import { StuckError, dismissStuckTask, listStuck, runStuckTasks, updateStuckSettings } from "../services/misStuckJob";
import { getMisHealth, recheckDays } from "../services/misHealth";
import { AttendanceError, attendanceXlsx, getAttendanceMonth } from "../services/attendance";
import { NUMBER_FIELDS, SalaryError, addAdvance, addSalaryPerson, applySalaryImport, clearOtherDays, removeAdvance, savePersonInfo, setMisNeeded, setAdvance, savePayrollLinks, getSalaryMonth, previewSalaryFile, salaryXlsx, saveSalaryEntry, setSalaryHidden } from "../services/salary";
import { prisma } from "../lib/db";
import { getMisDaysForEmployee } from "../services/msiService";
import { CircleError, circleWorkbook, getCircleMonth, setCircleMark } from "../services/misCircle";
import { HolidayError, MARKET_HOLIDAYS, MARKET_HOLIDAY_SOURCE, MIS_DEADLINE_TIME, invalidateWorkCalendar, listHolidays, setHoliday } from "../services/workCalendar";
import { emitToCompany } from "../sockets";
import { deleteIntimationReport, intimationImage, listIntimationReports, uploadIntimationReport } from "../services/misIntimation";
import { applyMasterList, parseMasterList, planMasterList } from "../services/misMasterList";
import { cancelCompanyEmail, createCompanyEmail, listCompanyEmails, sendCompanyEmailTest } from "../services/companyEmail";
import { WeeklyError, deleteWeeklyReport, listWeekly, setWeekly, uploadWeeklyReport, weeklyReportFile } from "../services/misWeekly";
import { setAttendanceDay,
  LeaveError,
  createLeave,
  deleteLeave,
  formScript,
  getLeaveSettings,
  listLeaves,
  receiveFormRows,
  rotateLeaveToken,
  setSaturdaysOff,
  setSaturdayRule,
  updateLeave,
  updateLeaveSettings,
} from "../services/misLeave";
import {
  MisEmailError,
  bulkSetEmails,
  getEmailSettings,
  listRecipients,
  previewEmail,
  recentEmailLog,
  rotateCronToken,
  runMisEmails,
  senderStatus,
  setRecipientEmail,
  triggerFromCron,
  updateEmailSettings,
} from "../services/misEmail";

/**
 * MIS auto-check — /api/mis
 *
 *   GET    /connection              Microsoft account used to read MIS sheets     (Admin+)
 *   POST   /connection/start        -> { authUrl } to connect it                  (Admin+)
 *   DELETE /connection              disconnect                                   (Admin+)
 *   GET    /sources                 every linked MIS spreadsheet + today's result (Admin+)
 *   POST   /sources                 { employeeId, label, shareUrl, sheetName?, requiredColumns? }
 *   PATCH  /sources/:id             same fields, all optional; requiredColumns: [] = automatic
 *   DELETE /sources/:id
 *   POST   /import                  { rows: [{ name, url, checkedBy?, approvedBy?, username? }] } (Admin+)
 *   POST   /master-list/preview     { file: { fileName, dataBase64 } } — what the master list Excel would change (Admin+)
 *   POST   /master-list/apply       { file, removeOldFiles? } — apply it (Admin+)
 *   POST   /check                   { employeeId? } re-read now                  (Admin+)
 *   POST   /me/check                re-read the caller's own MIS now             (any employee)
 *   GET    /circle?month=YYYY-MM    monthly Circle Report (red circles, salary deduction)  (Admin+)
 *   GET    /circle/export?month=&employeeId=  Excel file (everyone, or one person) (Admin+)
 *   PUT    /circle/mark             { employeeId, date, code|null, note? } override one cell (Admin+)
 *   GET    /me/circle?month=        the caller's own row                          (any employee)
 *   GET    /me/circle/export?month= the caller's own Excel file                   (any employee)
 *   GET    /holidays?year=          NSE trading holidays + company holidays      (any employee)
 *   PUT    /holidays                { date, name?, isOff } add / switch a holiday  (Admin+)
 *   DELETE /holidays/:date          back to the default for that date            (Admin+)
 *   GET    /email                   MIS emails: settings, sender, recipients, timer links (Admin+)
 *   PUT    /email/settings          { enabled, warnEnabled, warnTime, resultEnabled, audience, hrSummary, hrEmails, intro, footer }
 *   PUT    /email/recipients/:id    { email|null } one person's email address     (Admin+)
 *   POST   /email/recipients/bulk   { rows: [{ name, email }] }                   (Admin+)
 *   GET    /email/preview?kind=warn|result&employeeId=  that person's email    (Admin+)
 *   POST   /email/test              { to, kind } one sample email                (Admin+)
 *   POST   /email/send-now          { kind } send the warning / result now       (Admin+)
 *   GET    /stuck                   Stuck-Task Red Flag: settings + stuck tasks  (Admin+)
 *   PUT    /stuck/settings          { mode, writeAll, writeFor, threshold, phrases, emailEmployee } (Admin+)
 *   POST   /stuck/run               find stuck tasks now (writes only in WRITE mode) (Admin+)
 *   POST   /stuck/:id/close         HR closes one (clears MailPilot's reminder)   (Admin+)
 *   POST   /email/cron-token        new secret link (old one stops working)      (Admin+)
 *   GET    /email/log               what was sent                                (Admin+)
 *   GET|POST /email/cron/:token?type=warn|result  for cron-job.org — no login; the token is the secret
 *   GET    /leaves?from=&to=        leave records + people + form script        (Admin+)
 *   POST   /leaves                  { employeeId, from, to, type, status, reason } add by hand (Admin+)
 *   PATCH  /leaves/:id              edit (person, dates, type, status, reason)   (Admin+)
 *   DELETE /leaves/:id                                                           (Admin+)
 *   PUT    /leaves/settings         { noticeDays }                               (Admin+)
 *   PUT    /leaves/saturdays-off    { employeeId, rule: SECOND|TWO|ALL } (or { off }) Saturday rule (Admin+)
 *   POST   /leaves/token            new secret form link                         (Admin+)
 *   POST   /leaves/form/:token      { mode, rows } from the Google form script — no login
 *   GET    /weekly                  weekly reporters + their weekly reports       (Admin+)
 *   PUT    /weekly/person           { employeeId, on } make someone a weekly reporter (Admin+)
 *   POST   /weekly/upload           { employeeId, file } this week's report       (Admin+)
 *   DELETE /weekly/:id · GET /weekly/:id/download                                 (Admin+)
 */
export const misRouter = Router();

const OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET as string;

function handle(res: Response, e: unknown) {
  if (e instanceof MisError || e instanceof MisGraphError || e instanceof CircleError || e instanceof HolidayError || e instanceof MisEmailError || e instanceof LeaveError || e instanceof WeeklyError || e instanceof StuckError || e instanceof AttendanceError || e instanceof SalaryError)
    return res.status(e.status).json({ error: e.message });
  console.error("[MIS] request failed:", e);
  return res.status(500).json({ error: "Something went wrong. Please try again." });
}

/** The admin site that started the connect flow — only an allowed CORS origin, so the callback can't be used as an open redirect. */
function allowedReturnOrigin(req: Request): string | null {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
  const allowed = (process.env.CORS_ORIGIN ?? "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  if (origin && (allowed.length === 0 || allowed.includes(origin.replace(/\/$/, "")))) return origin.replace(/\/$/, "");
  return process.env.ADMIN_APP_URL?.replace(/\/$/, "") ?? allowed[0] ?? null;
}

misRouter.get("/connection", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await getMisConnection(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/connection/start", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    // Editing files (Stuck-Task Red Flag) is asked for only with "Allow writing" — and kept on a later reconnect.
    const current = await prisma.misConnection.findUnique({ where: { companyId: req.user!.companyId }, select: { scopes: true } });
    const write = req.body?.write === true || scopesAllowWrite(current?.scopes);
    const state = jwt.sign(
      {
        purpose: "mis",
        employeeId: req.user!.employeeId,
        companyId: req.user!.companyId,
        returnTo: allowedReturnOrigin(req),
        page: req.body?.page === "mis-email" ? "mis-email" : req.body?.page === "mis-stuck" ? "mis-stuck" : "employees",
        write,
      },
      OAUTH_STATE_SECRET,
      { expiresIn: "10m" },
    );
    return res.json({ authUrl: buildMisAuthUrl(state, { write }) });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/connection", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await disconnectMis(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/sources", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json({ sources: await listMisSources(req.user!.companyId) });
  } catch (e) {
    return handle(res, e);
  }
});

const sourceSchema = z.object({
  employeeId: z.string().uuid().optional(),
  label: z.string().max(80).optional(),
  shareUrl: z.string().max(4000).optional(),
  sheetName: z.string().max(120).nullish(),
  dateColumn: z.string().max(120).nullish(),
  requiredColumns: z.array(z.string().max(300)).max(300).nullish(),
  checkedBy: z.string().max(80).nullish(),
  approvedBy: z.string().max(80).nullish(),
});

const importSchema = z.object({
  rows: z
    .array(
      z.object({
        name: z.string().max(200),
        url: z.string().max(4000),
        checkedBy: z.string().max(80).nullish(),
        approvedBy: z.string().max(80).nullish(),
        username: z.string().max(80).nullish(),
      }),
    )
    .min(1)
    .max(300),
});

misRouter.post("/import", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = importSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Nothing to import — paste rows with a name and a link." });
  try {
    return res.json({ results: await importMisRows(req.user!.companyId, body.data.rows) });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/sources", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = sourceSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    const id = await createMisSource(req.user!.companyId, body.data);
    return res.status(201).json({ id });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.patch("/sources/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = sourceSchema.safeParse(req.body);
  if (!body.success || !z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({ error: "Invalid request." });
  try {
    await updateMisSource(req.user!.companyId, req.params.id, body.data);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/sources/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  if (!z.string().uuid().safeParse(req.params.id).success) return res.status(404).json({ error: "MIS file not found." });
  try {
    await deleteMisSource(req.user!.companyId, req.params.id);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

/** Waits for a check, but never longer than `ms` — the result lands via msi:updated anyway. */
async function withinMs(p: Promise<unknown>, ms: number) {
  await Promise.race([p.catch((e) => console.error("[MIS] check failed:", e)), new Promise((r) => setTimeout(r, ms))]);
}

misRouter.post("/check", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const employeeId = typeof req.body?.employeeId === "string" ? req.body.employeeId : undefined;
  try {
    await withinMs(runMisChecks(req.user!.companyId, { employeeId, force: true }), 25_000);
    return res.json({ sources: await listMisSources(req.user!.companyId) });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/me/check", requireAuth, async (req, res) => {
  try {
    // Not forced: a source read less than a minute ago is not read again.
    await withinMs(runMisChecks(req.user!.companyId, { employeeId: req.user!.employeeId }), 20_000);
    const misDays = await getMisDaysForEmployee({ employeeId: req.user!.employeeId, companyId: req.user!.companyId });
    return res.json({ misDays });
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Circle Report
// ---------------------------------------------------------------------------

const monthParam = (req: Request) => (typeof req.query.month === "string" ? req.query.month : undefined);

misRouter.get("/circle", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await getCircleMonth(req.user!.companyId, monthParam(req)));
  } catch (e) {
    return handle(res, e);
  }
});

/** Sends the month (everyone, or one person) as an .xlsx download. */
async function sendCircleExcel(req: Request, res: Response, employeeId?: string) {
  const data = await getCircleMonth(req.user!.companyId, monthParam(req), { employeeId });
  if (employeeId && data.rows.length === 0) throw new CircleError(404, "This person isn't on the Circle Report.");
  const person = employeeId ? data.rows[0].name : undefined;
  const file = circleWorkbook(data, { person });
  const safe = (t: string) => t.replace(/[^\w .-]+/g, " ").replace(/\s+/g, " ").trim();
  const name = `MIS CIRCLE REPORT ${data.month}${person ? ` - ${safe(person.toUpperCase())}` : ""}.xlsx`;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Length", String(file.length));
  res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  res.setHeader("Cache-Control", "private, no-store");
  return res.end(file);
}

misRouter.get("/circle/export", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const employeeId = typeof req.query.employeeId === "string" && req.query.employeeId ? req.query.employeeId : undefined;
    if (employeeId && !z.string().uuid().safeParse(employeeId).success) return res.status(400).json({ error: "Invalid person." });
    return await sendCircleExcel(req, res, employeeId);
  } catch (e) {
    return handle(res, e);
  }
});

const markSchema = z.object({
  employeeId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  code: z.string().max(5).nullable(),
  note: z.string().max(300).nullish(),
});

misRouter.put("/circle/mark", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = markSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    await setCircleMark(req.user!.companyId, req.user!.employeeId, body.data);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/me/circle", requireAuth, async (req, res) => {
  try {
    const data = await getCircleMonth(req.user!.companyId, monthParam(req), { employeeId: req.user!.employeeId });
    return res.json({ ...data, row: data.rows[0] ?? null });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/me/circle/export", requireAuth, async (req, res) => {
  try {
    return await sendCircleExcel(req, res, req.user!.employeeId);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Holidays (working calendar)
// ---------------------------------------------------------------------------

misRouter.get("/holidays", requireAuth, async (req, res) => {
  try {
    const y = Number(typeof req.query.year === "string" ? req.query.year : new Date().getFullYear());
    if (!Number.isInteger(y) || y < 2020 || y > 2100) return res.status(400).json({ error: "Invalid year." });
    return res.json({
      year: y,
      holidays: await listHolidays(req.user!.companyId, y),
      source: MARKET_HOLIDAY_SOURCE,
      weeklyOff: "Every Sunday, and the 2nd Saturday of every month.",
    });
  } catch (e) {
    return handle(res, e);
  }
});

const holidaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  name: z.string().max(120).nullish(),
  isOff: z.boolean(),
});

misRouter.put("/holidays", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = holidaySchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    await setHoliday(req.user!.companyId, req.user!.employeeId, body.data);
    emitToCompany(req.user!.companyId, "msi:updated", { source: "mis-holidays" });
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/holidays/:date", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const date = String(req.params.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Invalid date." });
  try {
    // Built-in holiday: switched back on; company holiday: removed.
    await setHoliday(req.user!.companyId, req.user!.employeeId, MARKET_HOLIDAYS[date] ? { date, isOff: true, name: null } : { date, isOff: false });
    emitToCompany(req.user!.companyId, "msi:updated", { source: "mis-holidays" });
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Nightly MIS email
// ---------------------------------------------------------------------------

/** Public URL of this backend (behind Render's proxy). */
function apiBase(req: Request): string {
  const env = process.env.PUBLIC_API_URL ?? process.env.RENDER_EXTERNAL_URL;
  if (env) return env.replace(/\/$/, "");
  return `${req.protocol}://${req.get("host")}`;
}

misRouter.get("/email", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const companyId = req.user!.companyId;
    const [settings, sender, recipients] = await Promise.all([getEmailSettings(companyId), senderStatus(companyId), listRecipients(companyId)]);
    const { cronToken, ...rest } = settings;
    const base = `${apiBase(req)}/api/mis/email/cron/${cronToken}`;
    return res.json({
      settings: rest,
      sender,
      recipients,
      cronUrls: { warn: `${base}?type=warn`, result: `${base}?type=result` },
      deadlineTime: MIS_DEADLINE_TIME,
      timezone: "Asia/Kolkata",
    });
  } catch (e) {
    return handle(res, e);
  }
});

const emailSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  warnEnabled: z.boolean().optional(),
  warnTime: z.string().max(5).optional(),
  resultEnabled: z.boolean().optional(),
  audience: z.enum(["ALL", "ISSUES"]).optional(),
  skipOffDays: z.boolean().optional(),
  hrSummary: z.boolean().optional(),
  hrEmails: z.string().max(2000).nullish(),
  subject: z.string().max(150).nullish(),
  intro: z.string().max(2000).nullish(),
  footer: z.string().max(1000).nullish(),
});

misRouter.put("/email/settings", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = emailSettingsSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid settings." });
  try {
    const s = await updateEmailSettings(req.user!.companyId, req.user!.employeeId, body.data);
    const { cronToken: _t, ...rest } = s;
    return res.json({ settings: rest });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/email/recipients/:employeeId", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ email: z.string().max(200).nullable() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    await setRecipientEmail(req.user!.companyId, String(req.params.employeeId), body.data.email);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/email/recipients/bulk", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ rows: z.array(z.object({ name: z.string().max(200), email: z.string().max(200) })).max(500) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    return res.json(await bulkSetEmails(req.user!.companyId, body.data.rows));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/email/preview", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const employeeId = typeof req.query.employeeId === "string" && req.query.employeeId ? req.query.employeeId : undefined;
    const kind = req.query.kind === "warn" ? "WARN" : "RESULT";
    return res.json(await previewEmail(req.user!.companyId, kind, employeeId));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/email/test", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ to: z.string().max(200), employeeId: z.string().uuid().optional(), kind: z.enum(["warn", "result"]).default("result") }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Enter the email address to send the test to." });
  try {
    return res.json(
      await runMisEmails(req.user!.companyId, { kind: body.data.kind === "warn" ? "WARN" : "RESULT", trigger: "TEST", testTo: body.data.to, employeeId: body.data.employeeId }),
    );
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/email/send-now", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const companyId = req.user!.companyId;
    const sender = await senderStatus(companyId);
    if (!sender.canSend) return res.status(409).json({ error: sender.problem ?? "Email sending isn't set up." });
    const kind = req.body?.kind === "warn" ? "WARN" : "RESULT";
    void runMisEmails(companyId, { kind, trigger: "MANUAL" }).catch((e) => console.error("[MIS email] manual run failed:", e instanceof Error ? e.message : e));
    return res.status(202).json({
      accepted: true,
      note: `Sending the ${kind === "WARN" ? "warning" : "result"} emails now — about 3 seconds per person. The log below updates as they go.`,
    });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/email/cron-token", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const s = await rotateCronToken(req.user!.companyId);
    const base = `${apiBase(req)}/api/mis/email/cron/${s.cronToken}`;
    return res.json({ cronUrls: { warn: `${base}?type=warn`, result: `${base}?type=result` } });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/email/log", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json({ log: await recentEmailLog(req.user!.companyId) });
  } catch (e) {
    return handle(res, e);
  }
});

// cron-job.org (or any outside scheduler) — no login, the token in the URL is the secret.
misRouter.all("/email/cron/:token", async (req, res) => {
  try {
    const type = typeof req.query.type === "string" ? req.query.type : undefined;
    const r = await triggerFromCron(String(req.params.token), { type, force: req.query.force === "1" });
    return res.status(r.accepted ? 202 : 200).json(r);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Leave records (Google leave form)
// ---------------------------------------------------------------------------

async function leaveFormUrl(req: Request, companyId: string) {
  const s = await getLeaveSettings(companyId);
  return `${apiBase(req)}/api/mis/leaves/form/${s.token}`;
}

misRouter.get("/leaves", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const companyId = req.user!.companyId;
    const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : undefined);
    const data = await listLeaves(companyId, { from: q("from"), to: q("to") });
    const url = await leaveFormUrl(req, companyId);
    return res.json({ ...data, formUrl: url, script: formScript(url, q("gid")) });
  } catch (e) {
    return handle(res, e);
  }
});

const leaveSchema = z.object({
  employeeId: z.string().uuid().nullable().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  type: z.enum(["PLANNED", "EMERGENCY", "ABSENT", "SATURDAY_OFF"]).optional(),
  status: z.enum(["APPROVED", "REJECTED"]).optional(),
  reason: z.string().max(2000).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});

const leaveChanged = (companyId: string) => emitToCompany(companyId, "msi:updated", { source: "mis-leave" });

misRouter.post("/leaves", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = leaveSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid leave." });
  try {
    const l = await createLeave(req.user!.companyId, req.user!.employeeId, body.data);
    leaveChanged(req.user!.companyId);
    return res.status(201).json({ id: l.id });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.patch("/leaves/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = leaveSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid leave." });
  try {
    await updateLeave(req.user!.companyId, req.user!.employeeId, String(req.params.id), body.data);
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/leaves/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await deleteLeave(req.user!.companyId, String(req.params.id));
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/leaves/settings", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ noticeDays: z.number().int().min(0).max(30) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Notice days must be a whole number from 0 to 30." });
  try {
    await updateLeaveSettings(req.user!.companyId, body.data);
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/leaves/saturdays-off", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z
    .object({ employeeId: z.string().uuid(), off: z.boolean().optional(), rule: z.enum(["SECOND", "TWO", "ALL"]).optional() })
    .refine((b) => b.off !== undefined || b.rule !== undefined)
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    if (body.data.rule) await setSaturdayRule(req.user!.companyId, req.user!.employeeId, body.data.employeeId, body.data.rule);
    else await setSaturdaysOff(req.user!.companyId, req.user!.employeeId, body.data.employeeId, body.data.off!);
    invalidateWorkCalendar(req.user!.companyId);
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/leaves/token", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await rotateLeaveToken(req.user!.companyId);
    return res.json({ formUrl: await leaveFormUrl(req, req.user!.companyId) });
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Daily intimation report (photo → leave records)
// ---------------------------------------------------------------------------

misRouter.get("/leaves/intimation", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json({ reports: await listIntimationReports(req.user!.companyId) });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/leaves/intimation", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z
    .object({ file: z.object({ fileName: z.string().min(1).max(500), dataBase64: z.string().min(1) }), reportDate: z.string().max(10).nullish() })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the photo of the report." });
  try {
    const r = await uploadIntimationReport(req.user!.companyId, req.user!.employeeId, body.data);
    leaveChanged(req.user!.companyId);
    return res.status(201).json(r);
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/leaves/intimation/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await deleteIntimationReport(req.user!.companyId, String(req.params.id));
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/leaves/intimation/:id/image", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const f = await intimationImage(req.user!.companyId, String(req.params.id));
    res.setHeader("Content-Type", f.fileType);
    res.setHeader("Content-Disposition", `inline; filename="${f.fileName.replace(/[^\w.\- ()]/g, "_")}"`);
    return res.send(f.data);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Weekly reporters (a weekly PDF instead of a daily MIS)
// ---------------------------------------------------------------------------

misRouter.get("/weekly", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await listWeekly(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/weekly/person", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ employeeId: z.string().uuid(), on: z.boolean() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid request." });
  try {
    await setWeekly(req.user!.companyId, req.user!.employeeId, body.data.employeeId, body.data.on);
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/weekly/upload", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ employeeId: z.string().uuid(), file: z.object({ fileName: z.string().min(1).max(500), dataBase64: z.string().min(1) }) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the person and the file." });
  try {
    const r = await uploadWeeklyReport(req.user!.companyId, req.user!.employeeId, body.data);
    leaveChanged(req.user!.companyId);
    return res.status(201).json(r);
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/weekly/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await deleteWeeklyReport(req.user!.companyId, req.user!.employeeId, String(req.params.id));
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/weekly/:id/download", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const f = await weeklyReportFile(req.user!.companyId, String(req.params.id));
    res.setHeader("Content-Type", f.fileType);
    res.setHeader("Content-Disposition", `attachment; filename="${f.fileName.replace(/[^\w.\- ()]/g, "_")}"`);
    return res.send(f.data);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Custom email to everyone (now or at a set time)
// ---------------------------------------------------------------------------

misRouter.get("/company-email", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await listCompanyEmails(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

const companyEmailSchema = z.object({
  subject: z.string().max(200),
  body: z.string().max(20000),
  audience: z.enum(["ALL", "MIS", "MAILBOX", "CHOSEN"]),
  employeeIds: z.array(z.string().uuid()).max(1000).optional(),
  sendAt: z.string().max(40).nullish(),
});

misRouter.post("/company-email", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = companyEmailSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Write the subject and message, and choose who gets it." });
  try {
    return res.status(201).json(await createCompanyEmail(req.user!.companyId, req.user!.employeeId, body.data));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/company-email/test", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ subject: z.string().max(200), body: z.string().max(20000), to: z.string().max(500) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Write the subject and message first." });
  try {
    return res.json(await sendCompanyEmailTest(req.user!.companyId, body.data));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/company-email/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await cancelCompanyEmail(req.user!.companyId, String(req.params.id));
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

// From the Google form's Apps Script — no login; the token in the URL is the secret.
misRouter.post("/leaves/form/:token", async (req, res) => {
  const body = z.object({ mode: z.string().max(20).optional(), rows: z.array(z.record(z.string(), z.unknown())).max(5000) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Expected { rows: [...] }." });
  try {
    const r = await receiveFormRows(String(req.params.token), body.data.rows, body.data.mode ?? "submit");
    return res.json(r);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Master list (the company's Excel list of every employee's MIS file)
// ---------------------------------------------------------------------------

const masterBody = z.object({
  file: z.object({ fileName: z.string().min(1).max(500), dataBase64: z.string().min(1).max(20_000_000) }),
  removeOldFiles: z.boolean().optional(),
});

function masterFile(data: { fileName: string; dataBase64: string }) {
  if (!/\.xlsx$/i.test(data.fileName)) throw new MisError(400, "Choose the Excel file (.xlsx).");
  return parseMasterList(Buffer.from(data.dataBase64.replace(/^data:[^,]*,/, ""), "base64"));
}

misRouter.post("/master-list/preview", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = masterBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the Excel file." });
  try {
    return res.json(await planMasterList(req.user!.companyId, masterFile(body.data.file)));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/master-list/apply", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = masterBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the Excel file." });
  try {
    const r = await applyMasterList(req.user!.companyId, req.user!.employeeId, masterFile(body.data.file), { removeOldFiles: body.data.removeOldFiles !== false });
    invalidateWorkCalendar(req.user!.companyId);
    leaveChanged(req.user!.companyId);
    return res.json(r);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Stuck-Task Red Flag
// ---------------------------------------------------------------------------

misRouter.get("/stuck", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await listStuck(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

const stuckSettingsSchema = z.object({
  mode: z.enum(["OFF", "PREVIEW", "WRITE"]).optional(),
  writeAll: z.boolean().optional(),
  writeFor: z.array(z.string().uuid()).max(1000).optional(),
  threshold: z.number().int().min(2).max(20).optional(),
  phrases: z.string().max(5000).nullish(),
  emailEmployee: z.boolean().optional(),
});

misRouter.put("/stuck/settings", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = stuckSettingsSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Check the settings and try again." });
  try {
    await updateStuckSettings(req.user!.companyId, req.user!.employeeId, body.data);
    return res.json(await listStuck(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/stuck/run", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const summary = await runStuckTasks(req.user!.companyId, { trigger: "MANUAL" });
    return res.json({ summary, ...(await listStuck(req.user!.companyId)) });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/stuck/:id/close", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const me = await prisma.employee.findUnique({ where: { id: req.user!.employeeId }, select: { firstName: true, lastName: true } });
    await dismissStuckTask(req.user!.companyId, String(req.params.id), me ? `${me.firstName} ${me.lastName}`.trim() : "an admin");
    return res.json(await listStuck(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Health (red banner on every admin page) + re-check missed days
// ---------------------------------------------------------------------------

misRouter.get("/health", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await getMisHealth(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/health/recheck-days", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const days = Array.isArray(req.body?.days) ? (req.body.days as unknown[]).map(String) : [];
  try {
    const companyId = req.user!.companyId;
    // Reading every file for several days takes minutes — answer now, finish in the background.
    const job = recheckDays(companyId, days);
    job.catch((e) => console.error("[MIS] re-check days failed:", e instanceof Error ? e.message : e));
    await Promise.race([job.catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
    return res.json({ started: true, days });
  } catch (e) {
    return res.status(400).json({ error: e instanceof Error ? e.message : "Could not start." });
  }
});

// ---------------------------------------------------------------------------
// Attendance (from the Daily Intimation Reports) — separate from MIS
// ---------------------------------------------------------------------------

misRouter.get("/attendance", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await getAttendanceMonth(req.user!.companyId, typeof req.query.month === "string" ? req.query.month : undefined));
  } catch (e) {
    return handle(res, e);
  }
});

/** HR sets one day for one person: planned leave (no cut), unplanned leave / absent (cut), or CLEAR. */
misRouter.post("/attendance/day", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z
    .object({ employeeId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), decision: z.enum(["PRESENT", "PLANNED", "EMERGENCY", "ABSENT", "CLEAR"]) })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose a person, a day and what to set." });
  try {
    await setAttendanceDay(req.user!.companyId, req.user!.employeeId, body.data.employeeId, body.data.date, body.data.decision);
    leaveChanged(req.user!.companyId);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/attendance/export", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const { name, file } = await attendanceXlsx(req.user!.companyId, typeof req.query.month === "string" ? req.query.month : undefined);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Length", String(file.length));
    res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Cache-Control", "private, no-store");
    return res.end(file);
  } catch (e) {
    return handle(res, e);
  }
});

// ---------------------------------------------------------------------------
// Staff Summary — attendance and MIS numbers on one page
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Salary — monthly salary after attendance + MIS days cut
// ---------------------------------------------------------------------------

const salaryMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const money = z.number().finite().min(0).max(100_000_000);
const dayCount = z.number().finite().min(0).max(31);
/** Leave balance: below zero when more was taken than earned. */
const leaveBalance = z.number().finite().min(-999).max(999);
const circleCount = z.number().finite().min(0).max(999);
const givenDate = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/).or(z.literal("")).nullish();
const salaryKey = { personId: z.string().uuid().nullish(), employeeId: z.string().uuid().nullish() };

misRouter.get("/salary", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    res.setHeader("Cache-Control", "private, no-store");
    return res.json(await getSalaryMonth(req.user!.companyId, typeof req.query.month === "string" ? req.query.month : undefined));
  } catch (e) {
    return handle(res, e);
  }
});

/** One person's month: only the fields sent change; null = back to automatic / empty. */
misRouter.put("/salary/entry", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z
    .object({
      month: salaryMonth,
      ...salaryKey,
      patch: z
        .object({
          ...(Object.fromEntries(NUMBER_FIELDS.map((f) => [f, (["salary", "nps", "advance"].includes(f) ? money : f === "cfLeave" || f === "closeLeave" ? leaveBalance : /^(small|big)Circles$/.test(f) ? circleCount.int() : /Circles|^cf|^adj|^early/.test(f) ? circleCount : dayCount).nullable()])) as Record<(typeof NUMBER_FIELDS)[number], z.ZodNullable<z.ZodNumber>>),
          note: z.string().max(500).nullable(),
        })
        .partial()
        .strict()
        .refine((p) => Object.keys(p).length > 0),
    })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Type a number (days: 0 to 31; circles: whole numbers)." });
  try {
    await saveSalaryEntry(req.user!.companyId, req.user!.employeeId, body.data.month, body.data, body.data.patch);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/salary/person", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ name: z.string().min(1).max(120) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Type the person's name." });
  try {
    await addSalaryPerson(req.user!.companyId, body.data.name);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

/** Take someone off the salary list, or put them back. Nothing is deleted. */
misRouter.put("/salary/hidden", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ ...salaryKey, hidden: z.boolean() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the person." });
  try {
    await setSalaryHidden(req.user!.companyId, body.data, body.data.hidden);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/salary/import/preview", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ month: salaryMonth, file: masterBody.shape.file }).safeParse(req.body);
  if (!body.success || !/\.xlsx$/i.test(body.data.file.fileName)) return res.status(400).json({ error: "Choose the salary Excel file (.xlsx)." });
  try {
    return res.json(await previewSalaryFile(req.user!.companyId, body.data.month, Buffer.from(body.data.file.dataBase64.replace(/^data:[^,]*,/, ""), "base64")));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/salary/import/apply", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const text = z.string().max(300).nullish();
  const body = z
    .object({
      month: salaryMonth,
      rows: z
        .array(
          z.object({
            name: z.string().min(1).max(120),
            employeeId: z.string().uuid().nullable(),
            salary: money,
            nps: money.nullable(),
            otherDays: dayCount.nullable(),
            shift: text,
            firm: text,
            leaveBalance: leaveBalance.nullish(),
            advanceLeft: money.nullish(),
            advanceMonthly: money.nullish(),
            circles: z.object({ smallCircles: circleCount, bigCircles: circleCount, earlyComing: circleCount, earlyLeaving: circleCount, cfSmall: circleCount, cfBig: circleCount, cfEarly: circleCount }).nullish(),
          }),
        )
        .min(1)
        .max(500),
      others: z.array(z.object({ name: z.string().min(1).max(120), note: z.string().max(300).nullable() })).max(200).default([]),
    })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose at least one person to save." });
  try {
    return res.json(await applySalaryImport(req.user!.companyId, req.user!.employeeId, body.data.month, body.data.rows, body.data.others));
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/salary/person-info", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const t = z.string().max(300).nullable().optional();
  const body = z.object({ ...salaryKey, aliases: t, shift: t, firm: t }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Could not save — the text is too long." });
  try {
    await savePersonInfo(req.user!.companyId, body.data, body.data);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

/** The salary sheet emailed to management on the last working day of every month. */
misRouter.get("/salary/email", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    return res.json(await getPayrollEmail(req.user!.companyId));
  } catch (e) {
    return handle(res, e);
  }
});
misRouter.put("/salary/email", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ enabled: z.boolean(), emails: z.string().max(2000), sendTime: z.string() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Check the addresses and the time." });
  try {
    await savePayrollEmail(req.user!.companyId, req.user!.employeeId, body.data);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});
misRouter.post("/salary/email/send", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ month: salaryMonth }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the month." });
  try {
    return res.json(await sendPayrollEmailNow(req.user!.companyId, req.user!.employeeId, body.data.month));
  } catch (e) {
    return handle(res, e);
  }
});

/** The month's MIS sheet link and the query form link. */
misRouter.put("/salary/links", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const link = z.string().max(2000).nullable().optional();
  const body = z.object({ month: salaryMonth, misLink: link, queryLink: link }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "The link is too long." });
  const { month, ...links } = body.data;
  try {
    await savePayrollLinks(req.user!.companyId, req.user!.employeeId, month, links);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

/** Take someone off MIS, or put them back. */
misRouter.put("/salary/mis-needed", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ employeeId: z.string().uuid(), needed: z.boolean() }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the person." });
  try {
    await setMisNeeded(req.user!.companyId, req.user!.employeeId, body.data.employeeId, body.data.needed);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/salary/advance", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const t = z.string().max(300).nullish();
  const body = z.object({ ...salaryKey, amount: money, monthly: money, startMonth: salaryMonth, givenOn: givenDate, department: t, approvedBy: t, note: t }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Type the advance amount, the monthly deduction and the first month." });
  try {
    await addAdvance(req.user!.companyId, req.user!.employeeId, body.data, body.data);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.put("/salary/advance", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ ...salaryKey, month: salaryMonth, start: money.nullable().optional(), amount: money.nullable().optional(), givenOn: givenDate }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Check the advance amount and date." });
  const { month, personId, employeeId, ...patch } = body.data;
  try {
    await setAdvance(req.user!.companyId, req.user!.employeeId, month, { personId, employeeId }, patch);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.delete("/salary/advance/:id", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    await removeAdvance(req.user!.companyId, req.user!.employeeId, String(req.params.id));
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.post("/salary/clear-other-days", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  const body = z.object({ month: salaryMonth }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Choose the month." });
  try {
    await clearOtherDays(req.user!.companyId, req.user!.employeeId, body.data.month);
    return res.json({ success: true });
  } catch (e) {
    return handle(res, e);
  }
});

misRouter.get("/salary/export", requireAuth, requireMinRole("ADMIN"), async (req, res) => {
  try {
    const { name, file } = await salaryXlsx(req.user!.companyId, typeof req.query.month === "string" ? req.query.month : undefined);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Length", String(file.length));
    res.setHeader("Content-Disposition", `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    res.setHeader("Cache-Control", "private, no-store");
    return res.end(file);
  } catch (e) {
    return handle(res, e);
  }
});
