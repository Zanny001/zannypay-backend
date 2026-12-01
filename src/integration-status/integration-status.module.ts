import { Module } from '@nestjs/common';
import { IntegrationStatusController } from './integration-status.controller';
import { IntegrationStatusService } from './integration-status.service';
import { AdminAuthModule } from '../admin-auth/admin-auth.module';
import { AdminSecurityModule } from '../admin-security/admin-security.module';
import { AdminJwtAuthGuard } from '../admin-auth/admin-jwt-auth.guard';
import { RolesGuard } from '../admin-auth/roles.guard';

@Module({
  imports: [AdminAuthModule, AdminSecurityModule],
  controllers: [IntegrationStatusController],
  providers: [IntegrationStatusService, AdminJwtAuthGuard, RolesGuard],
})
export class IntegrationStatusModule {}
