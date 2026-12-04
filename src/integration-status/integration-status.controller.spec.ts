import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../admin-auth/roles.decorator';
import { IntegrationStatusController } from './integration-status.controller';
import { AdminIpAllowlistGuard } from '../admin-security/admin-ip-allowlist.guard';
import { AdminJwtAuthGuard } from '../admin-auth/admin-jwt-auth.guard';
import { RolesGuard } from '../admin-auth/roles.guard';
import { Require2faGuard } from '../admin-auth/require-2fa.guard';

describe('IntegrationStatusController security', () => {
  it('requires admin IP, admin JWT, role and 2FA guards', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      IntegrationStatusController,
    );
    expect(guards).toEqual([
      AdminIpAllowlistGuard,
      AdminJwtAuthGuard,
      RolesGuard,
      Require2faGuard,
    ]);
  });

  it('limits readiness visibility to finance and super admins', () => {
    expect(Reflect.getMetadata(ROLES_KEY, IntegrationStatusController)).toEqual(
      ['SUPER_ADMIN', 'FINANCE_OFFICER'],
    );
  });
});
