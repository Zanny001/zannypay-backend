import { Global, Module } from '@nestjs/common';
import { StorageController } from './storage.controller';
import { StorageService } from './storage.service';
import { AdminAuthModule } from '../admin-auth/admin-auth.module';
import { AdminSecurityModule } from '../admin-security/admin-security.module';

// @Global, same pattern as AuditLogModule/NotificationsModule — needed by
// UserModule (profile photos), SupportModule (chat attachments),
// AdminAuthModule (admin profile photos), and a future KYC documents
// module. Import once in AppModule.
@Global()
@Module({
  imports: [AdminAuthModule, AdminSecurityModule],
  controllers: [StorageController],
  providers: [StorageService],
  exports: [StorageService],
})
export class StorageModule {}
