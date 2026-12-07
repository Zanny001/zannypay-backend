import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/admin-auth.module';
import { AdminSecurityModule } from '../admin-security/admin-security.module';
import {
  CampaignsController,
  AdminCampaignsController,
} from './campaigns.controller';
import { CampaignsService } from './campaigns.service';

@Module({
  imports: [AdminAuthModule, AdminSecurityModule],
  controllers: [CampaignsController, AdminCampaignsController],
  providers: [CampaignsService],
  exports: [CampaignsService],
})
export class CampaignsModule {}
