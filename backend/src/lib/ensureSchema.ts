import { prisma } from "./db";

/**
 * Existing mail: mark copies where the mailbox is in To but not first.
 * Only rows synced before this feature (new ones are set at sync time), only
 * well-formed JSON lists, and only where the mailbox really is a later To
 * address — so running it on every boot changes nothing after the first time.
 */
const BACKFILL_SECONDARY_TO = `UPDATE "Email" SET "isSecondaryTo" = true WHERE "id" IN (
  SELECT e."id" FROM "Email" e
  JOIN "GmailAccount" a ON a."id" = e."gmailAccountId"
  CROSS JOIN LATERAL (SELECT CASE WHEN e."toAddresses" LIKE '[%]' THEN e."toAddresses"::jsonb END AS j) x
  CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(x.j) = 'array' THEN x.j ELSE '[]'::jsonb END AS arr) y
  WHERE e."isSecondaryTo" = false
    AND e."createdAt" < TIMESTAMP '2026-10-24 00:00:00'
    AND jsonb_array_length(y.arr) > 1
    AND lower(trim(y.arr->>0)) NOT IN (lower(a."emailAddress"), lower(COALESCE(a."imapUser", a."emailAddress")))
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(y.arr) AS t(addr)
      WHERE lower(trim(t.addr)) IN (lower(a."emailAddress"), lower(COALESCE(a."imapUser", a."emailAddress")))
    )
)`;

const R = (col: string) =>
  `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE("${col}", 'Farsight Shares', 'Farsight Group'), 'Farsight shares', 'Farsight Group'), '11:00 AM', '12:00 PM'), '11:00 am', '12:00 pm'), '11:00AM', '12:00PM'), '11 AM', '12 PM'), '11 am', '12 pm')`;
// Idempotent (nothing left to replace after the first run), so it is safe on every boot.
const NOON_TEXTS = `UPDATE "MisEmailSettings" SET "intro" = ${R("intro")}, "footer" = ${R("footer")}
  WHERE "intro" ~ '(Farsight [Ss]hares|11(:00)? ?[AaPp][Mm])' OR "footer" ~ '(Farsight [Ss]hares|11(:00)? ?[AaPp][Mm])'`;

/**
 * Applies small, additive schema changes at boot, so a deploy works even when
 * `prisma migrate deploy` can't be run from a developer PC (e.g. the office
 * network blocks the database port). Every statement is idempotent and
 * mirrors a migration in prisma/migrations, which uses the same IF NOT EXISTS
 * form — so running `prisma migrate deploy` later is still safe.
 */
const STATEMENTS: { migration: string; sql: string }[] = [
  { migration: "20261001120000_mis_reviewers", sql: `ALTER TABLE "MisSource" ADD COLUMN IF NOT EXISTS "checkedBy" TEXT` },
  { migration: "20261001120000_mis_reviewers", sql: `ALTER TABLE "MisSource" ADD COLUMN IF NOT EXISTS "approvedBy" TEXT` },
  { migration: "20261001120000_mis_reviewers", sql: `ALTER TABLE "MisSource" ADD COLUMN IF NOT EXISTS "lastETag" TEXT` },
  {
    migration: "20261002120000_mis_circle_marks",
    sql: `CREATE TABLE IF NOT EXISTS "MisCircleMark" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "employeeId" TEXT NOT NULL,
      "date" DATE NOT NULL,
      "code" TEXT NOT NULL,
      "source" TEXT NOT NULL DEFAULT 'AUTO',
      "autoCode" TEXT,
      "note" TEXT,
      "updatedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisCircleMark_pkey" PRIMARY KEY ("id"))`,
  },
  {
    migration: "20261002120000_mis_circle_marks",
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisCircleMark_employeeId_date_key" ON "MisCircleMark"("employeeId", "date")`,
  },
  {
    migration: "20261002120000_mis_circle_marks",
    sql: `CREATE INDEX IF NOT EXISTS "MisCircleMark_companyId_date_idx" ON "MisCircleMark"("companyId", "date")`,
  },
  {
    migration: "20261002120000_mis_circle_marks",
    sql: `DO $$ BEGIN
      ALTER TABLE "MisCircleMark" ADD CONSTRAINT "MisCircleMark_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$`,
  },
  { migration: "20261003120000_mis_circle_reason", sql: `ALTER TABLE "MisCircleMark" ADD COLUMN IF NOT EXISTS "reason" TEXT` },
  {
    migration: "20261005120000_mis_holidays",
    sql: `CREATE TABLE IF NOT EXISTS "MisHoliday" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "date" DATE NOT NULL,
      "name" TEXT NOT NULL,
      "isOff" BOOLEAN NOT NULL DEFAULT true,
      "createdById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisHoliday_pkey" PRIMARY KEY ("id"))`,
  },
  {
    migration: "20261005120000_mis_holidays",
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisHoliday_companyId_date_key" ON "MisHoliday"("companyId", "date")`,
  },
  { migration: "20261005130000_mis_evidence", sql: `ALTER TABLE "MisSource" ADD COLUMN IF NOT EXISTS "fileModifiedAt" TIMESTAMP(3)` },
  { migration: "20261005130000_mis_evidence", sql: `ALTER TABLE "MisSource" ADD COLUMN IF NOT EXISTS "fileModifiedBy" TEXT` },
  { migration: "20261005130000_mis_evidence", sql: `ALTER TABLE "MisCircleMark" ADD COLUMN IF NOT EXISTS "evidence" JSONB` },
  { migration: "20261005130000_mis_evidence", sql: `ALTER TABLE "MisCircleMark" ADD COLUMN IF NOT EXISTS "finalAt" TIMESTAMP(3)` },
  {
    migration: "20261005130000_mis_evidence",
    sql: `CREATE TABLE IF NOT EXISTS "MisCheckEvent" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "sourceId" TEXT NOT NULL,
      "employeeId" TEXT NOT NULL,
      "checkDate" DATE NOT NULL,
      "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "status" TEXT NOT NULL,
      "filledCount" INTEGER NOT NULL DEFAULT 0,
      "blankCount" INTEGER NOT NULL DEFAULT 0,
      "fileModifiedAt" TIMESTAMP(3),
      "fileModifiedBy" TEXT,
      "note" TEXT,
      CONSTRAINT "MisCheckEvent_pkey" PRIMARY KEY ("id"))`,
  },
  {
    migration: "20261005130000_mis_evidence",
    sql: `CREATE INDEX IF NOT EXISTS "MisCheckEvent_employeeId_checkDate_idx" ON "MisCheckEvent"("employeeId", "checkDate")`,
  },
  {
    migration: "20261005130000_mis_evidence",
    sql: `CREATE INDEX IF NOT EXISTS "MisCheckEvent_companyId_at_idx" ON "MisCheckEvent"("companyId", "at")`,
  },
  { migration: "20261006120000_mis_email", sql: `ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "contactEmail" TEXT` },
  { migration: "20261006120000_mis_email", sql: `ALTER TABLE "MisConnection" ADD COLUMN IF NOT EXISTS "scopes" TEXT` },
  {
    migration: "20261006120000_mis_email",
    sql: `CREATE TABLE IF NOT EXISTS "MisEmailSettings" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "enabled" BOOLEAN NOT NULL DEFAULT false,
      "sendTime" TEXT NOT NULL DEFAULT '23:30',
      "audience" TEXT NOT NULL DEFAULT 'ALL',
      "skipOffDays" BOOLEAN NOT NULL DEFAULT true,
      "hrSummary" BOOLEAN NOT NULL DEFAULT true,
      "hrEmails" TEXT,
      "subject" TEXT,
      "intro" TEXT,
      "footer" TEXT,
      "cronToken" TEXT NOT NULL,
      "lastRunDate" TEXT,
      "lastRunAt" TIMESTAMP(3),
      "lastRunSummary" JSONB,
      "updatedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisEmailSettings_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261006120000_mis_email", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisEmailSettings_companyId_key" ON "MisEmailSettings"("companyId")` },
  { migration: "20261006120000_mis_email", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisEmailSettings_cronToken_key" ON "MisEmailSettings"("cronToken")` },
  {
    migration: "20261006120000_mis_email",
    sql: `CREATE TABLE IF NOT EXISTS "MisEmailLog" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "runId" TEXT NOT NULL,
      "runDate" TEXT NOT NULL,
      "trigger" TEXT NOT NULL,
      "employeeId" TEXT,
      "toEmail" TEXT NOT NULL,
      "subject" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "error" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "MisEmailLog_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261006120000_mis_email", sql: `CREATE INDEX IF NOT EXISTS "MisEmailLog_companyId_createdAt_idx" ON "MisEmailLog"("companyId", "createdAt")` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailSettings" ADD COLUMN IF NOT EXISTS "warnEnabled" BOOLEAN NOT NULL DEFAULT true` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailSettings" ADD COLUMN IF NOT EXISTS "warnTime" TEXT NOT NULL DEFAULT '09:30'` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailSettings" ADD COLUMN IF NOT EXISTS "resultEnabled" BOOLEAN NOT NULL DEFAULT true` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailSettings" ADD COLUMN IF NOT EXISTS "lastWarnDate" TEXT` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailSettings" ADD COLUMN IF NOT EXISTS "lastResultDate" TEXT` },
  { migration: "20261007120000_mis_email_two_step", sql: `ALTER TABLE "MisEmailLog" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'RESULT'` },
  {
    migration: "20261012120000_mis_leave",
    sql: `CREATE TABLE IF NOT EXISTS "MisLeave" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "employeeId" TEXT,
      "personName" TEXT NOT NULL,
      "email" TEXT,
      "fromDate" DATE NOT NULL,
      "toDate" DATE NOT NULL,
      "type" TEXT NOT NULL DEFAULT 'PLANNED',
      "status" TEXT NOT NULL DEFAULT 'APPROVED',
      "leaveKind" TEXT,
      "reason" TEXT,
      "submittedAt" TIMESTAMP(3),
      "source" TEXT NOT NULL DEFAULT 'FORM',
      "formKey" TEXT,
      "editedInApp" BOOLEAN NOT NULL DEFAULT false,
      "note" TEXT,
      "raw" JSONB,
      "updatedById" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisLeave_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261012120000_mis_leave", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisLeave_companyId_formKey_key" ON "MisLeave"("companyId", "formKey")` },
  { migration: "20261012120000_mis_leave", sql: `CREATE INDEX IF NOT EXISTS "MisLeave_companyId_fromDate_idx" ON "MisLeave"("companyId", "fromDate")` },
  { migration: "20261012120000_mis_leave", sql: `CREATE INDEX IF NOT EXISTS "MisLeave_employeeId_fromDate_idx" ON "MisLeave"("employeeId", "fromDate")` },
  {
    migration: "20261012120000_mis_leave",
    sql: `CREATE TABLE IF NOT EXISTS "MisLeaveSettings" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "token" TEXT NOT NULL,
      "noticeDays" INTEGER NOT NULL DEFAULT 2,
      "lastReceivedAt" TIMESTAMP(3),
      "lastSummary" JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisLeaveSettings_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261012120000_mis_leave", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisLeaveSettings_companyId_key" ON "MisLeaveSettings"("companyId")` },
  { migration: "20261012120000_mis_leave", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisLeaveSettings_token_key" ON "MisLeaveSettings"("token")` },
  // Every Saturday off for chosen MIS staff (personal calendar).
  { migration: "20261022120000_mis_saturdays_off", sql: `ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "misSaturdaysOff" BOOLEAN NOT NULL DEFAULT false` },
  // 2 Saturdays off a month for chosen MIS staff (the 2nd + one more).
  { migration: "20261027120000_mis_extra_saturday", sql: `ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "misExtraSaturdayOff" BOOLEAN NOT NULL DEFAULT false` },
  // Only the first To address has to reply.
  { migration: "20261022130000_email_first_to_replies", sql: `ALTER TABLE "Email" ADD COLUMN IF NOT EXISTS "isSecondaryTo" BOOLEAN NOT NULL DEFAULT false` },
  { migration: "20261022130000_email_first_to_replies", sql: `CREATE INDEX IF NOT EXISTS "Email_gmailAccountId_isSecondaryTo_idx" ON "Email"("gmailAccountId", "isSecondaryTo")` },
  { migration: "20261022130000_email_first_to_replies", sql: BACKFILL_SECONDARY_TO },
  // Weekly reporters (a weekly PDF instead of a daily MIS).
  { migration: "20261022140000_mis_weekly", sql: `ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "misWeeklySince" DATE` },
  {
    migration: "20261022140000_mis_weekly",
    sql: `CREATE TABLE IF NOT EXISTS "MisWeeklyReport" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "employeeId" TEXT NOT NULL,
      "weekStart" DATE NOT NULL,
      "fileName" TEXT NOT NULL,
      "fileType" TEXT NOT NULL,
      "fileSize" INTEGER NOT NULL,
      "storageReference" TEXT NOT NULL,
      "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "uploadedById" TEXT,
      "note" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisWeeklyReport_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261022140000_mis_weekly", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisWeeklyReport_storageReference_key" ON "MisWeeklyReport"("storageReference")` },
  { migration: "20261022140000_mis_weekly", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisWeeklyReport_employeeId_weekStart_key" ON "MisWeeklyReport"("employeeId", "weekStart")` },
  { migration: "20261022140000_mis_weekly", sql: `CREATE INDEX IF NOT EXISTS "MisWeeklyReport_companyId_weekStart_idx" ON "MisWeeklyReport"("companyId", "weekStart")` },
  // Why a mail account needs reconnecting.
  { migration: "20261024120000_mail_account_error", sql: `ALTER TABLE "GmailAccount" ADD COLUMN IF NOT EXISTS "lastError" TEXT` },
  { migration: "20261024120000_mail_account_error", sql: `ALTER TABLE "GmailAccount" ADD COLUMN IF NOT EXISTS "lastErrorAt" TIMESTAMP(3)` },
  // MIS deadline moved to 12:00 PM and the company name to "Farsight Group" (Oct 2026):
  // update the saved email intro/footer texts.
  { migration: "20261024120000_mis_noon_deadline", sql: NOON_TEXTS },
  // Custom emails to everyone (sent now or later).
  {
    migration: "20261024130000_company_email",
    sql: `CREATE TABLE IF NOT EXISTS "CompanyEmail" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "subject" TEXT NOT NULL,
      "body" TEXT NOT NULL,
      "audience" TEXT NOT NULL DEFAULT 'ALL',
      "employeeIds" JSONB,
      "sendAt" TIMESTAMP(3) NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
      "total" INTEGER NOT NULL DEFAULT 0,
      "sent" INTEGER NOT NULL DEFAULT 0,
      "failed" INTEGER NOT NULL DEFAULT 0,
      "error" TEXT,
      "createdById" TEXT,
      "sentAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "CompanyEmail_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261024130000_company_email", sql: `CREATE INDEX IF NOT EXISTS "CompanyEmail_companyId_createdAt_idx" ON "CompanyEmail"("companyId", "createdAt")` },
  { migration: "20261024130000_company_email", sql: `CREATE INDEX IF NOT EXISTS "CompanyEmail_status_sendAt_idx" ON "CompanyEmail"("status", "sendAt")` },
  // Daily intimation reports (photo → leave records).
  {
    migration: "20261026120000_mis_intimation",
    sql: `CREATE TABLE IF NOT EXISTS "MisIntimationReport" (
      "id" TEXT NOT NULL,
      "companyId" TEXT NOT NULL,
      "reportDate" DATE NOT NULL,
      "fileName" TEXT NOT NULL,
      "fileType" TEXT NOT NULL,
      "storageReference" TEXT NOT NULL,
      "uploadedById" TEXT,
      "rows" JSONB NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "MisIntimationReport_pkey" PRIMARY KEY ("id"))`,
  },
  { migration: "20261026120000_mis_intimation", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisIntimationReport_storageReference_key" ON "MisIntimationReport"("storageReference")` },
  { migration: "20261026120000_mis_intimation", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisIntimationReport_companyId_reportDate_key" ON "MisIntimationReport"("companyId", "reportDate")` },
  // Stuck-Task Red Flag (Nov 2026).
  { migration: "20261128120000_mis_stuck_tasks", sql: `CREATE TABLE IF NOT EXISTS "MisStuckSettings" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "mode" TEXT NOT NULL DEFAULT 'OFF',
  "writeAll" BOOLEAN NOT NULL DEFAULT false,
  "writeFor" JSONB,
  "threshold" INTEGER NOT NULL DEFAULT 3,
  "phrases" TEXT,
  "emailEmployee" BOOLEAN NOT NULL DEFAULT true,
  "lastRunDate" TEXT,
  "lastRunAt" TIMESTAMP(3),
  "lastRunSummary" JSONB,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MisStuckSettings_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261128120000_mis_stuck_tasks", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisStuckSettings_companyId_key" ON "MisStuckSettings"("companyId")` },
  { migration: "20261128120000_mis_stuck_tasks", sql: `CREATE TABLE IF NOT EXISTS "MisStuckTask" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "sourceId" TEXT NOT NULL,
  "taskKey" TEXT NOT NULL,
  "task" TEXT NOT NULL,
  "layout" TEXT NOT NULL,
  "sheet" TEXT NOT NULL,
  "sinceDate" DATE NOT NULL,
  "lastDate" DATE NOT NULL,
  "days" INTEGER NOT NULL,
  "lastText" TEXT,
  "lastCell" TEXT,
  "status" TEXT NOT NULL,
  "targetDate" DATE,
  "targetSheet" TEXT,
  "targetCell" TEXT,
  "prevFontColor" TEXT,
  "prevFontBold" BOOLEAN,
  "flagsRow" INTEGER,
  "note" TEXT,
  "writes" JSONB,
  "emailedAt" TIMESTAMP(3),
  "resolvedAt" TIMESTAMP(3),
  "resolvedNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MisStuckTask_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261128120000_mis_stuck_tasks", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisStuckTask_sourceId_taskKey_sinceDate_key" ON "MisStuckTask"("sourceId", "taskKey", "sinceDate")` },
  { migration: "20261128120000_mis_stuck_tasks", sql: `CREATE INDEX IF NOT EXISTS "MisStuckTask_companyId_status_idx" ON "MisStuckTask"("companyId", "status")` },
  // Testing Lab (Dec 2026).
  { migration: "20261207120000_mis_lab_state", sql: `CREATE TABLE IF NOT EXISTS "MisLabState" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" JSONB NOT NULL,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MisLabState_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261207120000_mis_lab_state", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "MisLabState_companyId_key_key" ON "MisLabState"("companyId", "key")` },
  // Salary page (Dec 2026).
  { migration: "20261228120000_salary", sql: `CREATE TABLE IF NOT EXISTS "SalaryPerson" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT,
  "name" TEXT NOT NULL,
  "hidden" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SalaryPerson_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261228120000_salary", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "SalaryPerson_companyId_employeeId_key" ON "SalaryPerson"("companyId", "employeeId")` },
  { migration: "20261228120000_salary", sql: `CREATE TABLE IF NOT EXISTS "SalaryEntry" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "personId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "salary" DOUBLE PRECISION,
  "nps" DOUBLE PRECISION,
  "paidLeave" DOUBLE PRECISION,
  "otherDays" DOUBLE PRECISION,
  "daysCut" DOUBLE PRECISION,
  "advance" DOUBLE PRECISION,
  "note" TEXT,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SalaryEntry_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261228120000_salary", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "SalaryEntry_companyId_personId_month_key" ON "SalaryEntry"("companyId", "personId", "month")` },
  { migration: "20261228120000_salary", sql: `CREATE INDEX IF NOT EXISTS "SalaryEntry_companyId_month_idx" ON "SalaryEntry"("companyId", "month")` },
  // Payroll rules: late circles, advances, off-MIS (29 Dec 2026).
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "Employee" ADD COLUMN IF NOT EXISTS "misExempt" BOOLEAN NOT NULL DEFAULT false` },
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "SalaryPerson" ADD COLUMN IF NOT EXISTS "aliases" TEXT` },
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "SalaryPerson" ADD COLUMN IF NOT EXISTS "shift" TEXT` },
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "SalaryPerson" ADD COLUMN IF NOT EXISTS "firm" TEXT` },
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "SalaryPerson" ADD COLUMN IF NOT EXISTS "contract" BOOLEAN NOT NULL DEFAULT false` },
  { migration: "20261229120000_payroll_rules", sql: `ALTER TABLE "SalaryEntry" ADD COLUMN IF NOT EXISTS "freeLeave" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "smallCircles" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "bigCircles" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "cfSmall" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "cfBig" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "adjSmall" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "adjBig" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "earlyComing" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "cfEarly" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "earlyLeaving" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "cfLeave" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "fromBalance" DOUBLE PRECISION` },
  { migration: "20261229120000_payroll_rules", sql: `CREATE TABLE IF NOT EXISTS "SalaryAdvance" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "personId" TEXT NOT NULL,
  "amount" DOUBLE PRECISION NOT NULL,
  "monthly" DOUBLE PRECISION NOT NULL,
  "startMonth" TEXT NOT NULL,
  "department" TEXT,
  "approvedBy" TEXT,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SalaryAdvance_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261229120000_payroll_rules", sql: `CREATE INDEX IF NOT EXISTS "SalaryAdvance_companyId_personId_idx" ON "SalaryAdvance"("companyId", "personId")` },
  { migration: "20261230120000_mis_carry_forward", sql: `ALTER TABLE "SalaryEntry" ADD COLUMN IF NOT EXISTS "cfMis" DOUBLE PRECISION` },
  { migration: "20261230170000_payroll_links", sql: `CREATE TABLE IF NOT EXISTS "PayrollLinks" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "misLink" TEXT,
  "queryLink" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PayrollLinks_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261230170000_payroll_links", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "PayrollLinks_companyId_month_key" ON "PayrollLinks"("companyId", "month")` },
  { migration: "20261230180000_hold_days", sql: `ALTER TABLE "SalaryEntry" ADD COLUMN IF NOT EXISTS "holdDays" DOUBLE PRECISION` },
  { migration: "20261230190000_payroll_email", sql: `CREATE TABLE IF NOT EXISTS "PayrollEmail" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "emails" TEXT NOT NULL,
  "sendTime" TEXT NOT NULL,
  "enabledAt" TIMESTAMP(3),
  "lastMonth" TEXT,
  "lastSentAt" TIMESTAMP(3),
  "lastTryAt" TIMESTAMP(3),
  "lastError" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PayrollEmail_pkey" PRIMARY KEY ("id")
)` },
  { migration: "20261230190000_payroll_email", sql: `CREATE UNIQUE INDEX IF NOT EXISTS "PayrollEmail_companyId_key" ON "PayrollEmail"("companyId")` },
  { migration: "20261230200000_advance_details", sql: `ALTER TABLE "SalaryAdvance" ADD COLUMN IF NOT EXISTS "givenOn" TEXT, ADD COLUMN IF NOT EXISTS "recovered" DOUBLE PRECISION NOT NULL DEFAULT 0` },
  { migration: "20261230210000_leave_corrections", sql: `ALTER TABLE "SalaryEntry" ADD COLUMN IF NOT EXISTS "closeLeave" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "leaveCut" DOUBLE PRECISION` },
];

export async function ensureSchema(): Promise<void> {
  let failed = 0;
  for (const s of STATEMENTS) {
    try {
      await prisma.$executeRawUnsafe(s.sql);
    } catch (e) {
      // Never block startup: log and carry on with the rest (each step is
      // independent and idempotent; the feature using a failed one reports it).
      failed++;
      console.error(`[boot] schema step for ${s.migration} failed:`, e instanceof Error ? e.message : e);
    }
  }
  console.log(`[boot] schema check ${failed ? `finished with ${failed} failed step(s)` : "ok"} (${STATEMENTS.length} statements)`);
}
