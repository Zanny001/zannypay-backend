import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { PartnerHmacGuard } from './partner-hmac.guard';
import { PartnerPayoutsService } from './partner-payouts.service';
import { CreatePartnerBeneficiaryDto } from './dto/create-partner-beneficiary.dto';

@Controller('partner')
@UseGuards(PartnerHmacGuard)
export class PartnerBeneficiariesController {
  constructor(private readonly payouts: PartnerPayoutsService) {}

  @Get('banks')
  listBanks() {
    return this.payouts.listBanks();
  }

  @Post('beneficiaries')
  create(@Body() dto: CreatePartnerBeneficiaryDto) {
    return this.payouts.createBeneficiary(dto);
  }
}
