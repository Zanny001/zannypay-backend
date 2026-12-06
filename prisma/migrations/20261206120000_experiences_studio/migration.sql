-- ZannyPay Experiences Studio: campaign publishing, merchant review and delivery.
-- Deliberately additive. No existing financial or announcement tables are changed.

CREATE TYPE "CampaignKind" AS ENUM ('ADVERT', 'SALE', 'PROMOTION', 'INFORMATION', 'ANNOUNCEMENT', 'EVENT', 'PRODUCT', 'SERVICE', 'VIDEO', 'TRADE', 'UPDATE');
CREATE TYPE "CampaignChannel" AS ENUM ('ZANNYPAY', 'APPROVED_BUSINESS', 'MARKETPLACE');
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'PENDING_REVIEW', 'APPROVED', 'SCHEDULED', 'PUBLISHED', 'PAUSED', 'REJECTED', 'EXPIRED', 'ARCHIVED');
CREATE TYPE "CampaignStyle" AS ENUM ('CINEMATIC', 'BALANCED', 'MINIMAL');
CREATE TYPE "CampaignPresentation" AS ENUM ('INLINE', 'BANNER', 'CAROUSEL', 'FLOATING', 'IMMERSIVE');
CREATE TYPE "MerchantListingKind" AS ENUM ('PRODUCT', 'SERVICE');
CREATE TYPE "MerchantListingStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'ARCHIVED');
CREATE TYPE "MerchantStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'SUSPENDED', 'REJECTED');
CREATE TYPE "CampaignReviewDecision" AS ENUM ('APPROVED', 'REJECTED', 'CHANGES_REQUESTED');
CREATE TYPE "CampaignInteractionType" AS ENUM ('IMPRESSION', 'CLICK', 'DISMISS', 'SNOOZE', 'VIDEO_START', 'VIDEO_COMPLETE', 'ENQUIRY', 'ASSET_ERROR', 'ACTION_ERROR');

CREATE TABLE "MerchantProfile" (
  "id" TEXT NOT NULL,
  "ownerUserId" TEXT,
  "businessName" VARCHAR(120) NOT NULL,
  "legalName" VARCHAR(160),
  "websiteUrl" VARCHAR(500),
  "contactEmail" VARCHAR(254),
  "createdByAdminId" TEXT,
  "status" "MerchantStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantProfile_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MerchantProfile_status_createdAt_idx" ON "MerchantProfile"("status", "createdAt");
CREATE INDEX "MerchantProfile_ownerUserId_status_idx" ON "MerchantProfile"("ownerUserId", "status");
ALTER TABLE "MerchantProfile" ADD CONSTRAINT "MerchantProfile_ownerUserId_fkey"
  FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MerchantListing" (
  "id" TEXT NOT NULL,
  "merchantProfileId" TEXT NOT NULL,
  "kind" "MerchantListingKind" NOT NULL,
  "status" "MerchantListingStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
  "title" VARCHAR(120) NOT NULL,
  "description" VARCHAR(2000),
  "category" VARCHAR(80) NOT NULL,
  "price" DECIMAL(12,2),
  "currency" VARCHAR(3) NOT NULL DEFAULT 'NGN',
  "imageUrl" VARCHAR(1000),
  "actionLabel" VARCHAR(40),
  "actionUrl" VARCHAR(500),
  "createdByUserId" TEXT,
  "createdByAdminId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MerchantListing_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MerchantListing_merchantProfileId_status_createdAt_idx" ON "MerchantListing"("merchantProfileId", "status", "createdAt");
CREATE INDEX "MerchantListing_status_category_createdAt_idx" ON "MerchantListing"("status", "category", "createdAt");
ALTER TABLE "MerchantListing" ADD CONSTRAINT "MerchantListing_merchantProfileId_fkey"
  FOREIGN KEY ("merchantProfileId") REFERENCES "MerchantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Campaign" (
  "id" TEXT NOT NULL,
  "title" VARCHAR(100) NOT NULL,
  "summary" VARCHAR(240),
  "body" VARCHAR(4000),
  "channel" "CampaignChannel" NOT NULL DEFAULT 'ZANNYPAY',
  "kind" "CampaignKind" NOT NULL DEFAULT 'PROMOTION',
  "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
  "style" "CampaignStyle" NOT NULL DEFAULT 'BALANCED',
  "presentation" "CampaignPresentation" NOT NULL DEFAULT 'INLINE',
  "targetPlatform" TEXT NOT NULL DEFAULT 'all',
  "priority" INTEGER NOT NULL DEFAULT 0,
  "dismissible" BOOLEAN NOT NULL DEFAULT true,
  "minimizeAllowed" BOOLEAN NOT NULL DEFAULT false,
  "frequencyCap" INTEGER NOT NULL DEFAULT 1,
  "cooldownHours" INTEGER NOT NULL DEFAULT 24,
  "startsAt" TIMESTAMP(3),
  "endsAt" TIMESTAMP(3),
  "actionLabel" VARCHAR(40),
  "actionUrl" VARCHAR(500),
  "createdByAdminId" TEXT,
  "merchantProfileId" TEXT,
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Campaign_status_startsAt_endsAt_priority_idx" ON "Campaign"("status", "startsAt", "endsAt", "priority");
CREATE INDEX "Campaign_channel_status_idx" ON "Campaign"("channel", "status");
CREATE INDEX "Campaign_merchantProfileId_status_idx" ON "Campaign"("merchantProfileId", "status");
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_merchantProfileId_fkey"
  FOREIGN KEY ("merchantProfileId") REFERENCES "MerchantProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "CampaignAsset" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "kind" VARCHAR(20) NOT NULL,
  "url" VARCHAR(1000) NOT NULL,
  "mimeType" VARCHAR(100) NOT NULL,
  "altText" VARCHAR(240),
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignAsset_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CampaignAsset_campaignId_sortOrder_idx" ON "CampaignAsset"("campaignId", "sortOrder");
ALTER TABLE "CampaignAsset" ADD CONSTRAINT "CampaignAsset_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CampaignPlacement" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "pageKey" VARCHAR(60) NOT NULL,
  "slotKey" VARCHAR(60) NOT NULL,
  "platform" TEXT NOT NULL DEFAULT 'all',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignPlacement_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignPlacement_campaignId_pageKey_slotKey_key" ON "CampaignPlacement"("campaignId", "pageKey", "slotKey");
CREATE INDEX "CampaignPlacement_pageKey_slotKey_enabled_idx" ON "CampaignPlacement"("pageKey", "slotKey", "enabled");
ALTER TABLE "CampaignPlacement" ADD CONSTRAINT "CampaignPlacement_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CampaignApproval" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "reviewerId" TEXT NOT NULL,
  "decision" "CampaignReviewDecision" NOT NULL,
  "notes" VARCHAR(1000),
  "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignApproval_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CampaignApproval_campaignId_reviewedAt_idx" ON "CampaignApproval"("campaignId", "reviewedAt");
CREATE INDEX "CampaignApproval_reviewerId_reviewedAt_idx" ON "CampaignApproval"("reviewerId", "reviewedAt");
ALTER TABLE "CampaignApproval" ADD CONSTRAINT "CampaignApproval_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignApproval" ADD CONSTRAINT "CampaignApproval_reviewerId_fkey"
  FOREIGN KEY ("reviewerId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "CampaignInteraction" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "userId" TEXT,
  "type" "CampaignInteractionType" NOT NULL,
  "placement" VARCHAR(120),
  "sessionKey" VARCHAR(80),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CampaignInteraction_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CampaignInteraction_campaignId_type_createdAt_idx" ON "CampaignInteraction"("campaignId", "type", "createdAt");
CREATE INDEX "CampaignInteraction_userId_createdAt_idx" ON "CampaignInteraction"("userId", "createdAt");
ALTER TABLE "CampaignInteraction" ADD CONSTRAINT "CampaignInteraction_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignInteraction" ADD CONSTRAINT "CampaignInteraction_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "CampaignUserState" (
  "id" TEXT NOT NULL,
  "campaignId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "impressions" INTEGER NOT NULL DEFAULT 0,
  "dismissedAt" TIMESTAMP(3),
  "snoozedUntil" TIMESTAMP(3),
  "lastSeenAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignUserState_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CampaignUserState_campaignId_userId_key" ON "CampaignUserState"("campaignId", "userId");
CREATE INDEX "CampaignUserState_userId_updatedAt_idx" ON "CampaignUserState"("userId", "updatedAt");
ALTER TABLE "CampaignUserState" ADD CONSTRAINT "CampaignUserState_campaignId_fkey"
  FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignUserState" ADD CONSTRAINT "CampaignUserState_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CampaignSettings" (
  "id" TEXT NOT NULL DEFAULT 'global',
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "floatingEnabled" BOOLEAN NOT NULL DEFAULT false,
  "updatedByAdminId" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CampaignSettings_pkey" PRIMARY KEY ("id")
);
INSERT INTO "CampaignSettings" ("id", "enabled", "floatingEnabled", "updatedAt")
VALUES ('global', false, false, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "MerchantProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "MerchantListing" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Campaign" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignAsset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignPlacement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignApproval" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignInteraction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignUserState" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CampaignSettings" ENABLE ROW LEVEL SECURITY;
