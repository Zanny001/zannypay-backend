import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class ClientFaultDto {
  @IsString()
  @Matches(/^[a-zA-Z0-9._:-]{8,80}$/)
  requestId: string;

  @IsString()
  @Matches(/^[a-zA-Z0-9 _.-]{1,80}$/)
  screen: string;

  @IsString()
  @MaxLength(80)
  errorName: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  componentStack?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  stackTrace?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  faultType?: string;
}
