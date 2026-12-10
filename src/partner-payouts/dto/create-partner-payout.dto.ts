import { IsInt, IsString, Length, Matches, Max, Min } from 'class-validator';

export class CreatePartnerPayoutDto {
  @IsString()
  @Length(8, 80)
  payoutId!: string;

  @IsString()
  @Length(8, 128)
  @Matches(/^[A-Za-z0-9._:-]+$/)
  idempotencyKey!: string;

  @IsInt()
  @Min(100)
  @Max(1000000000)
  amountKobo!: number;

  @IsString()
  @Matches(/^NGN$/)
  currency!: string;

  @IsString()
  @Matches(/^\d{10}$/)
  accountNumber!: string;

  @IsString()
  @Matches(/^\d{2,8}$/)
  bankCode!: string;

  @IsString()
  @Length(2, 120)
  accountName!: string;

  @IsString()
  @Length(3, 100)
  reason!: string;
}
