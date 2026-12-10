import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CreatePartnerPayoutDto } from './dto/create-partner-payout.dto';
import { PartnerHmacGuard } from './partner-hmac.guard';
import { PartnerPayoutsService } from './partner-payouts.service';

@Controller('partner/payouts')
@UseGuards(PartnerHmacGuard)
export class PartnerPayoutsController {
  constructor(private readonly payouts: PartnerPayoutsService) {}

  @Post()
  create(@Body() dto: CreatePartnerPayoutDto) {
    return this.payouts.create(dto);
  }

  @Get(':payoutId')
  get(@Param('payoutId') payoutId: string) {
    return this.payouts.get(payoutId);
  }
}
