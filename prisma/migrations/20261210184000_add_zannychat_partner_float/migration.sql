ALTER TYPE "LedgerAccountType" ADD VALUE IF NOT EXISTS 'SYSTEM_ZANNYCHAT_PARTNER_FLOAT';

ALTER TABLE "PartnerPayout"
  ADD COLUMN "reservationJournalId" TEXT,
  ADD COLUMN "settlementJournalId" TEXT,
  ADD COLUMN "feeJournalId" TEXT,
  ADD COLUMN "reversalJournalId" TEXT;
