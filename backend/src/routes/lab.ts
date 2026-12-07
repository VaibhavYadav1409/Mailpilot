/**
 * Testing Lab — the 9 December features, sandboxed (services/lab/labService.ts).
 * Read-only against the live system; emails only to the lab's test address.
 *
 *   GET  /api/lab/settings                 test address + sender     (Admin+)
 *   PUT  /api/lab/settings                 { testEmails }
 *   GET  /api/lab/stuck?employeeId=        1 Stuck-Task dry run
 *   GET  /api/lab/digest                   2 CEO digest preview      POST /digest/send-test
 *   GET  /api/lab/replies?hours=24         3 Reply-time alerts       POST /replies/send-test
 *   GET  /api/lab/nudge                    4 11:00 AM reminder       POST /nudge/send-test
 *   GET  /api/lab/my-month?employeeId=&month=  5 My Month
 *   GET  /api/lab/payroll?month=           6 Payroll                 GET  /payroll.xlsx?month=
 *   GET  /api/lab/copied?employeeId=&date= 7 Same-as-yesterday
 *   GET  /api/lab/mailboxes                8 Mailbox health          POST /mailboxes/send-test
 *   GET  /api/lab/holidays-2027            9 2027 holidays (draft)   PUT  /holidays-2027 { text }
 */
import { Router, type Request, type RequestHandler, type Response } from "express";
import { requireAuth } from "../middleware/auth";
import { requireMinRole } from "../middleware/rbac";
import { MisGraphError } from "../services/misMicrosoft";
import {
  LabError,
  buildCeoDigest,
  copiedCheck,
  getLabSettings,
  holidays2027,
  mailboxes,
  myMonth,
  payroll,
  payrollXlsx,
  replyAlerts,
  saveHolidays2027,
  secondNudge,
  sendCeoDigestTest,
  sendMailboxAlertTest,
  sendNudgeTest,
  sendReplyAlertTest,
  setLabSettings,
  stuckDryRun,
} from "../services/lab/labService";

export const labRouter = Router();
labRouter.use(requireAuth, requireMinRole("ADMIN"));

function handle(res: Response, e: unknown) {
  if (e instanceof LabError || e instanceof MisGraphError) return res.status(e.status >= 400 && e.status < 600 ? e.status : 500).json({ error: e.message });
  console.error("[Lab]", e);
  return res.status(500).json({ error: e instanceof Error ? e.message : "Something went wrong." });
}
const q = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const wrap =
  (fn: (req: Request) => Promise<unknown>): RequestHandler =>
  async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (e) {
      handle(res, e);
    }
  };

labRouter.get("/settings", wrap((req) => getLabSettings(req.user!.companyId)));
labRouter.put("/settings", wrap((req) => setLabSettings(req.user!.companyId, req.user!.employeeId, { testEmails: String(req.body?.testEmails ?? "") })));

labRouter.get(
  "/stuck",
  wrap((req) => {
    const id = q(req.query.employeeId);
    if (!id) throw new LabError(400, "Pick a person.");
    return stuckDryRun(req.user!.companyId, id);
  }),
);

labRouter.get(
  "/digest",
  wrap(async (req) => {
    const d = await buildCeoDigest(req.user!.companyId);
    return { data: d.data, subject: d.subject, html: d.html };
  }),
);
labRouter.post("/digest/send-test", wrap((req) => sendCeoDigestTest(req.user!.companyId)));

labRouter.get("/replies", wrap((req) => replyAlerts(req.user!.companyId, Number(req.query.hours) || 24)));
labRouter.post("/replies/send-test", wrap((req) => sendReplyAlertTest(req.user!.companyId, Number(req.body?.hours) || 24)));

labRouter.get("/nudge", wrap((req) => secondNudge(req.user!.companyId)));
labRouter.post("/nudge/send-test", wrap((req) => sendNudgeTest(req.user!.companyId)));

labRouter.get(
  "/my-month",
  wrap((req) => {
    const id = q(req.query.employeeId);
    if (!id) throw new LabError(400, "Pick a person.");
    return myMonth(req.user!.companyId, id, q(req.query.month));
  }),
);

labRouter.get("/payroll", wrap((req) => payroll(req.user!.companyId, q(req.query.month))));
labRouter.get("/payroll.xlsx", async (req, res) => {
  try {
    const { name, file } = await payrollXlsx(req.user!.companyId, q(req.query.month));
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

labRouter.get("/copied", wrap((req) => copiedCheck(req.user!.companyId, { employeeId: q(req.query.employeeId), date: q(req.query.date) })));

labRouter.get("/mailboxes", wrap((req) => mailboxes(req.user!.companyId)));
labRouter.post("/mailboxes/send-test", wrap((req) => sendMailboxAlertTest(req.user!.companyId)));

labRouter.get("/holidays-2027", wrap((req) => holidays2027(req.user!.companyId)));
labRouter.put("/holidays-2027", wrap((req) => saveHolidays2027(req.user!.companyId, req.user!.employeeId, String(req.body?.text ?? ""))));
