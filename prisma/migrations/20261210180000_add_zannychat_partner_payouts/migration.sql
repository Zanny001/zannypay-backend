CREATE TABLE "PartnerPayout" (
  "id" TEXT NOT NULL,
  "partnerId" TEXT NOT NULL,
  "externalPayoutId" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "amountKobo" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'NGN',
  "bankCode" TEXT NOT NULL,
  "accountLast4" TEXT NOT NULL,
  "recipientCode" TEXT,
  "reference" TEXT NOT NULL,
  "transferCode" TEXT,
  "providerTransferId" TEXT,
  "providerFeeKobo" BIGINT,
  "status" TEXT NOT NULL DEFAULT 'initiating',
  "providerStatus" TEXT,
  "failureCode" TEXT,
  "settledAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PartnerPayout_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "PartnerRequestNonce" (
  "id" TEXT NOT NULL,
  "keyId" TEXT NOT NULL,
  "nonce" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PartnerRequestNonce_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PartnerPayout_externalPayoutId_key" ON "PartnerPayout"("externalPayoutId");
CREATE UNIQUE INDEX "PartnerPayout_idempotencyKey_key" ON "PartnerPayout"("idempotencyKey");
CREATE UNIQUE INDEX "PartnerPayout_reference_key" ON "PartnerPayout"("reference");
CREATE UNIQUE INDEX "PartnerPayout_providerTransferId_key" ON "PartnerPayout"("providerTransferId");
CREATE INDEX "PartnerPayout_partnerId_status_createdAt_idx" ON "PartnerPayout"("partnerId", "status", "createdAt");
CREATE INDEX "PartnerPayout_status_updatedAt_idx" ON "PartnerPayout"("status", "updatedAt");
CREATE UNIQUE INDEX "PartnerRequestNonce_nonce_key" ON "PartnerRequestNonce"("nonce");
CREATE INDEX "PartnerRequestNonce_expiresAt_idx" ON "PartnerRequestNonce"("expiresAt");
