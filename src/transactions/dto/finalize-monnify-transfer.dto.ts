import { IsString, Matches } from 'class-validator';

export class FinalizeMonnifyTransferDto {
  @IsString()
  @Matches(/^\\d{4,8}$/, {
    message: 'Monnify merchant authorization code must contain 4 to 8 digits.',
  })
  otp: string;
}
