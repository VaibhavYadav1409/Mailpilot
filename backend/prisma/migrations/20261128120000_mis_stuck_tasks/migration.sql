-- Stuck-Task Red Flag: settings + one row per stuck task (also applied at boot by src/lib/ensureSchema.ts).
CREATE TABLE IF NOT EXISTS "MisStuckSettings" (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS "MisStuckSettings_companyId_key" ON "MisStuckSettings"("companyId");

CREATE TABLE IF NOT EXISTS "MisStuckTask" (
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
);
CREATE UNIQUE INDEX IF NOT EXISTS "MisStuckTask_sourceId_taskKey_sinceDate_key" ON "MisStuckTask"("sourceId", "taskKey", "sinceDate");
CREATE INDEX IF NOT EXISTS "MisStuckTask_companyId_status_idx" ON "MisStuckTask"("companyId", "status");
