import { Cron } from '@nestjs/schedule';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CampaignChannel,
  CampaignInteractionType,
  CampaignKind,
  MerchantListingKind,
  MerchantListingStatus,
  CampaignPresentation,
  CampaignReviewDecision,
  CampaignStatus,
  CampaignStyle,
  MerchantStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CampaignInteractionDto,
  CampaignSettingsDto,
  CreateCampaignDto,
  CreateMerchantListingDto,
  CreateMerchantProfileDto,
  ReviewCampaignDto,
  ReviewMerchantListingDto,
} from './dto/campaign.dto';

const ALLOWED_PLACEMENTS: Record<string, string[]> = {
  HOME: ['HOME_HERO', 'HOME_INLINE', 'HOME_FLOATING'],
  AIRTIME: ['AIRTIME_INLINE'],
  BILLS: ['BILLS_INLINE'],
  MORE: ['MORE_DISCOVERY', 'MORE_FLOATING'],
  NOTIFICATIONS: ['NOTIFICATIONS_INLINE'],
  BUSINESS_DISCOVERY: ['BUSINESS_FEATURED', 'BUSINESS_INLINE'],
};

const PROTECTED_PAGE_KEYS = new Set([
  'LOGIN',
  'SIGNUP',
  'ONBOARDING',
  'OTP',
  'PIN',
  'TRANSFER',
  'TRANSFER_CONFIRMATION',
  'PAYMENT_AUTHORIZATION',
  'PROCESSING',
  'RECEIPT',
  'WALLET',
  'KYC',
  'SECURITY',
]);

@Injectable()
export class CampaignsService {
  constructor(private readonly prisma: PrismaService) {}

  @Cron('* * * * *')
  async refreshCampaignStatuses() {
    const now = new Date();
    await this.prisma.campaign.updateMany({
      where: {
        status: CampaignStatus.PUBLISHED,
        endsAt: { lte: now },
      },
      data: { status: CampaignStatus.EXPIRED },
    });
    await this.prisma.campaign.updateMany({
      where: {
        status: CampaignStatus.SCHEDULED,
        startsAt: { lte: now },
        OR: [{ endsAt: null }, { endsAt: { gt: now } }],
      },
      data: { status: CampaignStatus.PUBLISHED, publishedAt: now },
    });
  }

  async getPlacement(
    userId: string | undefined,
    platform: string,
    pageKey: string,
    slotKey: string,
  ) {
    if (PROTECTED_PAGE_KEYS.has(pageKey)) return [];
    const settings = await this.prisma.campaignSettings.findUnique({
      where: { id: 'global' },
    });
    if (!settings?.enabled) return [];
    if (slotKey.endsWith('_FLOATING') && !settings.floatingEnabled) return [];
    if (!userId) return [];

    const now = new Date();
    const campaigns = await this.prisma.campaign.findMany({
      where: {
        status: CampaignStatus.PUBLISHED,
        targetPlatform: { in: ['all', platform] },
        OR: [{ startsAt: null }, { startsAt: { lte: now } }],
        AND: [
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          {
            OR: [
              { channel: 'ZANNYPAY' },
              {
                channel: { in: ['APPROVED_BUSINESS', 'MARKETPLACE'] },
                merchantProfile: { is: { status: MerchantStatus.APPROVED } },
              },
            ],
          },
        ],
        placements: {
          some: {
            pageKey,
            slotKey,
            enabled: true,
            platform: { in: ['all', platform] },
          },
        },
      },
      select: {
        id: true,
        title: true,
        summary: true,
        body: true,
        channel: true,
        kind: true,
        style: true,
        presentation: true,
        dismissible: true,
        minimizeAllowed: true,
        frequencyCap: true,
        cooldownHours: true,
        actionLabel: true,
        actionUrl: true,
        assets: {
          select: {
            kind: true,
            url: true,
            mimeType: true,
            altText: true,
            sortOrder: true,
          },
          orderBy: { sortOrder: 'asc' },
        },
        placements: {
          where: { pageKey, slotKey, enabled: true },
          select: { pageKey: true, slotKey: true, platform: true },
        },
      },
      orderBy: [{ priority: 'desc' }, { publishedAt: 'desc' }],
      take: 20,
    });

    if (campaigns.length === 0) return [];

    const [states, recentImpressions] = await Promise.all([
      this.prisma.campaignUserState.findMany({
        where: {
          userId,
          campaignId: { in: campaigns.map((campaign) => campaign.id) },
        },
      }),
      this.prisma.campaignInteraction.findMany({
        where: {
          userId,
          campaignId: { in: campaigns.map((campaign) => campaign.id) },
          type: CampaignInteractionType.IMPRESSION,
          createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
        },
        select: { campaignId: true },
      }),
    ]);
    const stateByCampaign = new Map(
      states.map((state) => [state.campaignId, state]),
    );
    const impressionsByCampaign = new Map<string, number>();
    for (const impression of recentImpressions)
      impressionsByCampaign.set(
        impression.campaignId,
        (impressionsByCampaign.get(impression.campaignId) || 0) + 1,
      );
    return campaigns.filter((campaign) => {
      if (campaign.presentation === 'FLOATING' && !settings.floatingEnabled)
        return false;
      const state = stateByCampaign.get(campaign.id);
      if (!state) return true;
      if (state.dismissedAt) return false;
      if (state.snoozedUntil && state.snoozedUntil > now) return false;
      if (
        (impressionsByCampaign.get(campaign.id) || 0) >= campaign.frequencyCap
      )
        return false;
      if (state.lastSeenAt && campaign.cooldownHours > 0) {
        const nextEligibleAt = new Date(
          state.lastSeenAt.getTime() + campaign.cooldownHours * 60 * 60 * 1000,
        );
        if (nextEligibleAt > now) return false;
      }
      return true;
    });
  }

  async createAdminCampaign(adminId: string, dto: CreateCampaignDto) {
    this.validateCampaign(dto);
    const channel = dto.channel || 'ZANNYPAY';
    if (channel === 'APPROVED_BUSINESS') {
      if (!dto.merchantProfileId)
        throw new BadRequestException(
          'Select an approved merchant for this campaign.',
        );
      const merchant = await this.prisma.merchantProfile.findFirst({
        where: { id: dto.merchantProfileId, status: MerchantStatus.APPROVED },
        select: { id: true },
      });
      if (!merchant)
        throw new BadRequestException(
          'Campaigns can only be created for approved merchants.',
        );
    }
    return this.prisma.campaign.create({
      data: {
        title: dto.title.trim(),
        summary: dto.summary,
        body: dto.body,
        channel: channel as CampaignChannel,
        status:
          channel === 'APPROVED_BUSINESS'
            ? CampaignStatus.PENDING_REVIEW
            : CampaignStatus.DRAFT,
        merchantProfileId:
          channel === 'APPROVED_BUSINESS' ? dto.merchantProfileId : null,
        kind: (dto.kind || 'PROMOTION') as CampaignKind,
        style: (dto.style || 'BALANCED') as CampaignStyle,
        presentation: (dto.presentation || 'INLINE') as CampaignPresentation,
        targetPlatform: dto.targetPlatform || 'all',
        priority: dto.priority ?? 0,
        dismissible: dto.dismissible ?? true,
        minimizeAllowed: dto.minimizeAllowed ?? false,
        frequencyCap: dto.frequencyCap ?? 1,
        cooldownHours: dto.cooldownHours ?? 24,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        createdByAdminId: adminId,
        placements: {
          create: dto.placements.map((placement) => ({
            pageKey: placement.pageKey,
            slotKey: placement.slotKey,
            platform: placement.platform || 'all',
          })),
        },
        assets: {
          create: (dto.assets || []).map((asset) => ({
            kind: asset.kind,
            url: asset.url,
            mimeType: asset.mimeType,
            altText: asset.altText,
            sortOrder: asset.sortOrder ?? 0,
          })),
        },
      },
      include: { placements: true, assets: true },
    });
  }

  async createMerchantProfile(adminId: string, dto: CreateMerchantProfileDto) {
    if (dto.ownerUserId) {
      const owner = await this.prisma.user.findUnique({
        where: { id: dto.ownerUserId },
        select: { id: true },
      });
      if (!owner)
        throw new BadRequestException(
          'The merchant owner must have an existing ZannyPay customer account.',
        );
    }
    const profile = await this.prisma.merchantProfile.create({
      data: {
        ownerUserId: dto.ownerUserId,
        createdByAdminId: adminId,
        businessName: dto.businessName.trim(),
        legalName: dto.legalName,
        websiteUrl: dto.websiteUrl,
        contactEmail: dto.contactEmail,
        status: MerchantStatus.PENDING_REVIEW,
      },
    });
    return profile;
  }

  async listMerchants() {
    return this.prisma.merchantProfile.findMany({
      include: {
        campaigns: { select: { id: true, title: true, status: true } },
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 200,
    });
  }

  async suspendMerchant(id: string) {
    const profile = await this.prisma.merchantProfile.findUnique({
      where: { id },
    });
    if (!profile) throw new NotFoundException('Merchant profile not found.');
    if (profile.status !== MerchantStatus.APPROVED) {
      throw new BadRequestException(
        'Only an approved merchant can be suspended.',
      );
    }
    return this.prisma.merchantProfile.update({
      where: { id },
      data: { status: MerchantStatus.SUSPENDED, reviewedAt: new Date() },
    });
  }

  async reviewMerchant(id: string, approved: boolean) {
    const profile = await this.prisma.merchantProfile.findUnique({
      where: { id },
    });
    if (!profile) throw new NotFoundException('Merchant profile not found.');
    if (profile.status === MerchantStatus.SUSPENDED) {
      throw new BadRequestException(
        'A suspended merchant must be reinstated through a separate compliance review.',
      );
    }
    return this.prisma.merchantProfile.update({
      where: { id },
      data: {
        status: approved ? MerchantStatus.APPROVED : MerchantStatus.REJECTED,
        reviewedAt: new Date(),
      },
    });
  }

  async listMerchantSubmissions(userId: string) {
    return this.prisma.campaign.findMany({
      where: {
        channel: 'APPROVED_BUSINESS',
        merchantProfile: { is: { ownerUserId: userId } },
      },
      include: {
        assets: { orderBy: { sortOrder: 'asc' } },
        placements: true,
        approvals: { orderBy: { reviewedAt: 'desc' } },
      },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
  }

  async updateMerchantCampaign(
    userId: string,
    id: string,
    dto: CreateCampaignDto,
  ) {
    this.validateCampaign(dto);
    if (
      dto.presentation === 'FLOATING' ||
      dto.placements.some((placement) =>
        placement.slotKey.endsWith('_FLOATING'),
      )
    ) {
      throw new ForbiddenException(
        'Merchant submissions cannot request floating placements.',
      );
    }
    const current = await this.prisma.campaign.findUnique({
      where: { id },
      include: { merchantProfile: true },
    });
    if (
      !current ||
      current.channel !== 'APPROVED_BUSINESS' ||
      !current.merchantProfile ||
      current.merchantProfile.ownerUserId !== userId
    ) {
      throw new NotFoundException('Merchant campaign submission not found.');
    }
    if (current.merchantProfile.status !== MerchantStatus.APPROVED) {
      throw new ForbiddenException(
        'Suspended or unapproved merchants cannot update campaign submissions.',
      );
    }
    if (
      current.status !== CampaignStatus.DRAFT &&
      current.status !== CampaignStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Only a campaign returned for changes can be edited and resubmitted.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.campaignPlacement.deleteMany({ where: { campaignId: id } });
      await tx.campaignAsset.deleteMany({ where: { campaignId: id } });
      return tx.campaign.update({
        where: { id },
        data: {
          title: dto.title.trim(),
          summary: dto.summary,
          body: dto.body,
          kind: (dto.kind || 'PROMOTION') as any,
          style: (dto.style || 'BALANCED') as any,
          presentation: (dto.presentation || 'INLINE') as any,
          targetPlatform: dto.targetPlatform || 'all',
          priority: 0,
          dismissible: true,
          minimizeAllowed: false,
          frequencyCap: dto.frequencyCap ?? 1,
          cooldownHours: dto.cooldownHours ?? 24,
          startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
          actionLabel: dto.actionLabel,
          actionUrl: dto.actionUrl,
          status: CampaignStatus.PENDING_REVIEW,
          placements: {
            create: dto.placements.map((placement) => ({
              pageKey: placement.pageKey,
              slotKey: placement.slotKey,
              platform: placement.platform || 'all',
            })),
          },
          assets: {
            create: (dto.assets || []).map((asset) => ({
              kind: asset.kind,
              url: asset.url,
              mimeType: asset.mimeType,
              altText: asset.altText,
              sortOrder: asset.sortOrder ?? 0,
            })),
          },
        },
        include: { assets: true, placements: true },
      });
    });
  }

  async submitMerchantCampaign(userId: string, dto: CreateCampaignDto) {
    this.validateCampaign(dto);
    if (
      dto.presentation === 'FLOATING' ||
      dto.placements.some((placement) =>
        placement.slotKey.endsWith('_FLOATING'),
      )
    ) {
      throw new ForbiddenException(
        'Merchant submissions cannot request floating placements. Floating placements are controlled by ZannyPay administrators.',
      );
    }
    const merchant = await this.prisma.merchantProfile.findFirst({
      where: { ownerUserId: userId, status: MerchantStatus.APPROVED },
    });
    if (!merchant)
      throw new ForbiddenException(
        'Only an approved merchant can submit campaign content.',
      );
    return this.prisma.campaign.create({
      data: {
        title: dto.title.trim(),
        summary: dto.summary,
        body: dto.body,
        channel: 'APPROVED_BUSINESS',
        kind: (dto.kind || 'PROMOTION') as any,
        status: CampaignStatus.PENDING_REVIEW,
        style: (dto.style || 'BALANCED') as any,
        presentation: (dto.presentation || 'INLINE') as any,
        targetPlatform: dto.targetPlatform || 'all',
        priority: 0,
        dismissible: true,
        minimizeAllowed: false,
        frequencyCap: dto.frequencyCap ?? 1,
        cooldownHours: dto.cooldownHours ?? 24,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        merchantProfileId: merchant.id,
        placements: {
          create: dto.placements.map((placement) => ({
            pageKey: placement.pageKey,
            slotKey: placement.slotKey,
            platform: placement.platform || 'all',
          })),
        },
        assets: {
          create: (dto.assets || []).map((asset) => ({
            kind: asset.kind,
            url: asset.url,
            mimeType: asset.mimeType,
            altText: asset.altText,
            sortOrder: asset.sortOrder ?? 0,
          })),
        },
      },
      include: { placements: true, assets: true },
    });
  }

  async listAdmin(status?: string, channel?: string) {
    const validStatuses = [
      'DRAFT',
      'PENDING_REVIEW',
      'APPROVED',
      'SCHEDULED',
      'PUBLISHED',
      'PAUSED',
      'REJECTED',
      'EXPIRED',
      'ARCHIVED',
    ];
    const validChannels = ['ZANNYPAY', 'APPROVED_BUSINESS', 'MARKETPLACE'];
    if (status && !validStatuses.includes(status))
      throw new BadRequestException('Unsupported campaign status filter.');
    if (channel && !validChannels.includes(channel))
      throw new BadRequestException('Unsupported campaign channel filter.');
    return this.prisma.campaign.findMany({
      where: {
        ...(status ? { status: status as CampaignStatus } : {}),
        ...(channel ? { channel: channel as CampaignChannel } : {}),
      },
      include: {
        assets: true,
        placements: true,
        merchantProfile: true,
        approvals: { orderBy: { reviewedAt: 'desc' }, take: 3 },
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 200,
    });
  }

  async permanentlyDeleteArchivedCampaign(id: string) {
    const current = await this.requireCampaign(id);
    if (current.status !== CampaignStatus.ARCHIVED) {
      throw new BadRequestException(
        'Only archived campaigns can be permanently deleted. Archive the campaign first.',
      );
    }
    await this.prisma.campaign.delete({ where: { id } });
    return { success: true, id };
  }

  async updateAdminCampaign(id: string, dto: CreateCampaignDto) {
    this.validateCampaign(dto);
    const current = await this.requireCampaign(id);
    const adminManagedChannel =
      current.channel === 'ZANNYPAY' || current.channel === 'APPROVED_BUSINESS';
    if (
      !adminManagedChannel ||
      current.status === CampaignStatus.ARCHIVED ||
      current.status === CampaignStatus.EXPIRED ||
      current.status === CampaignStatus.REJECTED ||
      current.status === CampaignStatus.PENDING_REVIEW
    ) {
      throw new BadRequestException(
        'Only active admin-managed campaigns can be edited. Archived, expired, rejected and pending-review campaigns cannot be edited.',
      );
    }
    if (
      current.channel === 'APPROVED_BUSINESS' &&
      current.merchantProfile?.status !== MerchantStatus.APPROVED
    ) {
      throw new BadRequestException(
        'The associated merchant must remain approved before editing this campaign.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.campaignPlacement.deleteMany({ where: { campaignId: id } });
      await tx.campaignAsset.deleteMany({ where: { campaignId: id } });
      return tx.campaign.update({
        where: { id },
        data: {
          title: dto.title.trim(),
          summary: dto.summary,
          body: dto.body,
          kind: (dto.kind || 'PROMOTION') as any,
          style: (dto.style || 'BALANCED') as any,
          presentation: (dto.presentation || 'INLINE') as any,
          targetPlatform: dto.targetPlatform || 'all',
          priority: dto.priority ?? 0,
          dismissible: dto.dismissible ?? true,
          minimizeAllowed: dto.minimizeAllowed ?? false,
          frequencyCap: dto.frequencyCap ?? 1,
          cooldownHours: dto.cooldownHours ?? 24,
          startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
          actionLabel: dto.actionLabel,
          actionUrl: dto.actionUrl,
          status:
            current.channel === 'APPROVED_BUSINESS'
              ? CampaignStatus.PENDING_REVIEW
              : current.status,
          placements: {
            create: dto.placements.map((placement) => ({
              pageKey: placement.pageKey,
              slotKey: placement.slotKey,
              platform: placement.platform || 'all',
            })),
          },
          assets: {
            create: (dto.assets || []).map((asset) => ({
              kind: asset.kind,
              url: asset.url,
              mimeType: asset.mimeType,
              altText: asset.altText,
              sortOrder: asset.sortOrder ?? 0,
            })),
          },
        },
        include: { placements: true, assets: true },
      });
    });
  }

  private validateMerchantListing(dto: CreateMerchantListingDto) {
    if (!dto.title?.trim() || !dto.category?.trim())
      throw new BadRequestException('Listing title and category are required.');
    for (const [value, label] of [
      [dto.imageUrl, 'Listing image'],
      [dto.actionUrl, 'Listing destination'],
    ] as const) {
      if (!value) continue;
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new BadRequestException(`${label} must be a valid HTTPS URL.`);
      }
      if (!this.isAllowedCampaignUrl(parsed)) {
        throw new BadRequestException(
          `${label} must use HTTPS outside local development.`,
        );
      }
    }
    if (
      dto.price !== undefined &&
      (!Number.isFinite(dto.price) || dto.price < 0)
    ) {
      throw new BadRequestException(
        'Listing price must be a non-negative number.',
      );
    }
  }

  async listMarketplaceListings(category?: string, kind?: string) {
    if (kind && kind !== 'PRODUCT' && kind !== 'SERVICE')
      throw new BadRequestException('Unsupported marketplace listing kind.');
    const settings = await this.prisma.campaignSettings.findUnique({
      where: { id: 'global' },
    });
    if (!settings?.enabled) return [];
    return this.prisma.merchantListing.findMany({
      where: {
        status: MerchantListingStatus.APPROVED,
        ...(category ? { category } : {}),
        ...(kind ? { kind: kind as MerchantListingKind } : {}),
        merchantProfile: { is: { status: MerchantStatus.APPROVED } },
      },
      include: {
        merchantProfile: {
          select: { id: true, businessName: true, websiteUrl: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async listAdminListings(status?: string) {
    if (
      status &&
      !Object.values(MerchantListingStatus).includes(
        status as MerchantListingStatus,
      )
    ) {
      throw new BadRequestException('Unsupported merchant listing status.');
    }
    return this.prisma.merchantListing.findMany({
      where: status ? { status: status as MerchantListingStatus } : {},
      include: { merchantProfile: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
  }

  async createAdminListing(adminId: string, dto: CreateMerchantListingDto) {
    this.validateMerchantListing(dto);
    const merchant = await this.prisma.merchantProfile.findFirst({
      where: { id: dto.merchantProfileId, status: MerchantStatus.APPROVED },
      select: { id: true },
    });
    if (!merchant)
      throw new BadRequestException(
        'Listings can only be created for approved merchants.',
      );
    return this.prisma.merchantListing.create({
      data: {
        merchantProfileId: dto.merchantProfileId,
        kind: dto.kind as MerchantListingKind,
        status: MerchantListingStatus.PENDING_REVIEW,
        title: dto.title.trim(),
        description: dto.description,
        category: dto.category.trim(),
        price: dto.price,
        currency: dto.currency || 'NGN',
        imageUrl: dto.imageUrl,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        createdByAdminId: adminId,
      },
      include: { merchantProfile: true },
    });
  }

  async submitMerchantListing(userId: string, dto: CreateMerchantListingDto) {
    this.validateMerchantListing(dto);
    const merchant = await this.prisma.merchantProfile.findFirst({
      where: {
        id: dto.merchantProfileId,
        ownerUserId: userId,
        status: MerchantStatus.APPROVED,
      },
      select: { id: true },
    });
    if (!merchant)
      throw new ForbiddenException(
        'Only an approved merchant owner can submit listings.',
      );
    return this.prisma.merchantListing.create({
      data: {
        merchantProfileId: merchant.id,
        kind: dto.kind as MerchantListingKind,
        status: MerchantListingStatus.PENDING_REVIEW,
        title: dto.title.trim(),
        description: dto.description,
        category: dto.category.trim(),
        price: dto.price,
        currency: dto.currency || 'NGN',
        imageUrl: dto.imageUrl,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        createdByUserId: userId,
      },
      include: { merchantProfile: true },
    });
  }

  async listMerchantListings(userId: string) {
    return this.prisma.merchantListing.findMany({
      where: { merchantProfile: { is: { ownerUserId: userId } } },
      include: { merchantProfile: true },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
  }

  async updateMerchantListing(
    userId: string,
    id: string,
    dto: CreateMerchantListingDto,
  ) {
    this.validateMerchantListing(dto);
    const current = await this.prisma.merchantListing.findUnique({
      where: { id },
      include: { merchantProfile: true },
    });
    if (!current || current.merchantProfile.ownerUserId !== userId) {
      throw new NotFoundException('Merchant listing not found.');
    }
    if (current.merchantProfile.status !== MerchantStatus.APPROVED) {
      throw new ForbiddenException(
        'Suspended or unapproved merchants cannot update listings.',
      );
    }
    if (
      current.status !== MerchantListingStatus.CHANGES_REQUESTED &&
      current.status !== MerchantListingStatus.REJECTED
    ) {
      throw new BadRequestException(
        'Only listings returned for changes can be edited and resubmitted.',
      );
    }
    if (dto.merchantProfileId !== current.merchantProfileId) {
      throw new BadRequestException(
        'A listing cannot be reassigned to another merchant.',
      );
    }
    return this.prisma.merchantListing.update({
      where: { id },
      data: {
        kind: dto.kind as MerchantListingKind,
        title: dto.title.trim(),
        description: dto.description,
        category: dto.category.trim(),
        price: dto.price,
        currency: dto.currency || 'NGN',
        imageUrl: dto.imageUrl,
        actionLabel: dto.actionLabel,
        actionUrl: dto.actionUrl,
        status: MerchantListingStatus.PENDING_REVIEW,
        reviewedAt: null,
      },
      include: { merchantProfile: true },
    });
  }

  async reviewMerchantListing(id: string, dto: ReviewMerchantListingDto) {
    const listing = await this.prisma.merchantListing.findUnique({
      where: { id },
      include: { merchantProfile: true },
    });
    if (!listing) throw new NotFoundException('Merchant listing not found.');
    if (listing.merchantProfile.status !== MerchantStatus.APPROVED) {
      throw new ForbiddenException(
        'Only listings from approved merchants can be approved.',
      );
    }
    if (listing.status !== MerchantListingStatus.PENDING_REVIEW) {
      throw new BadRequestException(
        'Only pending merchant listings can be reviewed.',
      );
    }
    return this.prisma.merchantListing.update({
      where: { id },
      data: {
        status: dto.decision as MerchantListingStatus,
        reviewedAt: new Date(),
      },
      include: { merchantProfile: true },
    });
  }

  async archiveMerchantListing(id: string) {
    const listing = await this.prisma.merchantListing.findUnique({
      where: { id },
    });
    if (!listing) throw new NotFoundException('Merchant listing not found.');
    return this.prisma.merchantListing.update({
      where: { id },
      data: { status: MerchantListingStatus.ARCHIVED },
    });
  }

  async approvedMerchants() {
    const settings = await this.prisma.campaignSettings.findUnique({
      where: { id: 'global' },
    });
    if (!settings?.enabled) return [];
    const now = new Date();
    const activeCampaignWhere = {
      status: CampaignStatus.PUBLISHED,
      OR: [{ startsAt: null }, { startsAt: { lte: now } }],
      AND: [{ OR: [{ endsAt: null }, { endsAt: { gt: now } }] }],
    };
    return this.prisma.merchantProfile.findMany({
      where: {
        status: MerchantStatus.APPROVED,
        campaigns: { some: activeCampaignWhere },
      },
      select: {
        id: true,
        businessName: true,
        websiteUrl: true,
        campaigns: {
          where: activeCampaignWhere,
          select: {
            id: true,
            title: true,
            summary: true,
            kind: true,
            style: true,
            presentation: true,
            actionLabel: true,
            actionUrl: true,
            assets: { orderBy: { sortOrder: 'asc' } },
          },
        },
      },
      orderBy: { businessName: 'asc' },
      take: 100,
    });
  }

  async reviewCampaign(id: string, reviewerId: string, dto: ReviewCampaignDto) {
    const campaign = await this.requireCampaign(id);
    if (campaign.channel === 'ZANNYPAY')
      throw new BadRequestException(
        'ZannyPay-owned campaigns do not use merchant review.',
      );
    if (campaign.merchantProfile?.status !== MerchantStatus.APPROVED)
      throw new ForbiddenException(
        'The merchant must remain approved throughout campaign review.',
      );
    if (campaign.status !== CampaignStatus.PENDING_REVIEW)
      throw new BadRequestException(
        'Only campaigns pending review can be reviewed.',
      );
    const decision = dto.decision;
    const nextStatus =
      decision === CampaignReviewDecision.APPROVED
        ? CampaignStatus.APPROVED
        : decision === CampaignReviewDecision.REJECTED
          ? CampaignStatus.REJECTED
          : CampaignStatus.DRAFT;
    return this.prisma.$transaction(async (tx) => {
      await tx.campaignApproval.create({
        data: { campaignId: id, reviewerId, decision, notes: dto.notes },
      });
      return tx.campaign.update({
        where: { id },
        data: { status: nextStatus },
        include: {
          approvals: { orderBy: { reviewedAt: 'desc' } },
          placements: true,
          assets: true,
        },
      });
    });
  }

  async publish(id: string) {
    const campaign = await this.requireCampaign(id);
    if (
      campaign.channel !== 'ZANNYPAY' &&
      campaign.merchantProfile?.status !== MerchantStatus.APPROVED
    ) {
      throw new ForbiddenException(
        'A suspended or unapproved merchant cannot publish campaigns.',
      );
    }
    if (
      campaign.channel !== 'ZANNYPAY' &&
      campaign.status !== CampaignStatus.APPROVED &&
      campaign.status !== CampaignStatus.SCHEDULED
    ) {
      throw new ForbiddenException(
        'External business campaigns require explicit admin approval before publishing.',
      );
    }
    if (
      campaign.status !== CampaignStatus.DRAFT &&
      campaign.status !== CampaignStatus.APPROVED &&
      campaign.status !== CampaignStatus.SCHEDULED
    ) {
      throw new BadRequestException(
        'Only draft or approved campaigns can be published.',
      );
    }
    if (!campaign.title.trim() || campaign.placements.length === 0) {
      throw new BadRequestException(
        'A campaign needs a title and at least one valid placement.',
      );
    }
    if (campaign.endsAt && campaign.endsAt <= new Date())
      throw new BadRequestException('Campaign expiry must be in the future.');
    return this.prisma.campaign.update({
      where: { id },
      data: {
        status:
          campaign.startsAt && campaign.startsAt > new Date()
            ? CampaignStatus.SCHEDULED
            : CampaignStatus.PUBLISHED,
        publishedAt: new Date(),
      },
    });
  }

  async archive(id: string) {
    const campaign = await this.requireCampaign(id);
    if (campaign.status === CampaignStatus.ARCHIVED) return campaign;

    // ARCHIVED is excluded by every customer-facing campaign query. Moving
    // directly from PUBLISHED/SCHEDULED therefore removes the campaign from
    // delivery immediately while preserving analytics, approvals and audit history.
    return this.prisma.campaign.update({
      where: { id },
      data: { status: CampaignStatus.ARCHIVED },
    });
  }

  async pause(id: string) {
    const campaign = await this.requireCampaign(id);
    if (
      campaign.status !== CampaignStatus.PUBLISHED &&
      campaign.status !== CampaignStatus.SCHEDULED
    ) {
      throw new BadRequestException(
        'Only published or scheduled campaigns can be paused.',
      );
    }
    return this.prisma.campaign.update({
      where: { id },
      data: { status: CampaignStatus.PAUSED },
    });
  }

  async getSettings() {
    return this.prisma.campaignSettings.upsert({
      where: { id: 'global' },
      create: { id: 'global', enabled: false, floatingEnabled: false },
      update: {},
    });
  }

  async updateSettings(adminId: string, dto: CampaignSettingsDto) {
    return this.prisma.campaignSettings.upsert({
      where: { id: 'global' },
      create: {
        id: 'global',
        enabled: dto.enabled,
        floatingEnabled: dto.enabled && dto.floatingEnabled,
        updatedByAdminId: adminId,
      },
      update: {
        enabled: dto.enabled,
        floatingEnabled: dto.enabled && dto.floatingEnabled,
        updatedByAdminId: adminId,
      },
    });
  }

  async recordInteraction(
    userId: string | undefined,
    id: string,
    dto: CampaignInteractionDto,
  ) {
    if (!userId)
      throw new ForbiddenException(
        'Authentication is required to track campaign interactions.',
      );
    const campaign = await this.requireCampaign(id);
    const settings = await this.prisma.campaignSettings.findUnique({
      where: { id: 'global' },
    });
    if (
      !settings?.enabled ||
      campaign.status !== CampaignStatus.PUBLISHED ||
      (campaign.channel !== 'ZANNYPAY' &&
        campaign.merchantProfile?.status !== MerchantStatus.APPROVED) ||
      (campaign.startsAt && campaign.startsAt > new Date()) ||
      (campaign.endsAt && campaign.endsAt <= new Date())
    ) {
      throw new NotFoundException('Campaign is not available.');
    }
    const [pageKey, slotKey, ...extraPlacementParts] = (
      dto.placement || ''
    ).split('/');
    if (
      extraPlacementParts.length > 0 ||
      !pageKey?.trim() ||
      !slotKey?.trim() ||
      !campaign.placements.some(
        (placement) =>
          placement.enabled &&
          placement.pageKey === pageKey.trim().toUpperCase() &&
          placement.slotKey === slotKey.trim().toUpperCase(),
      ) ||
      (slotKey.trim().toUpperCase().endsWith('_FLOATING') &&
        !settings.floatingEnabled)
    ) {
      throw new BadRequestException(
        'Campaign interaction placement is not valid for this campaign.',
      );
    }
    if (dto.type === 'DISMISS' && !campaign.dismissible)
      throw new BadRequestException('This campaign cannot be dismissed.');
    const type = dto.type as CampaignInteractionType;
    await this.prisma.$transaction(async (tx) => {
      await tx.campaignInteraction.create({
        data: {
          campaignId: id,
          userId,
          type,
          placement: dto.placement,
          sessionKey: dto.sessionKey,
        },
      });
      if (userId) {
        await tx.campaignUserState.upsert({
          where: { campaignId_userId: { campaignId: id, userId } },
          create: {
            campaignId: id,
            userId,
            impressions: type === CampaignInteractionType.IMPRESSION ? 1 : 0,
            dismissedAt:
              type === CampaignInteractionType.DISMISS ? new Date() : null,
            snoozedUntil:
              type === CampaignInteractionType.SNOOZE
                ? new Date(Date.now() + 24 * 60 * 60 * 1000)
                : null,
            lastSeenAt:
              type === CampaignInteractionType.IMPRESSION ? new Date() : null,
          },
          update: {
            ...(type === CampaignInteractionType.IMPRESSION
              ? { impressions: { increment: 1 }, lastSeenAt: new Date() }
              : {}),
            ...(type === CampaignInteractionType.DISMISS
              ? { dismissedAt: new Date() }
              : {}),
            ...(type === CampaignInteractionType.SNOOZE
              ? { snoozedUntil: new Date(Date.now() + 24 * 60 * 60 * 1000) }
              : {}),
          },
        });
      }
    });
    return { success: true };
  }

  async analytics() {
    const rows = await this.prisma.campaignInteraction.groupBy({
      by: ['campaignId', 'type'],
      _count: { _all: true },
      orderBy: { campaignId: 'asc' },
    });
    return rows;
  }

  private async requireCampaign(id: string) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: { placements: true, merchantProfile: true },
    });
    if (!campaign) throw new NotFoundException('Campaign not found.');
    return campaign;
  }

  private isAllowedCampaignUrl(parsed: URL) {
    if (parsed.protocol === 'https:') {
      return (
        !parsed.username &&
        !parsed.password &&
        (!parsed.port || parsed.port === '443')
      );
    }
    const localHosts = new Set([
      'localhost',
      '127.0.0.1',
      '::1',
      '[::1]',
      '10.0.2.2',
    ]);
    return (
      process.env.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      !parsed.username &&
      !parsed.password &&
      localHosts.has(parsed.hostname)
    );
  }

  private validateCampaign(dto: CreateCampaignDto) {
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : null;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (startsAt && Number.isNaN(startsAt.getTime()))
      throw new BadRequestException('Invalid campaign start date.');
    if (endsAt && Number.isNaN(endsAt.getTime()))
      throw new BadRequestException('Invalid campaign expiry date.');
    if (startsAt && endsAt && endsAt <= startsAt)
      throw new BadRequestException(
        'Campaign expiry must be after its start date.',
      );
    if (!Array.isArray(dto.placements) || dto.placements.length === 0)
      throw new BadRequestException(
        'Select at least one approved page placement.',
      );
    for (const placement of dto.placements) {
      const allowed = ALLOWED_PLACEMENTS[placement.pageKey];
      if (
        !allowed ||
        !allowed.includes(placement.slotKey) ||
        PROTECTED_PAGE_KEYS.has(placement.pageKey)
      ) {
        throw new BadRequestException(
          'Campaign placement is not permitted on this page or slot.',
        );
      }
      if (
        (dto.presentation === 'FLOATING') !==
        placement.slotKey.endsWith('_FLOATING')
      ) {
        throw new BadRequestException(
          'Floating presentation and floating page placement must be selected together.',
        );
      }
    }
    if (dto.presentation === 'FLOATING' && dto.dismissible === false) {
      throw new BadRequestException(
        'Floating campaigns must always be dismissible.',
      );
    }
    if (dto.actionUrl) {
      let parsed: URL;
      try {
        parsed = new URL(dto.actionUrl);
      } catch {
        throw new BadRequestException(
          'Campaign destination must be a valid HTTPS URL.',
        );
      }
      if (!this.isAllowedCampaignUrl(parsed))
        throw new BadRequestException(
          'Campaign destination must use HTTPS outside local development.',
        );
    }
    for (const asset of dto.assets || []) {
      let parsed: URL;
      try {
        parsed = new URL(asset.url);
      } catch {
        throw new BadRequestException('Campaign assets must use HTTPS URLs.');
      }
      if (!this.isAllowedCampaignUrl(parsed))
        throw new BadRequestException(
          'Campaign assets must use HTTPS outside local development.',
        );
      const allowedMime =
        asset.kind === 'video'
          ? ['video/mp4']
          : ['image/jpeg', 'image/png', 'image/webp'];
      if (!allowedMime.includes(asset.mimeType))
        throw new BadRequestException(
          'Campaign asset MIME type is not allowed for its media kind.',
        );
    }
  }
}
