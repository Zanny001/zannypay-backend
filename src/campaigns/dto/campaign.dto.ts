import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CampaignPlacementDto {
  @IsString()
  @MaxLength(60)
  pageKey: string;

  @IsString()
  @MaxLength(60)
  slotKey: string;

  @IsOptional()
  @IsIn(['all', 'android', 'ios', 'web'])
  platform?: string;
}

export class CampaignAssetDto {
  @IsIn(['image', 'video', 'thumbnail'])
  kind: string;

  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(1000)
  url: string;

  @IsString()
  @MaxLength(100)
  mimeType: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  altText?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(20)
  sortOrder?: number;
}

export class CreateCampaignDto {
  @IsOptional()
  @IsIn(['ZANNYPAY', 'APPROVED_BUSINESS'])
  channel?: string;

  @IsOptional()
  @IsUUID()
  merchantProfileId?: string;

  @IsString()
  @MaxLength(100)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  summary?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  body?: string;

  @IsOptional()
  @IsIn([
    'ADVERT',
    'SALE',
    'PROMOTION',
    'INFORMATION',
    'ANNOUNCEMENT',
    'EVENT',
    'PRODUCT',
    'SERVICE',
    'VIDEO',
    'TRADE',
    'UPDATE',
  ])
  kind?: string;

  @IsOptional()
  @IsIn(['CINEMATIC', 'BALANCED', 'MINIMAL'])
  style?: string;

  @IsOptional()
  @IsIn([
    'INLINE',
    'BANNER',
    'CAROUSEL',
    'FLOATING',
    'IMMERSIVE',
    'BOTTOM_SHEET',
  ])
  presentation?: string;

  @IsOptional()
  @IsIn(['all', 'android', 'ios', 'web'])
  targetPlatform?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  priority?: number;

  @IsOptional()
  @IsBoolean()
  dismissible?: boolean;

  @IsOptional()
  @IsBoolean()
  minimizeAllowed?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  frequencyCap?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  cooldownHours?: number;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  actionLabel?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  actionUrl?: string;

  @IsArray()
  @ArrayMaxSize(12)
  placements: CampaignPlacementDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  assets?: CampaignAssetDto[];
}

export class CreateMerchantListingDto {
  @IsUUID()
  merchantProfileId: string;

  @IsIn(['PRODUCT', 'SERVICE'])
  kind: string;

  @IsString()
  @MaxLength(120)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsString()
  @MaxLength(80)
  category: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(999999999)
  price?: number;

  @IsOptional()
  @IsIn(['NGN'])
  currency?: string;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(1000)
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  actionLabel?: string;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  actionUrl?: string;
}

export class ReviewMerchantListingDto {
  @IsIn(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'])
  decision: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsString()
  stepUpCode?: string;

  @IsOptional()
  @IsString()
  stepUpPassword?: string;
}

export class CreateMerchantProfileDto {
  @IsOptional()
  @IsUUID()
  ownerUserId?: string;

  @IsString()
  @MaxLength(120)
  businessName: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  legalName?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(500)
  websiteUrl?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  contactEmail?: string;
}

export class ReviewCampaignDto {
  @IsOptional()
  @IsString()
  stepUpCode?: string;

  @IsOptional()
  @IsString()
  stepUpPassword?: string;

  @IsIn(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'])
  decision: 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

export class CampaignSettingsDto {
  @IsOptional()
  @IsString()
  stepUpCode?: string;

  @IsOptional()
  @IsString()
  stepUpPassword?: string;

  @IsBoolean()
  enabled: boolean;

  @IsBoolean()
  floatingEnabled: boolean;
}

export class CampaignInteractionDto {
  @IsIn([
    'IMPRESSION',
    'CLICK',
    'DISMISS',
    'SNOOZE',
    'VIDEO_START',
    'VIDEO_COMPLETE',
    'ENQUIRY',
    'ASSET_ERROR',
    'ACTION_ERROR',
  ])
  type: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  placement?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  sessionKey?: string;
}
