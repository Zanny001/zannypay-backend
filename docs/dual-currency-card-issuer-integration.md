# Dual-currency virtual card issuer integration

## Product decision

ZannyPay intends to offer both USD and NGN virtual cards. The existing card API already accepts only `USD` and `NGN`; unsupported currencies are rejected before the issuer is called. Currency is stored on each card and is now included in the `card_created` analytics event.

## Issuer candidate: Bridgecard

Bridgecard is the first integration candidate, not yet an approved production dependency.

Official documentation:
- [Environments and authentication](https://docs.bridgecard.co/introduction)
- [Integration guide](https://docs.bridgecard.co/introduction/integration-guide)
- [Cardholder API](https://docs.bridgecard.co/reference/api-reference/cardholder)
- [USD cards](https://docs.bridgecard.co/reference/api-reference/usd-cards)
- [NGN cards](https://docs.bridgecard.co/reference/api-reference/naira-cards)
- [Webhook events and authentication](https://docs.bridgecard.co/reference/api-reference/webhook-events)

The docs describe separate USD and NGN card products. The general introduction currently also contains a statement that only virtual dollar cards are supported, while the dedicated Naira Cards reference describes NGN virtual Mastercard issuance. Before enabling either product in production, obtain written confirmation from Bridgecard that the ZannyPay programme/account is eligible for both products, and confirm supported customer residency, KYC requirements, card limits, fees, funding rails, settlement and commercial terms.

## Required implementation sequence

1. **Provider configuration and fail-closed selection**
   - Add a dedicated Bridgecard provider adapter behind an explicit provider selector.
   - Keep the mock issuer unavailable in production.
   - Never infer live mode from the presence of a key; require separate environment and release gates.
   - Keep sandbox and production credentials separate and store them only in Render secret environment variables.

2. **Cardholder onboarding and KYC**
   - Bridgecard's cardholder registration requires verified identity and structured address/contact details. The Nigerian flow references BVN identity; the NGN card creation reference additionally requires NIN.
   - Use existing ZannyPay KYC approval as a prerequisite, but do not assume existing KYC data alone satisfies issuer requirements.
   - Add a dedicated provider-cardholder record/status and persist only the provider's opaque cardholder ID and verification state. Do not store raw BVN/NIN in provider metadata or logs.
   - Support asynchronous verification and manual-review webhooks; do not allow card creation until the provider confirms the cardholder is active and ID-verified.

3. **Currency-specific issuance**
   - USD and NGN issuance use different documented card products and payloads. The provider adapter must explicitly branch by currency and validate the returned currency before persisting the card.
   - The NGN endpoint requires a four-digit card PIN encrypted using Bridgecard's documented AES-256 scheme. Do not log, persist or reuse the plaintext PIN. Implement this only after a security review of the exact crypto package/format and key handling.
   - Use provider idempotency or a durable local issuance request ID. A timeout/unknown result must be reconciled before retrying to avoid duplicate cards.

4. **Sensitive card data**
   - Bridgecard advises against storing PAN/CVV unless PCI-DSS compliant and provides a relay endpoint for revealing card details.
   - The current ZannyPay CardsService stores `issued.cardNumber` and reveals it from the database after PIN re-authentication. A production issuer adapter must not return/store PAN or CVV in that flow.
   - Replace local PAN reveal with a provider-backed, PIN-gated, short-lived reveal response through the issuer's approved relay path. Do not cache card secrets or write them to logs, analytics, database rows, crash reports or mobile persistent storage.

5. **Lifecycle and money movement**
   - Implement provider-backed freeze/unfreeze, close/terminate, card balance, card funding/unloading and transaction history; do not represent a database-only state change as a network-level freeze.
   - Funding/unloading are asynchronous in the documented flow. Create pending records first, settle only from authenticated webhooks or a provider status query, and use idempotency keys and reconciliation.
   - Keep card balances separate from the ZannyPay wallet ledger. Any wallet-to-card funding path needs an explicit reserve/debit, provider confirmation, and exactly-once reversal on definitive failure. Unknown outcomes remain pending and are queried, never blindly resubmitted.
   - Verify webhook signatures using the correct environment-specific webhook secret before processing events; persist event IDs for replay protection.

## Proposed Render environment contract (not yet applied)

```env
CARD_ISSUING_PROVIDER=mock
BRIDGECARD_ENVIRONMENT=sandbox
BRIDGECARD_ENABLED=false
BRIDGECARD_LIVE_ENABLED=false
BRIDGECARD_SANDBOX_TOKEN=
BRIDGECARD_SANDBOX_SECRET_KEY=
BRIDGECARD_SANDBOX_WEBHOOK_SECRET=
BRIDGECARD_LIVE_TOKEN=
BRIDGECARD_LIVE_SECRET_KEY=
BRIDGECARD_LIVE_WEBHOOK_SECRET=
```

These names are a proposed contract, not currently wired settings. Do not add placeholder values to production. Do not select Bridgecard or enable card creation until the adapter, database migration, webhook verification, cardholder KYC lifecycle, PAN relay, idempotency/reconciliation and sandbox tests are complete.

## Acceptance gates

- Sandbox USD and NGN cardholder verification and card creation.
- Correct currency/network mapping and provider response validation.
- No PAN/CVV persisted or exposed by ordinary card-list endpoints.
- PIN-gated provider relay reveal, rate limits and no sensitive logging.
- Freeze/unfreeze, funding, unloading, balance and transaction-feed tests.
- Signed webhook success/failure/replay tests.
- Duplicate-request and timeout reconciliation tests.
- Ledger reconciliation and definitive-failure refund tests for any wallet-funded card load.
- Written issuer confirmation of both products and production approval.
- Separate production release approval; no live card or payout gates are enabled by this work.


## Paystack environment note

The current `PaystackTransfersService` does not read `PAYSTACK_ENVIRONMENT`. Paystack's API host is fixed to `https://api.paystack.co`; the configured secret-key prefix determines whether the current implementation treats the credentials as test (`sk_test_`) or live (`sk_live_`). Do not add `PAYSTACK_ENVIRONMENT=live` expecting it to switch the integration. For production payouts, the code additionally requires `NODE_ENV=production`, `PAYSTACK_TRANSFERS_ENABLED=true`, `PAYSTACK_LIVE_TRANSFERS_ENABLED=true` and `PAYSTACK_LIVE_VERIFIED=true`. Keep the live payout gates disabled until provider approval and controlled end-to-end acceptance are complete.
