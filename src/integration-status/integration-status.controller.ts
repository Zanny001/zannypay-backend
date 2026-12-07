import { Controller, Get, UseGuards } from '@nestjs/common';
import { AdminJwtAuthGuard } from '../admin-auth/admin-jwt-auth.guard';
import { RolesGuard } from '../admin-auth/roles.guard';
import { Roles } from '../admin-auth/roles.decorator';
import { Require2faGuard } from '../admin-auth/require-2fa.guard';
import { AdminIpAllowlistGuard } from '../admin-security/admin-ip-allowlist.guard';
import { IntegrationStatusService } from './integration-status.service';

// Provider configuration is operationally sensitive. Only privileged
// finance/platform administrators may inspect it; a customer JWT is not
// sufficient to discover integration readiness.
@UseGuards(
  AdminIpAllowlistGuard,
  AdminJwtAuthGuard,
  RolesGuard,
  Require2faGuard,
)
@Roles('SUPER_ADMIN', 'FINANCE_OFFICER')
@Controller('system/integrations')
export class IntegrationStatusController {
  constructor(private readonly integrationStatus: IntegrationStatusService) {}

  @Get('status')
  getStatus() {
    return this.integrationStatus.getStatus();
  }

  @Get('bank-network')
  getBankNetworkStatus() {
    return this.integrationStatus.getBankNetworkStatus();
  }
}
