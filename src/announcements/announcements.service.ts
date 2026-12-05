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
  const match = value.trim().replace(/^v/i, '').match(/^\d+(?:\.\d+){0,3}/);
  return match ? match[0].split('.').map((part) => Number(part)) : [];
}

function compareVersions(left?: string | null, right?: string | null): number {
  const a = versionParts(left);
  const b = versionParts(right);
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
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    this.validateSchedule(startsAt, endsAt);
    return this.prisma.announcement.create({
      data: {
        ...dto,
        startsAt,
        endsAt,
        createdBy: adminId,
        status: 'draft',
      },
    });
  }

  async update(id: string, dto: Partial<CreateAnnouncementDto>) {
    const current = await this.requireAnnouncement(id);
    const startsAt = dto.startsAt === undefined ? current.startsAt : dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt === undefined ? current.endsAt : dto.endsAt ? new Date(dto.endsAt) : null;
    this.validateSchedule(startsAt, endsAt);
    return this.prisma.announcement.update({
      where: { id },
      data: { ...dto, startsAt, endsAt },
    });
  }

  async publish(id: string) {
    const item = await this.requireAnnouncement(id);
    if (!item.title.trim() || !item.message.trim()) {
      throw new BadRequestException('A title and message are required before publishing.');
    }
    if (item.endsAt && item.endsAt <= new Date()) {
      throw new BadRequestException('An announcement cannot be published with an expiry in the past.');
    }
    if (item.type === 'app_update' && !item.actionUrl) {
      throw new BadRequestException('App update announcements require a verified HTTPS download destination.');
    }
    if (item.forceUpdate && (!item.minimumVersion || !item.actionUrl)) {
      throw new BadRequestException('Mandatory updates require a minimum supported version and a verified HTTPS download destination.');
    }
    return this.prisma.announcement.update({
      where: { id },
      data: {
        status: item.startsAt && item.startsAt > new Date() ? 'scheduled' : 'published',
        publishedAt: new Date(),
      },
    });
  }

  async archive(id: string) {
    await this.requireAnnouncement(id);
    return this.prisma.announcement.update({
      where: { id },
      data: { status: 'archived' },
    });
  }

  async active(userId: string, platform: string, appVersion?: string) {
    const now = new Date();
    const dismissed = await this.prisma.announcementDismissal.findMany({
      where: { userId },
      select: { announcementId: true },
    });
    const rows = await this.prisma.announcement.findMany({
      where: {
        status: { in: ['published', 'scheduled'] },
        targetPlatform: { in: ['all', platform] },
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
        id: { notIn: dismissed.map((item) => item.announcementId) },
      },
      take: 30,
    });

    return rows
      .filter((item) => !item.latestVersion || compareVersions(appVersion, item.latestVersion) < 0)
      .map((item) => ({
        ...item,
        isForcedUpdate:
          item.forceUpdate &&
          !!item.minimumVersion &&
          compareVersions(appVersion, item.minimumVersion) < 0,
      }))
      .sort(
        (a, b) =>
          (PRIORITY[b.priority] || 0) - (PRIORITY[a.priority] || 0) ||
          new Date(b.publishedAt || b.createdAt).getTime() -
            new Date(a.publishedAt || a.createdAt).getTime(),
      );
  }

  async dismiss(userId: string, announcementId: string, appVersion?: string) {
    const item = await this.requireAnnouncement(announcementId);
    const isMandatoryForThisVersion =
      item.forceUpdate &&
      !!item.minimumVersion &&
      compareVersions(appVersion, item.minimumVersion) < 0;
    if (isMandatoryForThisVersion) {
      throw new BadRequestException('A mandatory update cannot be dismissed.');
    }
    await this.prisma.announcementDismissal.upsert({
      where: { announcementId_userId: { announcementId, userId } },
      create: { announcementId, userId },
      update: { dismissedAt: new Date() },
    });
    return { success: true };
  }

  private async requireAnnouncement(id: string) {
    const item = await this.prisma.announcement.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Announcement not found.');
    return item;
  }

  private validateSchedule(startsAt?: Date | null, endsAt?: Date | null) {
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new BadRequestException('Expiry must be later than the publish date.');
    }
  }
}
