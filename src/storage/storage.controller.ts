import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  Body,
  Controller,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { StorageService } from './storage.service';
import { AdminJwtAuthGuard } from '../admin-auth/admin-jwt-auth.guard';
import { Require2faGuard } from '../admin-auth/require-2fa.guard';
import { AdminIpAllowlistGuard } from '../admin-security/admin-ip-allowlist.guard';
import { AuditLogService } from '../audit-log/audit-log.service';

@Controller('storage')
export class StorageController {
  constructor(
    private readonly storageService: StorageService,
    private readonly audit: AuditLogService,
  ) {}

  @UseGuards(AdminIpAllowlistGuard, AdminJwtAuthGuard, Require2faGuard)
  @Post('admin-campaign-presigned-upload')
  async adminCampaignPresignedUpload(
    @Req() req,
    @Body() body: { contentType: string; contentLength: number },
  ) {
    if (req.user?.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Only Super Admins can upload campaign media.',
      );
    }
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'];
    if (!body?.contentType || !allowedTypes.includes(body.contentType)) {
      throw new BadRequestException('Unsupported campaign media type.');
    }
    if (
      !Number.isInteger(body.contentLength) ||
      body.contentLength < 1 ||
      body.contentLength > 50 * 1024 * 1024
    ) {
      throw new BadRequestException(
        'Campaign media must be between 1 byte and 50 MB.',
      );
    }
    const driver = (process.env.STORAGE_DRIVER || 'none').toLowerCase();
    if (driver === 'local' && body.contentLength > 4 * 1024 * 1024) {
      throw new BadRequestException(
        'Local campaign media uploads are limited to 4 MB. Configure S3 for larger media.',
      );
    }
    if (process.env.NODE_ENV === 'production' && driver !== 's3') {
      throw new ServiceUnavailableException(
        'Production campaign media uploads require S3-compatible object storage.',
      );
    }
    if (driver !== 's3' && driver !== 'local') {
      throw new ServiceUnavailableException(
        'Configure S3 or local object storage before uploading campaign media. HTTPS media URLs can still be used.',
      );
    }
    const upload = await this.storageService.createPresignedUpload(
      `campaign-assets/${req.user.adminId}`,
      body.contentType,
    );
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_MEDIA_UPLOAD_AUTHORIZED',
      targetType: 'CAMPAIGN_MEDIA',
      targetId: upload.key,
      metadata: {
        contentType: body.contentType,
        contentLength: body.contentLength,
        method: upload.method,
      },
      ipAddress: req.ip,
    });
    return upload;
  }

  // Any authenticated customer can request an upload slot for their own
  // profile photo / chat attachment / KYC document — the resulting key is
  // prefixed by caller-supplied context (see storeImage/keyPrefix usage
  // elsewhere), never trusted as a path to something else.
  @UseGuards(JwtAuthGuard)
  @Post('presigned-upload')
  async presignedUpload(
    @Body() body: { keyPrefix: string; contentType: string },
  ) {
    if (!body?.keyPrefix || !body?.contentType) {
      throw new BadRequestException('keyPrefix and contentType are required.');
    }
    const allowedPrefixes = [
      'avatars',
      'chat-attachments',
      'kyc-documents',
      'admin-avatars',
    ];
    if (
      !allowedPrefixes.some(
        (p) => body.keyPrefix === p || body.keyPrefix.startsWith(`${p}/`),
      )
    ) {
      throw new BadRequestException(
        `keyPrefix must be one of: ${allowedPrefixes.join(', ')}`,
      );
    }
    return this.storageService.createPresignedUpload(
      body.keyPrefix,
      body.contentType,
    );
  }

  // Small-image fallback for dashboards whose browser cannot reach R2 directly.
  // The browser sends the image to the same-origin admin BFF; this protected
  // endpoint streams the decoded bytes to R2 using backend credentials.
  @UseGuards(AdminIpAllowlistGuard, AdminJwtAuthGuard, Require2faGuard)
  @Post('admin-campaign-inline-upload')
  async adminCampaignInlineUpload(
    @Req() req,
    @Body() body: { dataUri: string },
  ) {
    if (req.user?.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Only Super Admins can upload campaign media.',
      );
    }
    const match =
      typeof body?.dataUri === 'string'
        ? /^data:(image\\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+=*)$/.exec(
            body.dataUri,
          )
        : null;
    if (!match) {
      throw new BadRequestException(
        'Choose a JPEG, PNG or WebP image for the small-image fallback.',
      );
    }
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length < 1 || bytes.length > 2 * 1024 * 1024) {
      throw new BadRequestException(
        'The fallback supports images up to 2 MB. Use direct upload for larger media.',
      );
    }
    if ((process.env.STORAGE_DRIVER || 'none').toLowerCase() !== 's3') {
      throw new ServiceUnavailableException(
        'The campaign image fallback requires S3-compatible object storage.',
      );
    }
    const url = await this.storageService.storeImage(
      body.dataUri,
      `campaign-assets/${req.user.adminId}`,
    );
    if (url === body.dataUri || url.startsWith('data:')) {
      throw new ServiceUnavailableException(
        'Object storage did not confirm the campaign image upload.',
      );
    }
    await this.audit.record({
      adminId: req.user.adminId,
      action: 'CAMPAIGN_MEDIA_UPLOADED_VIA_BACKEND',
      targetType: 'CAMPAIGN_MEDIA',
      targetId: url,
      metadata: { contentType: match[1], contentLength: bytes.length },
      ipAddress: req.ip,
    });
    return { success: true, url };
  }

  @UseGuards(AdminIpAllowlistGuard, AdminJwtAuthGuard, Require2faGuard)
  @Post('admin-campaign-local-upload/:key')
  async adminCampaignLocalUpload(
    @Req() req,
    @Param('key') key: string,
    @Body() body: { dataUri: string },
  ) {
    if (req.user?.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException(
        'Only Super Admins can upload campaign media.',
      );
    }
    const decodedKey = decodeURIComponent(key);
    if (!decodedKey.startsWith(`campaign-assets/${req.user.adminId}/`)) {
      throw new BadRequestException(
        'Campaign media key does not belong to this administrator.',
      );
    }
    if ((process.env.STORAGE_DRIVER || 'none').toLowerCase() !== 'local') {
      throw new BadRequestException('Local campaign uploads are not enabled.');
    }
    if (!body?.dataUri)
      throw new BadRequestException('Campaign media data is required.');
    try {
      const url = this.storageService.saveLocalUploadBody(key, body.dataUri);
      return { success: true, url };
    } catch (error) {
      throw new BadRequestException(
        error?.message || 'Campaign media upload failed.',
      );
    }
  }

  // Only reachable at all when STORAGE_DRIVER=local (createPresignedUpload
  // only ever hands out this URL in that mode) — the S3 path uploads
  // directly to the bucket and never touches this route. No auth guard
  // here specifically because the key itself is an unguessable random
  // token minted by this same backend seconds earlier, the same trust
  // model a real presigned URL uses.
  @Post('local-upload/:key')
  async localUpload(
    @Param('key') key: string,
    @Body() body: { dataUri: string },
  ) {
    if (process.env.STORAGE_DRIVER !== 'local') {
      throw new BadRequestException(
        'Local upload is not enabled on this deployment.',
      );
    }
    const url = this.storageService.saveLocalUploadBody(key, body.dataUri);
    return { success: true, url };
  }
}
