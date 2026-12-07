# ZannyPay Experiences Studio

## Scope

The Experiences Studio adds an admin-controlled campaign and merchant discovery layer. It is separate from the existing Announcement Center, which remains responsible for mandatory app updates and operational notices.

## Safety defaults

- `CampaignSettings.enabled` defaults to `false`.
- `CampaignSettings.floatingEnabled` defaults to `false`.
- Floating campaigns must be dismissible and can only use approved floating slots.
- Merchant-submitted campaigns always enter `PENDING_REVIEW`.
- Merchant submissions cannot request floating placements.
- Only Super Admins with admin 2FA can approve, publish, pause, archive, suspend merchants or change global delivery switches.
- Wallet, transfer, payment authorization, PIN, OTP and receipt screens are not eligible campaign placements.
- Campaign delivery and analytics failures must not block banking operations.
- Marketplace checkout and order settlement are not part of this release.

## Initial supported placements

| Page | Slot |
| --- | --- |
| Home | `HOME_HERO`, `HOME_INLINE`, `HOME_FLOATING` |
| Airtime | `AIRTIME_INLINE` |
| Bills | `BILLS_INLINE` |
| More / Marketplace | `MORE_DISCOVERY`, `MORE_FLOATING` |
| Notifications | `NOTIFICATIONS_INLINE` |
| Business discovery | `BUSINESS_FEATURED`, `BUSINESS_INLINE` |

The allowlist is enforced by the backend; clients cannot create arbitrary placements.

## Content and presentation

Campaign content kinds: advert, sale, promotion, information, announcement, event, product, service, video, trade and update.

Visual styles: Cinematic, Balanced and Minimal.

Presentation formats: Inline, Banner, Carousel, Floating, Bottom sheet and Immersive. Bottom sheets open only after an explicit user action and remain dismissible; immersive content also opens only after an explicit user action. Floating content is a compact overlay with close and optional minimize controls.

## Marketplace listings

- Approved merchants can submit product and service listings.
- A Super Admin can also create listings on behalf of an approved external business.
- Every listing starts in `PENDING_REVIEW` and must be approved before appearing in marketplace discovery.
- Reviewers can approve, reject or request changes; owners can edit and resubmit returned listings.
- Approved listings show title, category, optional NGN price, image and an external details/enquiry link.
- No cart, order, checkout, wallet debit, payment or settlement capability is enabled.

## Merchant lifecycle

1. A Super Admin creates a merchant profile linked to an existing ZannyPay user.
2. The profile enters `PENDING_REVIEW`.
3. A Super Admin approves or rejects the merchant.
4. An approved merchant can submit a campaign.
5. The campaign enters `PENDING_REVIEW`.
6. A Super Admin approves, rejects or requests changes.
7. A merchant can edit and resubmit a campaign returned for changes.
8. Suspending a merchant immediately suppresses its campaigns from delivery and marketplace discovery.

Merchant approval is an internal publishing approval, not a guarantee of products, services or fulfilment.

## Media storage

- Production campaign media uploads require S3-compatible object storage.
- Configure bucket CORS for the admin dashboard origin, `PUT`, and the `Content-Type` header.
- S3 upload authorization signs the content type and content length.
- Local storage is development-only and campaign files are limited to 4 MB.
- HTTPS media URLs can be supplied instead of uploading a file.
- Supported media types: JPEG, PNG, WebP and MP4.

## API areas

- Customer delivery: `GET /campaigns/placements/:pageKey/:slotKey`
- Customer interactions: `POST /campaigns/:id/interactions`
- Marketplace discovery: `GET /campaigns/merchants/approved` and `GET /campaigns/marketplace/listings`
- Merchant campaign submissions: `GET|POST /campaigns/merchant-submissions` and `PATCH /campaigns/merchant-submissions/:id`
- Merchant listings: `GET|POST /campaigns/merchant-listings` and `PATCH /campaigns/merchant-listings/:id`
- Admin campaign management: `/admin/campaigns`
- Admin merchant review and marketplace listings: `/admin/campaigns/merchants` and `/admin/campaigns/listings`
- Admin media authorization: `POST /storage/admin-campaign-presigned-upload`

All admin actions are audited. Campaign delivery is disabled until a Super Admin explicitly enables it in Experiences Studio.
