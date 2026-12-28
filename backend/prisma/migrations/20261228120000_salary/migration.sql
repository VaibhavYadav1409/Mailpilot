-- Salary page (also applied at boot by src/lib/ensureSchema.ts).
CREATE TABLE IF NOT EXISTS "SalaryPerson" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "employeeId" TEXT,
  "name" TEXT NOT NULL,
  "hidden" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SalaryPerson_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "SalaryPerson_companyId_employeeId_key" ON "SalaryPerson"("companyId", "employeeId");
CREATE TABLE IF NOT EXISTS "SalaryEntry" (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS "SalaryEntry_companyId_personId_month_key" ON "SalaryEntry"("companyId", "personId", "month");
CREATE INDEX IF NOT EXISTS "SalaryEntry_companyId_month_idx" ON "SalaryEntry"("companyId", "month");
