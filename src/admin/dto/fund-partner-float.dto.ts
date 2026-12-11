import {
  IsBoolean,
  IsInt,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class FundPartnerFloatDto {
  @IsInt()
  @Min(10000)
  @Max(1000000000000)
  amountKobo!: number;

  @IsString()
  @Length(8, 120)
  @Matches(/^[A-Za-z0-9._:/-]+$/)
  reference!: string;

  @IsString()
  @Length(10, 300)
  reason!: string;

  @IsBoolean()
  confirmedReceived!: boolean;
}
