CREATE TABLE "Announcement" (
  "id" TEXT NOT NULL,
  "title" VARCHAR(90) NOT NULL,
  "message" VARCHAR(500) NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'general',
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "status" TEXT NOT NULL DEFAULT 'draft',
  "targetPlatform" TEXT NOT NULL DEFAULT 'all',
  "startsAt" TIMESTAMP(3),
  "endsAt" TIMESTAMP(3),
  "latestVersion" VARCHAR(24),
  "minimumVersion" VARCHAR(24),
  "forceUpdate" BOOLEAN NOT NULL DEFAULT false,
  "actionLabel" VARCHAR(32),
  "actionUrl" VARCHAR(500),
  "imageUrl" VARCHAR(500),
  "createdBy" TEXT,
  "publishedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Announcement_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AnnouncementDismissal" (
  "id" TEXT NOT NULL,
  "announcementId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "isDismissed" BOOLEAN NOT NULL DEFAULT true,
  "snoozedUntil" TIMESTAMP(3),
  CONSTRAINT "AnnouncementDismissal_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AnnouncementDismissal_announcementId_userId_key"
  ON "AnnouncementDismissal"("announcementId", "userId");
CREATE INDEX "Announcement_status_startsAt_endsAt_idx"
  ON "Announcement"("status", "startsAt", "endsAt");
CREATE INDEX "Announcement_targetPlatform_status_idx"
  ON "Announcement"("targetPlatform", "status");
CREATE INDEX "Announcement_createdAt_idx"
  ON "Announcement"("createdAt");
CREATE INDEX "AnnouncementDismissal_userId_dismissedAt_idx"
  ON "AnnouncementDismissal"("userId", "dismissedAt");
CREATE INDEX "AnnouncementDismissal_snoozedUntil_idx"
  ON "AnnouncementDismissal"("snoozedUntil");

ALTER TABLE "AnnouncementDismissal"
  ADD CONSTRAINT "AnnouncementDismissal_announcementId_fkey"
  FOREIGN KEY ("announcementId") REFERENCES "Announcement"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AnnouncementDismissal"
  ADD CONSTRAINT "AnnouncementDismissal_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Keep the announcement tables closed to direct Supabase API roles.
-- The trusted NestJS backend uses the table-owning postgres role.
ALTER TABLE "Announcement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AnnouncementDismissal" ENABLE ROW LEVEL SECURITY;
