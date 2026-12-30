CREATE TABLE IF NOT EXISTS "PayrollEmail" (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS "PayrollEmail_companyId_key" ON "PayrollEmail"("companyId");
