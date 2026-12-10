CREATE TABLE "PartnerFloatFunding" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "reason" TEXT NOT NULL,
  "adminId" TEXT NOT NULL,
  "journalId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerFloatFunding_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "PartnerFloatFunding_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PartnerFloatFunding_reference_key" ON "PartnerFloatFunding"("reference");
CREATE UNIQUE INDEX "PartnerFloatFunding_journalId_key" ON "PartnerFloatFunding"("journalId");
CREATE INDEX "PartnerFloatFunding_createdAt_idx" ON "PartnerFloatFunding"("createdAt");
CREATE INDEX "PartnerFloatFunding_adminId_createdAt_idx" ON "PartnerFloatFunding"("adminId", "createdAt");
