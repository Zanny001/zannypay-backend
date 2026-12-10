import { IsString, Matches } from 'class-validator';

export class RevokePartnerBeneficiaryDto {
  @IsString()
  @Matches(/^[a-f0-9]{64}$/i)
  beneficiaryToken!: string;
}
