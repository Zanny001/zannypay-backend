import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { validate } from 'class-validator';
import { CampaignInteractionDto, CreateCampaignDto } from './dto/campaign.dto';
import { CampaignsService } from './campaigns.service';
import { PrismaService } from '../prisma/prisma.service';

describe('CampaignsService', () => {
  const prisma = {
    campaign: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    campaignSettings: { findUnique: jest.fn(), upsert: jest.fn() },
    campaignUserState: { findMany: jest.fn(), upsert: jest.fn() },
    campaignInteraction: {
      findMany: jest.fn(),
      create: jest.fn(),
      groupBy: jest.fn(),
    },
    merchantProfile: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    campaignApproval: { create: jest.fn() },
    merchantListing: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const service = new CampaignsService(prisma as unknown as PrismaService);

  beforeEach(() => jest.clearAllMocks());

  it.each(['ASSET_ERROR', 'ACTION_ERROR'])(
    'accepts %s campaign diagnostics interactions',
    async (type) => {
      const dto = Object.assign(new CampaignInteractionDto(), { type });
      await expect(validate(dto)).resolves.toHaveLength(0);
    },
  );

  it('accepts bottom-sheet presentation in campaign payloads', async () => {
    const dto = Object.assign(new CreateCampaignDto(), {
      title: 'A bottom-sheet campaign',
      presentation: 'BOTTOM_SHEET',
      placements: [{ pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
    });
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it('fails closed when global campaign delivery is disabled', async () => {
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: false,
      floatingEnabled: false,
    });

    await expect(
      service.getPlacement('user-1', 'android', 'HOME', 'HOME_INLINE'),
    ).resolves.toEqual([]);
    expect(prisma.campaign.findMany).not.toHaveBeenCalled();
  });

  it('never returns floating campaigns while the floating kill switch is off', async () => {
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: true,
      floatingEnabled: false,
    });
    prisma.campaign.findMany.mockResolvedValue([]);

    await expect(
      service.getPlacement('user-1', 'android', 'HOME', 'HOME_FLOATING'),
    ).resolves.toEqual([]);
    expect(prisma.campaign.findMany).not.toHaveBeenCalled();
  });

  it('keeps marketplace discovery disabled while the global campaign switch is off', async () => {
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: false,
      floatingEnabled: false,
    });

    await expect(service.approvedMerchants()).resolves.toEqual([]);
    expect(prisma.merchantProfile.findMany).not.toHaveBeenCalled();
  });

  it('allows bottom-sheet campaigns on approved non-floating placements', async () => {
    prisma.campaign.create.mockResolvedValue({
      id: 'campaign-bottom-sheet',
      presentation: 'BOTTOM_SHEET',
    });

    await expect(
      service.createAdminCampaign('admin-1', {
        title: 'A bottom-sheet campaign',
        presentation: 'BOTTOM_SHEET',
        placements: [{ pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
      }),
    ).resolves.toEqual(
      expect.objectContaining({ id: 'campaign-bottom-sheet' }),
    );

    expect(prisma.campaign.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ presentation: 'BOTTOM_SHEET' }),
      }),
    );
  });

  it('requires every floating campaign to be dismissible', async () => {
    await expect(
      service.createAdminCampaign('admin-1', {
        title: 'Undismissible floating campaign',
        presentation: 'FLOATING',
        dismissible: false,
        placements: [{ pageKey: 'HOME', slotKey: 'HOME_FLOATING' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('rejects campaign placements on protected transaction and authentication pages', async () => {
    await expect(
      service.createAdminCampaign('admin-1', {
        title: 'Unsafe overlay',
        placements: [
          {
            pageKey: 'TRANSFER_CONFIRMATION',
            slotKey: 'TRANSFER_CONFIRMATION',
          },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('requires a matching floating presentation and floating placement', async () => {
    await expect(
      service.createAdminCampaign('admin-1', {
        title: 'Floating campaign',
        presentation: 'FLOATING',
        placements: [{ pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('records interactions only for enabled campaigns and configured placements', async () => {
    prisma.campaign.findUnique.mockResolvedValue({
      id: 'campaign-1',
      status: 'PUBLISHED',
      channel: 'ZANNYPAY',
      merchantProfile: null,
      startsAt: null,
      endsAt: null,
      dismissible: true,
      placements: [{ enabled: true, pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
    });
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: true,
      floatingEnabled: false,
    });
    prisma.$transaction.mockImplementation(async (callback) =>
      callback(prisma),
    );

    await expect(
      service.recordInteraction('user-1', 'campaign-1', {
        type: 'CLICK',
        placement: 'HOME/HOME_INLINE',
      }),
    ).resolves.toEqual({ success: true });

    expect(prisma.campaignInteraction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          campaignId: 'campaign-1',
          userId: 'user-1',
          type: 'CLICK',
          placement: 'HOME/HOME_INLINE',
        }),
      }),
    );
  });

  it('rejects campaign interactions when global delivery has been disabled', async () => {
    prisma.campaign.findUnique.mockResolvedValue({
      id: 'campaign-1',
      status: 'PUBLISHED',
      channel: 'ZANNYPAY',
      merchantProfile: null,
      startsAt: null,
      endsAt: null,
      dismissible: true,
      placements: [{ enabled: true, pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
    });
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: false,
      floatingEnabled: false,
    });

    await expect(
      service.recordInteraction('user-1', 'campaign-1', {
        type: 'IMPRESSION',
        placement: 'HOME/HOME_INLINE',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.campaignInteraction.create).not.toHaveBeenCalled();
  });

  it('rejects campaign interactions for placements not assigned to the campaign', async () => {
    prisma.campaign.findUnique.mockResolvedValue({
      id: 'campaign-1',
      status: 'PUBLISHED',
      channel: 'ZANNYPAY',
      merchantProfile: null,
      startsAt: null,
      endsAt: null,
      dismissible: true,
      placements: [{ enabled: true, pageKey: 'HOME', slotKey: 'HOME_INLINE' }],
    });
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: true,
      floatingEnabled: false,
    });

    await expect(
      service.recordInteraction('user-1', 'campaign-1', {
        type: 'CLICK',
        placement: 'BILLS/BILLS_INLINE',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.campaignInteraction.create).not.toHaveBeenCalled();
  });

  it('keeps marketplace listings hidden while global campaign delivery is disabled', async () => {
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: false,
      floatingEnabled: false,
    });

    await expect(service.listMarketplaceListings()).resolves.toEqual([]);
    expect(prisma.merchantListing.findMany).not.toHaveBeenCalled();
  });

  it('creates external product listings in the mandatory review queue', async () => {
    prisma.merchantProfile.findFirst.mockResolvedValue({ id: 'merchant-1' });
    prisma.merchantListing.create.mockResolvedValue({
      id: 'listing-1',
      status: 'PENDING_REVIEW',
    });

    await service.createAdminListing('admin-1', {
      merchantProfileId: 'merchant-1',
      kind: 'PRODUCT',
      title: 'Wireless headphones',
      category: 'Electronics',
      price: 25000,
    });

    expect(prisma.merchantListing.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          merchantProfileId: 'merchant-1',
          kind: 'PRODUCT',
          status: 'PENDING_REVIEW',
          createdByAdminId: 'admin-1',
        }),
      }),
    );
  });

  it('returns a client validation error for malformed merchant image URLs', async () => {
    await expect(
      service.createAdminListing('admin-1', {
        merchantProfileId: 'merchant-1',
        kind: 'PRODUCT',
        title: 'Invalid image URL',
        category: 'Electronics',
        imageUrl: 'not-a-valid-url',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.merchantProfile.findFirst).not.toHaveBeenCalled();
  });

  it('returns a client validation error for malformed merchant action URLs', async () => {
    await expect(
      service.createAdminListing('admin-1', {
        merchantProfileId: 'merchant-1',
        kind: 'SERVICE',
        title: 'Invalid destination URL',
        category: 'Services',
        actionUrl: 'not-a-valid-url',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.merchantProfile.findFirst).not.toHaveBeenCalled();
  });

  it('serves only approved merchant listings from approved merchants', async () => {
    prisma.campaignSettings.findUnique.mockResolvedValue({
      id: 'global',
      enabled: true,
      floatingEnabled: false,
    });
    prisma.merchantListing.findMany.mockResolvedValue([]);

    await expect(
      service.listMarketplaceListings('Electronics', 'PRODUCT'),
    ).resolves.toEqual([]);

    expect(prisma.merchantListing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'APPROVED',
          category: 'Electronics',
          kind: 'PRODUCT',
          merchantProfile: { is: { status: 'APPROVED' } },
        },
      }),
    );
  });

  it('approves only a pending listing from an approved merchant', async () => {
    prisma.merchantListing.findUnique.mockResolvedValue({
      id: 'listing-1',
      status: 'PENDING_REVIEW',
      merchantProfile: { status: 'APPROVED' },
    });
    prisma.merchantListing.update.mockResolvedValue({
      id: 'listing-1',
      status: 'APPROVED',
    });

    await service.reviewMerchantListing('listing-1', { decision: 'APPROVED' });

    expect(prisma.merchantListing.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'listing-1' },
        data: expect.objectContaining({ status: 'APPROVED' }),
      }),
    );
  });

  it('creates admin-managed external campaigns in the mandatory review queue', async () => {
    prisma.merchantProfile.findFirst.mockResolvedValue({ id: 'merchant-1' });
    prisma.campaign.create.mockResolvedValue({
      id: 'campaign-1',
      status: 'PENDING_REVIEW',
    });

    await service.createAdminCampaign('admin-1', {
      title: 'Approved merchant offer',
      channel: 'APPROVED_BUSINESS',
      merchantProfileId: 'merchant-1',
      placements: [{ pageKey: 'MORE', slotKey: 'MORE_DISCOVERY' }],
    });

    expect(prisma.campaign.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          channel: 'APPROVED_BUSINESS',
          merchantProfileId: 'merchant-1',
          status: 'PENDING_REVIEW',
          createdByAdminId: 'admin-1',
        }),
      }),
    );
  });

  it('requires approved merchant ownership before accepting external campaign submissions', async () => {
    prisma.merchantProfile.findFirst.mockResolvedValue(null);

    await expect(
      service.submitMerchantCampaign('user-1', {
        title: 'External offer',
        placements: [{ pageKey: 'MORE', slotKey: 'MORE_DISCOVERY' }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('does not allow merchant submissions to request floating placements', async () => {
    prisma.merchantProfile.findFirst.mockResolvedValue({
      id: 'merchant-1',
      status: 'APPROVED',
    });

    await expect(
      service.submitMerchantCampaign('user-1', {
        title: 'External floating offer',
        presentation: 'FLOATING',
        placements: [{ pageKey: 'HOME', slotKey: 'HOME_FLOATING' }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.campaign.create).not.toHaveBeenCalled();
  });

  it('archives published and scheduled campaigns immediately without deleting their history', async () => {
    for (const status of ['PUBLISHED', 'SCHEDULED']) {
      jest.clearAllMocks();
      const campaign = {
        id: `campaign-${status.toLowerCase()}`,
        status,
        placements: [],
        merchantProfile: null,
      };
      prisma.campaign.findUnique.mockResolvedValue(campaign);
      prisma.campaign.update.mockResolvedValue({
        ...campaign,
        status: 'ARCHIVED',
      });

      await expect(
        service.archive(campaign.id),
      ).resolves.toEqual(expect.objectContaining({ status: 'ARCHIVED' }));

      expect(prisma.campaign.update).toHaveBeenCalledWith({
        where: { id: campaign.id },
        data: { status: 'ARCHIVED' },
      });
    }
  });

  it('does not rewrite an already archived campaign', async () => {
    const campaign = {
      id: 'campaign-archived',
      status: 'ARCHIVED',
      placements: [],
      merchantProfile: null,
    };
    prisma.campaign.findUnique.mockResolvedValue(campaign);

    await expect(service.archive(campaign.id)).resolves.toBe(campaign);
    expect(prisma.campaign.update).not.toHaveBeenCalled();
  });

  it('keeps external campaigns in review until an administrator approves them', async () => {
    prisma.campaign.findUnique.mockResolvedValue({
      id: 'campaign-1',
      channel: 'APPROVED_BUSINESS',
      status: 'PENDING_REVIEW',
      title: 'Merchant offer',
      placements: [{ pageKey: 'MORE', slotKey: 'MORE_DISCOVERY' }],
      endsAt: null,
      startsAt: null,
    });

    await expect(service.publish('campaign-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.campaign.update).not.toHaveBeenCalled();
  });
});
