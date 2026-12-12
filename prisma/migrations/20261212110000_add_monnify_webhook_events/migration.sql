-- Durable idempotency record for Monnify disbursement webhooks.
-- Stores only event metadata and a payload digest, never raw provider payloads.
CREATE TABLE "MonnifyWebhookEvent" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'received',
    "payloadHash" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "MonnifyWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MonnifyWebhookEvent_eventKey_key"
ON "MonnifyWebhookEvent"("eventKey");

CREATE INDEX "MonnifyWebhookEvent_status_receivedAt_idx"
ON "MonnifyWebhookEvent"("status", "receivedAt");

CREATE INDEX "MonnifyWebhookEvent_reference_receivedAt_idx"
ON "MonnifyWebhookEvent"("reference", "receivedAt");
