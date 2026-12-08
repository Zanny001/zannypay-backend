import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/optional-jwt-auth.guard';
import { AdminJwtAuthGuard } from '../admin-auth/admin-jwt-auth.guard';
import { Require2faGuard } from '../admin-auth/require-2fa.guard';
import { StepUpGuard } from '../admin-auth/step-up.guard';
import { AdminIpAllowlistGuard } from '../admin-security/admin-ip-allowlist.guard';
import { AuditLogService } from '../audit-log/audit-log.service';
import {
  CampaignInteractionDto,
  CampaignSettingsDto,
  CreateCampaignDto,
  CreateMerchantListingDto,
  CreateMerchantProfileDto,
  ReviewCampaignDto,
  ReviewMerchantListingDto,
} from './dto/campaign.dto';
import { CampaignsService } from './campaigns.service';

@Controller('campaigns')
@UseGuards(OptionalJwtAuthGuard)
export class CampaignsController {
  constructor(private readonly campaigns: CampaignsService) {}

  @Get('placements/:pageKey/:slotKey')
  placement(
    @Req() req,
    @Param('pageKey') pageKey: string,
    @Param('slotKey') slotKey: string,
    @Query('platform') platform = 'all',
  ) {
    const allowed = ['android', 'ios', 'web'];
    return this.campaigns.getPlacement(
      req.user?.userId,
      allowed.includes(platform) ? platform : 'all',
      pageKey.toUpperCase(),
      slotKey.toUpperCase(),
    );
  }

  @Get('marketplace/listings')
  marketplaceListings(
    @Query('category') category?: string,
    @Query('kind') kind?: string,
  ) {
    return this.campaigns.listMarketplaceListings(category, kind);
  }

  @Get('merchant-listings')
  @UseGuards(JwtAuthGuard)
  merchantListings(@Req() req) {
    return this.campaigns.listMerchantListings(req.user.userId);
  }

  @Post('merchant-listings')
  @UseGuards(JwtAuthGuard)
  submitMerchantListing(@Req() req, @Body() dto: CreateMerchantListingDto) {
    return this.campaigns.submitMerchantListing(req.user.userId, dto);
  }

  @Patch('merchant-listings/:id')
  @UseGuards(JwtAuthGuard)
  updateMerchantListing(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: CreateMerchantListingDto,
  ) {
    return this.campaigns.updateMerchantListing(req.user.userId, id, dto);
  }

  @Get('merchants/approved')
  approvedMerchants() {
    return this.campaigns.approvedMerchants();
  }

  @Post(':id/interactions')
  @UseGuards(JwtAuthGuard)
  interaction(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: CampaignInteractionDto,
  ) {
    return this.campaigns.recordInteraction(req.user?.userId, id, dto);
  }

  @Get('merchant-submissions')
  @UseGuards(JwtAuthGuard)
  merchantSubmissions(@Req() req) {
    return this.campaigns.listMerchantSubmissions(req.user.userId);
  }

  @Patch('merchant-submissions/:id')
  @UseGuards(JwtAuthGuard)
  updateMerchantSubmission(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: CreateCampaignDto,
  ) {
    return this.campaigns.updateMerchantCampaign(req.user.userId, id, dto);
  }

  @Post('merchant-submissions')
  @UseGuards(JwtAuthGuard)
  submitMerchantCampaign(@Req() req, @Body() dto: CreateCampaignDto) {
    return this.campaigns.submitMerchantCampaign(req.user.userId, dto);
  }
}

@Controller('admin/campaigns')
@UseGuards(AdminIpAllowlistGuard, AdminJwtAuthGuard, Require2faGuard)
export class AdminCampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly audit: AuditLogService,
  ) {}

  private assertSuperAdmin(req: any) {
    if (req.user?.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Only Super Admins can manage campaign publishing.',
      );
    }
  }

  @Get()
  async list(
    @Req() req,
    @Query('status') status?: string,
    @Query('channel') channel?: string,
  ) {
    this.assertSuperAdmin(req);
    return this.campaigns.listAdmin(status, channel);
  }

  @Post()
  async create(@Req() req, @Body() dto: CreateCampaignDto) {
    this.assertSuperAdmin(req);
    const campaign = await this.campaigns.createAdminCampaign(
      req.user.adminId,
      dto,
    );
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_CREATED',
      targetType: 'CAMPAIGN',
      targetId: campaign.id,
      metadata: {
        channel: campaign.channel,
        presentation: campaign.presentation,
        status: campaign.status,
      },
      ipAddress: req.ip,
    });
    return campaign;
  }

  @Get('settings')
  settings(@Req() req) {
    this.assertSuperAdmin(req);
    return this.campaigns.getSettings();
  }

  @Patch('settings')
  @UseGuards(StepUpGuard)
  async updateSettings(@Req() req, @Body() dto: CampaignSettingsDto) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.updateSettings(req.user.adminId, dto);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_SETTINGS_UPDATED',
      targetType: 'CAMPAIGN_SETTINGS',
      targetId: 'global',
      metadata: {
        enabled: result.enabled,
        floatingEnabled: result.floatingEnabled,
      },
      ipAddress: req.ip,
    });
    return result;
  }

  @Patch(':id')
  async update(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: CreateCampaignDto,
  ) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.updateAdminCampaign(id, dto);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_UPDATED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { presentation: result.presentation, status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post(':id/review')
  @UseGuards(StepUpGuard)
  async review(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: ReviewCampaignDto,
  ) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.reviewCampaign(
      id,
      req.user.adminId,
      dto,
    );
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_REVIEWED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { decision: dto.decision },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post(':id/publish')
  @UseGuards(StepUpGuard)
  async publish(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.publish(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_PUBLISHED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { status: result.status, publishedAt: result.publishedAt },
      ipAddress: req.ip,
    });
    return result;
  }

  @Delete(':id')
  @UseGuards(StepUpGuard)
  async permanentlyDelete(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.permanentlyDeleteArchivedCampaign(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_PERMANENTLY_DELETED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { permanent: true },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post(':id/archive')
  @UseGuards(StepUpGuard)
  async archive(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.archive(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_ARCHIVED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post(':id/pause')
  @UseGuards(StepUpGuard)
  async pause(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.pause(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_PAUSED',
      targetType: 'CAMPAIGN',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Get('listings')
  async listings(@Req() req, @Query('status') status?: string) {
    this.assertSuperAdmin(req);
    return this.campaigns.listAdminListings(status);
  }

  @Post('listings')
  @UseGuards(StepUpGuard)
  async createListing(@Req() req, @Body() dto: CreateMerchantListingDto) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.createAdminListing(
      req.user.adminId,
      dto,
    );
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_LISTING_CREATED',
      targetType: 'MERCHANT_LISTING',
      targetId: result.id,
      metadata: {
        merchantProfileId: result.merchantProfileId,
        kind: result.kind,
      },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post('listings/:id/review')
  @UseGuards(StepUpGuard)
  async reviewListing(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: ReviewMerchantListingDto,
  ) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.reviewMerchantListing(id, dto);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_LISTING_REVIEWED',
      targetType: 'MERCHANT_LISTING',
      targetId: id,
      metadata: {
        decision: dto.decision,
        status: result.status,
        notes: dto.notes?.trim() || null,
      },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post('listings/:id/archive')
  @UseGuards(StepUpGuard)
  async archiveListing(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.archiveMerchantListing(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_LISTING_ARCHIVED',
      targetType: 'MERCHANT_LISTING',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Get('merchants')
  merchants(@Req() req) {
    this.assertSuperAdmin(req);
    return this.campaigns.listMerchants();
  }

  @Post('merchants')
  async createMerchant(@Req() req, @Body() dto: CreateMerchantProfileDto) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.createMerchantProfile(
      req.user.adminId,
      dto,
    );
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_PROFILE_CREATED',
      targetType: 'MERCHANT_PROFILE',
      targetId: result.id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post('merchants/:id/approve')
  @UseGuards(StepUpGuard)
  async approveMerchant(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.reviewMerchant(id, true);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_PROFILE_APPROVED',
      targetType: 'MERCHANT_PROFILE',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post('merchants/:id/suspend')
  @UseGuards(StepUpGuard)
  async suspendMerchant(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.suspendMerchant(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_PROFILE_SUSPENDED',
      targetType: 'MERCHANT_PROFILE',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post('merchants/:id/reject')
  @UseGuards(StepUpGuard)
  async rejectMerchant(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.campaigns.reviewMerchant(id, false);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'MERCHANT_PROFILE_REJECTED',
      targetType: 'MERCHANT_PROFILE',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }

  @Get('analytics')
  analytics(@Req() req) {
    this.assertSuperAdmin(req);
    return this.campaigns.analytics();
  }
}
