import { BadRequestException } from '@nestjs/common';
import { AnnouncementsService } from './announcements.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AnnouncementsService', () => {
  const prisma = {
    announcement: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    announcementDismissal: {
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
  };
  const service = new AnnouncementsService(prisma as unknown as PrismaService);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates campaigns as drafts even when a future start time is supplied', async () => {
    prisma.announcement.create.mockResolvedValue({ id: 'a1', status: 'draft' });
    const startsAt = new Date(Date.now() + 60_000).toISOString();

    const result = await service.create('admin-1', {
      title: 'Scheduled update',
      message: 'A new feature is coming.',
      startsAt,
    });

    expect(result.status).toBe('draft');
    expect(prisma.announcement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'draft',
          createdBy: 'admin-1',
          startsAt: new Date(startsAt),
        }),
      }),
    );
  });

  it('archives a published announcement without deleting its history', async () => {
    const published = {
      id: 'a-live',
      status: 'published',
      title: 'Service notice',
    };
    prisma.announcement.findUnique.mockResolvedValue(published);
    prisma.announcement.update.mockResolvedValue({
      ...published,
      status: 'archived',
    });

    await expect(service.archive('a-live')).resolves.toEqual({
      ...published,
      status: 'archived',
    });

    expect(prisma.announcement.update).toHaveBeenCalledWith({
      where: { id: 'a-live' },
      data: { status: 'archived' },
    });
  });

  it('rejects schedules whose expiry is not after their start', async () => {
    await expect(
      service.create('admin-1', {
        title: 'Invalid schedule',
        message: 'This should not be saved.',
        startsAt: '2026-12-10T10:00:00.000Z',
        endsAt: '2026-12-09T10:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.announcement.create).not.toHaveBeenCalled();
  });

  it('returns only public fields and marks an outdated app as requiring an update', async () => {
    prisma.announcementDismissal.findMany.mockResolvedValue([]);
    prisma.announcement.findMany.mockResolvedValue([
      {
        id: 'a1',
        title: 'Update required',
        message: 'Install the current version.',
        type: 'app_update',
        priority: 'low',
        latestVersion: '2.0.0',
        minimumVersion: '1.5.0',
        forceUpdate: true,
        publishedAt: new Date(),
        createdAt: new Date(),
      },
      {
        id: 'a2',
        title: 'General update',
        message: 'Discover a new feature.',
        type: 'feature',
        priority: 'critical',
        latestVersion: null,
        minimumVersion: null,
        forceUpdate: false,
        publishedAt: new Date(),
        createdAt: new Date(),
      },
    ]);

    const result = await service.active('user-1', 'android', '1.0.0');

    expect(result).toHaveLength(2);
    expect(result[0].id).toBe('a1');
    expect(result[0].isForcedUpdate).toBe(true);
    expect(prisma.announcement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          targetPlatform: { in: ['all', 'android'] },
        }),
        select: expect.not.objectContaining({ createdBy: true }),
      }),
    );
  });

  it('shows version-targeted announcements when the client version is missing or malformed', async () => {
    prisma.announcementDismissal.findMany.mockResolvedValue([]);
    prisma.announcement.findMany.mockResolvedValue([
      {
        id: 'a-versioned',
        title: 'Update available',
        message: 'Install the latest version.',
        type: 'app_update',
        priority: 'normal',
        latestVersion: '2.0.0',
        minimumVersion: '1.5.0',
        forceUpdate: true,
        publishedAt: new Date(),
        createdAt: new Date(),
      },
    ]);

    const missingVersion = await service.active(undefined, 'android');
    const malformedVersion = await service.active(
      undefined,
      'android',
      'not-a-version',
    );

    expect(missingVersion[0].isForcedUpdate).toBe(true);
    expect(malformedVersion[0].isForcedUpdate).toBe(true);
  });

  it('does not allow a customer below the minimum version to dismiss a mandatory update', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      forceUpdate: true,
      minimumVersion: '1.5.0',
    });

    await expect(
      service.dismiss('user-1', 'a1', '1.0.0'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.announcementDismissal.upsert).not.toHaveBeenCalled();
  });

  it('allows dismissal after the customer reaches the supported minimum version', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      forceUpdate: true,
      minimumVersion: '1.5.0',
    });
    prisma.announcementDismissal.upsert.mockResolvedValue({ id: 'd1' });

    await expect(service.dismiss('user-1', 'a1', '1.5.0')).resolves.toEqual({
      success: true,
      persisted: true,
    });
    expect(prisma.announcementDismissal.upsert).toHaveBeenCalled();
  });

  it('allows public visitors to dismiss locally without writing a customer record', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      forceUpdate: false,
      minimumVersion: null,
    });

    await expect(service.dismiss(undefined, 'a1', '1.1.2')).resolves.toEqual({
      success: true,
      persisted: false,
    });
    expect(prisma.announcementDismissal.upsert).not.toHaveBeenCalled();
  });

  it('persists a 24-hour snooze for a signed-in customer', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      forceUpdate: false,
      minimumVersion: null,
    });
    prisma.announcementDismissal.upsert.mockResolvedValue({ id: 'd1' });

    const result = await service.snooze('user-1', 'a1', '1.1.2', 24);

    expect(result.success).toBe(true);
    expect(result.persisted).toBe(true);
    expect(result.snoozedUntil.getTime()).toBeGreaterThan(Date.now());
    expect(prisma.announcementDismissal.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          isDismissed: false,
          snoozedUntil: expect.any(Date),
        }),
      }),
    );
  });

  it('does not allow a mandatory update to be snoozed', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      forceUpdate: true,
      minimumVersion: '1.5.0',
    });

    await expect(
      service.snooze('user-1', 'a1', '1.0.0', 24),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.announcementDismissal.upsert).not.toHaveBeenCalled();
  });

  it('rejects mandatory campaigns that are not app updates', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      title: 'Important notice',
      message: 'Please review this notice.',
      type: 'general',
      forceUpdate: true,
      latestVersion: '2.0.0',
      minimumVersion: '1.5.0',
      actionUrl: 'https://example.com/update',
      startsAt: null,
      endsAt: null,
    });

    await expect(service.publish('a1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });

  it('rejects mandatory updates without version thresholds or a download URL', async () => {
    prisma.announcement.findUnique.mockResolvedValue({
      id: 'a1',
      title: 'Update',
      message: 'Install the update.',
      type: 'app_update',
      forceUpdate: true,
      latestVersion: '2.0.0',
      minimumVersion: '1.5.0',
      actionUrl: null,
      startsAt: null,
      endsAt: null,
    });

    await expect(service.publish('a1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.announcement.update).not.toHaveBeenCalled();
  });
});
