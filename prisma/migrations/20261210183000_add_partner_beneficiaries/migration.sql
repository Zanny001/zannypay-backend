CREATE TABLE "PartnerBeneficiary" (
  "id" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "bankCode" TEXT NOT NULL,
  "bankName" TEXT NOT NULL,
  "accountName" TEXT NOT NULL,
  "accountLast4" TEXT NOT NULL,
  "recipientCode" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'active',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PartnerBeneficiary_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PartnerBeneficiary_tokenHash_key" ON "PartnerBeneficiary"("tokenHash");
CREATE INDEX "PartnerBeneficiary_partnerId_status_createdAt_idx" ON "PartnerBeneficiary"("partnerId", "status", "createdAt");
