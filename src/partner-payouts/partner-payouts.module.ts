import { Module } from '@nestjs/common';
import { PartnerPayoutsController } from './partner-payouts.controller';
import { PartnerHmacGuard } from './partner-hmac.guard';
import { PartnerPayoutsService } from './partner-payouts.service';

@Module({
  controllers: [PartnerPayoutsController],
  providers: [PartnerHmacGuard, PartnerPayoutsService],
  exports: [PartnerPayoutsService],
})
export class PartnerPayoutsModule {}
