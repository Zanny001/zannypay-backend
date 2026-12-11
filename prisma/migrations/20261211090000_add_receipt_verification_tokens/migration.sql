CREATE TABLE "TransactionReceiptVerification" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransactionReceiptVerification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TransactionReceiptVerification_tokenHash_key"
    ON "TransactionReceiptVerification"("tokenHash");

CREATE INDEX "TransactionReceiptVerification_transactionId_expiresAt_idx"
    ON "TransactionReceiptVerification"("transactionId", "expiresAt");

ALTER TABLE "TransactionReceiptVerification"
    ADD CONSTRAINT "TransactionReceiptVerification_transactionId_fkey"
    FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
