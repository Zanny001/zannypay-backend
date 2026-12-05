import { Module } from '@nestjs/common';
import { AdminAuthModule } from '../admin-auth/admin-auth.module';
import { AdminSecurityModule } from '../admin-security/admin-security.module';
import {
  AdminAnnouncementsController,
  CustomerAnnouncementsController,
} from './announcements.controller';
import { AnnouncementsService } from './announcements.service';

@Module({
  imports: [AdminAuthModule, AdminSecurityModule],
  controllers: [CustomerAnnouncementsController, AdminAnnouncementsController],
  providers: [AnnouncementsService],
  exports: [AnnouncementsService],
})
export class AnnouncementsModule {}
