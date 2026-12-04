# Paystack Server Transfer Approval

ZannyPay exposes the Paystack approval callback at:

`POST /api/v1/paystack/transfer-approval`

The `/api/v1` prefix is required by the backend's global API prefix and URI versioning. Configure the full public HTTPS URL (for example, `https://<your-api-host>/api/v1/paystack/transfer-approval`) in Paystack Dashboard → Developers → Transfer approvals.

The callback has a dedicated IP-based throttle of 120 requests per minute, rather than the general API ceiling of 20/minute. Do not remove this abuse protection; review the limit against expected payout volume before rollout.

Select the production domain only after test-mode acceptance.

## Fail-closed policy

The endpoint returns HTTP 200 only when all checks pass:
- Server approval is explicitly enabled.
- Reference is a ZannyPay-generated payout reference.
- Amount is a positive integer in kobo, currency is NGN and source is Paystack balance.
- A locally-created pending external bank debit exists with the exact same reference and amount.
- The transaction has not been flagged and the customer account is not frozen.
- The configured per-transfer cap, UTC-day aggregate cap and rolling 10-minute count cap are all present and not exceeded.

All other requests return HTTP 400. Payout reservation and callback evaluation share a per-customer PostgreSQL transaction advisory lock. The callback also takes row-level `FOR UPDATE` locks on the payout transaction and customer before re-reading fraud/freeze state. This makes concurrent admin flag/freeze updates wait until the approval decision commits or rolls back. The policy aggregate checks and approval audit write run in one database transaction, so concurrent reservations/callbacks for the same customer are serialized. The daily window is UTC. The callback does not call Paystack, send notifications, or perform ledger mutations. A 400 means Paystack rejects the transfer; do not configure the dashboard to blacklist a recipient automatically unless that is a deliberate compliance decision.

## Render environment variables

Set these only after reviewing limits and testing:
- `PAYSTACK_SERVER_APPROVAL_ENABLED=true`
- `PAYSTACK_SERVER_APPROVAL_MAX_AMOUNT_KOBO=<approved maximum in kobo>`
- `PAYSTACK_SERVER_APPROVAL_MAX_DAILY_NGN=<approved customer daily aggregate in NGN>`
- `PAYSTACK_SERVER_APPROVAL_MAX_10M_COUNT=<approved maximum recent payout count>`

Missing or invalid limits fail closed. Keep the feature flag unset/false until the callback is deployed and tested. Do not change `PAYSTACK_LIVE_TRANSFERS_ENABLED` or `PAYSTACK_LIVE_VERIFIED` as part of this change.

## Important Paystack setting

Paystack documents that OTP approval and Server Approval are separate steps. If OTP remains enabled, Server Approval does not remove the OTP step. To enable unattended processing, the business owner must disable per-transfer OTP in Paystack Dashboard (a protected setting change); keep the Server Approval URL enabled as the replacement control. Do this only after test-mode end-to-end verification and internal approval.

## Operational limitations

This first policy is deliberately conservative and NGN-only. It does not treat a Paystack callback as proof of payout success; signed Paystack webhooks and transfer verification remain responsible for settlement. It does not enable live transfers or change production settings. High-value and flagged transactions are rejected rather than routed to manual approval by this callback; manual approval remains available while OTP is enabled.
