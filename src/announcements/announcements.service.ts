import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAnnouncementDto } from './dto/create-announcement.dto';

const PRIORITY: Record<string, number> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

function versionParts(value?: string | null): number[] {
  if (!value) return [];
  const normalized = value.trim().replace(/^v/i, '');
  if (!/^\d+(?:\.\d+){0,3}$/.test(normalized)) return [];
  const parts = normalized.split('.').map((part) => Number(part));
  return parts.every(Number.isSafeInteger) ? parts : [];
}

function compareVersions(left?: string | null, right?: string | null): number {
  const a = versionParts(left);
  const b = versionParts(right);

  // Missing or malformed client versions must fail closed for update
  // targeting: treat the client as older rather than silently hiding
  // an update campaign (especially a mandatory security release).
  if (b.length > 0 && a.length === 0) return -1;
  if (a.length > 0 && b.length === 0) return 1;

  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

@Injectable()
export class AnnouncementsService {
  constructor(private readonly prisma: PrismaService) {}

  async listAdmin() {
    return this.prisma.announcement.findMany({
      orderBy: [{ updatedAt: 'desc' }],
    });
  }

  async create(adminId: string, dto: CreateAnnouncementDto) {
    this.validateContent(dto);
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    this.validateSchedule(startsAt, endsAt);
    return this.prisma.announcement.create({
      data: {
        title: dto.title,
        message: dto.message,
        type: dto.type,
        priority: dto.priority,
        targetPlatform: dto.targetPlatform,
        startsAt,
        endsAt,
        latestVersion: dto.latestVersion,
        minimumVersion: dto.minimumVersion,
        forceUpdate: dto.forceUpdate,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        imageUrl: dto.imageUrl,
        createdBy: adminId,
        status: 'draft',
      },
    });
  }

  async update(id: string, dto: Partial<CreateAnnouncementDto>) {
    const current = await this.requireAnnouncement(id);
    this.validateContent(dto);
    const startsAt =
      dto.startsAt === undefined
        ? current.startsAt
        : dto.startsAt
          ? new Date(dto.startsAt)
          : null;
    const endsAt =
      dto.endsAt === undefined
        ? current.endsAt
        : dto.endsAt
          ? new Date(dto.endsAt)
          : null;
    this.validateSchedule(startsAt, endsAt);
    return this.prisma.announcement.update({
      where: { id },
      data: {
        title: dto.title,
        message: dto.message,
        type: dto.type,
        priority: dto.priority,
        targetPlatform: dto.targetPlatform,
        startsAt,
        endsAt,
        latestVersion: dto.latestVersion,
        minimumVersion: dto.minimumVersion,
        forceUpdate: dto.forceUpdate,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        imageUrl: dto.imageUrl,
      },
    });
  }

  async publish(id: string) {
    const item = await this.requireAnnouncement(id);
    if (!item.title.trim() || !item.message.trim()) {
      throw new BadRequestException(
        'A title and message are required before publishing.',
      );
    }
    if (item.endsAt && item.endsAt <= new Date()) {
      throw new BadRequestException(
        'An announcement cannot be published with an expiry in the past.',
      );
    }
    if (
      item.type === 'app_update' &&
      (!item.latestVersion || !item.actionUrl)
    ) {
      throw new BadRequestException(
        'App update announcements require a latest version and a verified HTTPS download destination.',
      );
    }
    if (item.forceUpdate && item.type !== 'app_update') {
      throw new BadRequestException(
        'Mandatory update campaigns must use the app_update campaign type.',
      );
    }
    if (
      item.forceUpdate &&
      (!item.latestVersion || !item.minimumVersion || !item.actionUrl)
    ) {
      throw new BadRequestException(
        'Mandatory updates require latest and minimum supported versions plus a verified HTTPS download destination.',
      );
    }
    if (
      item.latestVersion &&
      item.minimumVersion &&
      compareVersions(item.latestVersion, item.minimumVersion) < 0
    ) {
      throw new BadRequestException(
        'The latest app version cannot be lower than the minimum supported version.',
      );
    }
    return this.prisma.announcement.update({
      where: { id },
      data: {
        status:
          item.startsAt && item.startsAt > new Date()
            ? 'scheduled'
            : 'published',
        publishedAt: new Date(),
      },
    });
  }

  async permanentlyDeleteArchivedAnnouncement(id: string) {
    const current = await this.requireAnnouncement(id);
    if (current.status !== 'archived') {
      throw new BadRequestException(
        'Only archived announcements can be permanently deleted. Archive the announcement first.',
      );
    }
    await this.prisma.announcement.delete({ where: { id } });
    return { success: true, id };
  }

  async archive(id: string) {
    await this.requireAnnouncement(id);
    return this.prisma.announcement.update({
      where: { id },
      data: { status: 'archived' },
    });
  }

  async active(
    userId: string | undefined,
    platform: string,
    appVersion?: string,
  ) {
    const now = new Date();
    const dismissed = userId
      ? await this.prisma.announcementDismissal.findMany({
          where: {
            userId,
            OR: [{ isDismissed: true }, { snoozedUntil: { gt: now } }],
          },
          select: { announcementId: true },
        })
      : [];
    const rows = await this.prisma.announcement.findMany({
      where: {
        status: { in: ['published', 'scheduled'] },
        targetPlatform: { in: ['all', platform] },
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
        id: { notIn: dismissed.map((item) => item.announcementId) },
      },
      take: 30,
      select: {
        id: true,
        title: true,
        message: true,
        type: true,
        priority: true,
        targetPlatform: true,
        startsAt: true,
        endsAt: true,
        latestVersion: true,
        minimumVersion: true,
        forceUpdate: true,
        actionLabel: true,
        actionUrl: true,
        imageUrl: true,
        publishedAt: true,
        createdAt: true,
      },
    });

    return rows
      .filter(
        (item) =>
          !item.latestVersion ||
          compareVersions(appVersion, item.latestVersion) < 0,
      )
      .map((item) => ({
        ...item,
        isForcedUpdate:
          item.forceUpdate &&
          !!item.minimumVersion &&
          compareVersions(appVersion, item.minimumVersion) < 0,
      }))
      .sort(
        (a, b) =>
          Number(b.isForcedUpdate) - Number(a.isForcedUpdate) ||
          (PRIORITY[b.priority] || 0) - (PRIORITY[a.priority] || 0) ||
          new Date(b.publishedAt || b.createdAt).getTime() -
            new Date(a.publishedAt || a.createdAt).getTime(),
      );
  }

  async dismiss(
    userId: string | undefined,
    announcementId: string,
    appVersion?: string,
  ) {
    const item = await this.requireAnnouncement(announcementId);
    const isMandatoryForThisVersion =
      item.forceUpdate &&
      !!item.minimumVersion &&
      compareVersions(appVersion, item.minimumVersion) < 0;
    if (isMandatoryForThisVersion) {
      throw new BadRequestException('A mandatory update cannot be dismissed.');
    }
    if (!userId) return { success: true, persisted: false };
    await this.prisma.announcementDismissal.upsert({
      where: { announcementId_userId: { announcementId, userId } },
      create: { announcementId, userId, isDismissed: true },
      update: {
        dismissedAt: new Date(),
        isDismissed: true,
        snoozedUntil: null,
      },
    });
    return { success: true, persisted: true };
  }

  async snooze(
    userId: string | undefined,
    announcementId: string,
    appVersion: string | undefined,
    hours: number,
  ) {
    if (!userId) {
      throw new BadRequestException(
        'Sign in to snooze announcements across sessions.',
      );
    }
    if (![1, 6, 24].includes(hours)) {
      throw new BadRequestException(
        'Snooze duration must be 1, 6, or 24 hours.',
      );
    }
    const item = await this.requireAnnouncement(announcementId);
    const isMandatoryForThisVersion =
      item.forceUpdate &&
      !!item.minimumVersion &&
      compareVersions(appVersion, item.minimumVersion) < 0;
    if (isMandatoryForThisVersion) {
      throw new BadRequestException('A mandatory update cannot be snoozed.');
    }
    const snoozedUntil = new Date(Date.now() + hours * 60 * 60 * 1000);
    await this.prisma.announcementDismissal.upsert({
      where: { announcementId_userId: { announcementId, userId } },
      create: {
        announcementId,
        userId,
        isDismissed: false,
        snoozedUntil,
      },
      update: {
        dismissedAt: new Date(),
        isDismissed: false,
        snoozedUntil,
      },
    });
    return { success: true, persisted: true, snoozedUntil };
  }

  private async requireAnnouncement(id: string) {
    const item = await this.prisma.announcement.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Announcement not found.');
    return item;
  }

  private validateContent(dto: Partial<CreateAnnouncementDto>) {
    if (
      dto.title !== undefined &&
      (typeof dto.title !== 'string' ||
        !dto.title.trim() ||
        dto.title.length > 90)
    ) {
      throw new BadRequestException('Title must contain 1–90 characters.');
    }
    if (
      dto.message !== undefined &&
      (typeof dto.message !== 'string' ||
        !dto.message.trim() ||
        dto.message.length > 500)
    ) {
      throw new BadRequestException('Message must contain 1–500 characters.');
    }
    if (
      dto.type !== undefined &&
      ![
        'general',
        'feature',
        'maintenance',
        'app_update',
        'promotion',
      ].includes(dto.type)
    ) {
      throw new BadRequestException('Unsupported announcement type.');
    }
    if (
      dto.priority !== undefined &&
      !['low', 'normal', 'high', 'critical'].includes(dto.priority)
    ) {
      throw new BadRequestException('Unsupported announcement priority.');
    }
    if (
      dto.targetPlatform !== undefined &&
      !['all', 'android', 'ios', 'web'].includes(dto.targetPlatform)
    ) {
      throw new BadRequestException('Unsupported target platform.');
    }
    for (const value of [dto.actionUrl, dto.imageUrl]) {
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' || value.length > 500) {
        throw new BadRequestException(
          'Announcement links must be valid HTTPS URLs.',
        );
      }
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:' || !parsed.hostname) {
          throw new Error('Invalid URL protocol or host.');
        }
      } catch {
        throw new BadRequestException(
          'Announcement links must be valid HTTPS URLs.',
        );
      }
    }
    for (const version of [dto.latestVersion, dto.minimumVersion]) {
      if (
        version !== undefined &&
        version !== null &&
        (typeof version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(version))
      ) {
        throw new BadRequestException(
          'App versions must use numeric semantic version format, for example 1.2.0.',
        );
      }
    }
    if (dto.forceUpdate !== undefined && typeof dto.forceUpdate !== 'boolean') {
      throw new BadRequestException('forceUpdate must be a boolean.');
    }
    if (
      dto.actionLabel !== undefined &&
      (typeof dto.actionLabel !== 'string' || dto.actionLabel.length > 32)
    ) {
      throw new BadRequestException(
        'Action label must be 32 characters or fewer.',
      );
    }
  }

  private validateSchedule(startsAt?: Date | null, endsAt?: Date | null) {
    if (startsAt && Number.isNaN(startsAt.getTime())) {
      throw new BadRequestException('Publish date is invalid.');
    }
    if (endsAt && Number.isNaN(endsAt.getTime())) {
      throw new BadRequestException('Expiry date is invalid.');
    }
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new BadRequestException(
        'Expiry must be later than the publish date.',
      );
    }
  }
}
