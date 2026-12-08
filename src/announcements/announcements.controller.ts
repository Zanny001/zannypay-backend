import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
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
import { CreateAnnouncementDto } from './dto/create-announcement.dto';
import { AnnouncementsService } from './announcements.service';

@Controller('announcements')
@UseGuards(OptionalJwtAuthGuard)
export class CustomerAnnouncementsController {
  constructor(private readonly announcements: AnnouncementsService) {}

  @Get('active')
  active(
    @Req() req,
    @Query('platform') platform = 'all',
    @Query('appVersion') appVersion?: string,
  ) {
    const allowed = ['android', 'ios', 'web'];
    return this.announcements.active(
      req.user?.userId,
      allowed.includes(platform) ? platform : 'all',
      appVersion,
    );
  }

  @Post(':id/dismiss')
  dismiss(
    @Req() req,
    @Param('id') id: string,
    @Body() body: { appVersion?: string },
  ) {
    return this.announcements.dismiss(req.user?.userId, id, body?.appVersion);
  }

  @Post(':id/snooze')
  @UseGuards(JwtAuthGuard)
  snooze(
    @Req() req,
    @Param('id') id: string,
    @Body() body: { appVersion?: string; hours?: number },
  ) {
    return this.announcements.snooze(
      req.user.userId,
      id,
      body?.appVersion,
      body?.hours ?? 24,
    );
  }
}

@Controller('admin/announcements')
@UseGuards(AdminIpAllowlistGuard, AdminJwtAuthGuard, Require2faGuard)
export class AdminAnnouncementsController {
  constructor(
    private readonly announcements: AnnouncementsService,
    private readonly audit: AuditLogService,
  ) {}

  private assertSuperAdmin(req: any) {
    if (req.user?.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Only Super Admins can manage platform announcements.',
      );
    }
  }

  @Get()
  async list(@Req() req) {
    this.assertSuperAdmin(req);
    return this.announcements.listAdmin();
  }

  @Post()
  async create(@Req() req, @Body() dto: CreateAnnouncementDto) {
    this.assertSuperAdmin(req);
    const result = await this.announcements.create(req.user.adminId, dto);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'ANNOUNCEMENT_CREATED',
      targetType: 'ANNOUNCEMENT',
      targetId: result.id,
      metadata: {
        type: result.type,
        priority: result.priority,
        status: result.status,
      },
      ipAddress: req.ip,
    });
    return result;
  }

  @Patch(':id')
  async update(
    @Req() req,
    @Param('id') id: string,
    @Body() dto: Partial<CreateAnnouncementDto>,
  ) {
    this.assertSuperAdmin(req);
    const result = await this.announcements.update(id, dto);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'ANNOUNCEMENT_UPDATED',
      targetType: 'ANNOUNCEMENT',
      targetId: id,
      metadata: { fields: Object.keys(dto) },
      ipAddress: req.ip,
    });
    return result;
  }

  @Post(':id/publish')
  @UseGuards(StepUpGuard)
  async publish(@Req() req, @Param('id') id: string) {
    this.assertSuperAdmin(req);
    const result = await this.announcements.publish(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'ANNOUNCEMENT_PUBLISHED',
      targetType: 'ANNOUNCEMENT',
      targetId: id,
      metadata: { status: result.status, publishedAt: result.publishedAt },
      ipAddress: req.ip,
    });
    return result;
  }

  @Delete(':id')
  @UseGuards(StepUpGuard)
  async permanentlyDelete(
    @Req() req,
    @Param('id') id: string,
  ) {
    this.assertSuperAdmin(req);
    const result = await this.announcements.permanentlyDeleteArchivedAnnouncement(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'ANNOUNCEMENT_PERMANENTLY_DELETED',
      targetType: 'ANNOUNCEMENT',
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
    const result = await this.announcements.archive(id);
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'ANNOUNCEMENT_ARCHIVED',
      targetType: 'ANNOUNCEMENT',
      targetId: id,
      metadata: { status: result.status },
      ipAddress: req.ip,
    });
    return result;
  }
}
