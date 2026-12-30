CREATE TABLE IF NOT EXISTS "PayrollLinks" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "misLink" TEXT,
  "queryLink" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PayrollLinks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PayrollLinks_companyId_month_key" ON "PayrollLinks"("companyId", "month");
