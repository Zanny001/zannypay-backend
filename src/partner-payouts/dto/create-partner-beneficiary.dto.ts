import { IsString, Matches } from 'class-validator';

export class CreatePartnerBeneficiaryDto {
  @IsString()
  @Matches(/^\d{10}$/)
  accountNumber!: string;

  @IsString()
  @Matches(/^\d{2,8}$/)
  bankCode!: string;
}
