-- Testing Lab: its own settings and drafts (also applied at boot by src/lib/ensureSchema.ts).
CREATE TABLE IF NOT EXISTS "MisLabState" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" JSONB NOT NULL,
  "updatedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MisLabState_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MisLabState_companyId_key_key" ON "MisLabState"("companyId", "key");
