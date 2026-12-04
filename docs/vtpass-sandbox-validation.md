# VTpass sandbox purchase validation

ZannyPay supports a dedicated VTpass sandbox purchase path for integration testing. Sandbox purchase requests are not live purchases and must never be routed to the live VTpass host.

## Explicit environment gates

Set all of the following only in a non-production local/test environment:

```dotenv
VTPASS_ENVIRONMENT="sandbox"
VTPASS_SANDBOX_BASE_URL="https://sandbox.vtpass.com/api"
VTPASS_BILL_PAYMENTS_ENABLED="true"
VTPASS_SANDBOX_PURCHASES_ENABLED="true"
VTPASS_SANDBOX_VERIFIED="true"
VTPASS_API_KEY="(sandbox API key)"
VTPASS_PUBLIC_KEY="(sandbox public key)"
VTPASS_SECRET_KEY="(sandbox secret key)"
```

Keep `NODE_ENV` different from `production`. The sandbox client selects only the sandbox credentials and HTTPS VTpass sandbox endpoint. Sandbox gates cannot enable purchases in production.

The live path remains independent and requires `NODE_ENV=production`, `VTPASS_ENVIRONMENT=live`, `VTPASS_BILL_PAYMENTS_ENABLED=true`, `VTPASS_LIVE_PURCHASES_ENABLED=true`, `VTPASS_LIVE_VERIFIED=true`, and live credentials. Do not set these for local testing.

## Test scenarios

Use VTpass's own sandbox account and provider-documented test identifiers only. VTpass states that sandbox test transactions debit the sandbox provider wallet, not the live wallet.

For documented airtime/data scenarios, VTpass publishes test inputs including:

- `08011111111`: successful purchase for the documented MTN/GLO examples.
- `201000000000`: pending/uncertain response.
- `500000000000`: unexpected response (documented for GLO data).
- `400000000000`: no-response simulation (documented for GLO data).
- `300000000000`: timeout simulation (documented for GLO data).

Always confirm the exact test identifier and expected scenario on the specific service's current VTpass documentation before running it. Do not use real customer phone numbers, meter numbers, decoder IDs or live credentials in sandbox test fixtures.

## Required acceptance checks

1. Catalogue and variation reads use the sandbox host and sandbox GET credentials.
2. Customer verification uses the sandbox host and sandbox POST credentials.
3. A purchase creates one pending ZannyPay transaction and reserves the wallet amount once.
4. The provider request uses the persisted, unique Lagos-time request ID.
5. A delivered provider response finalises the transaction exactly once.
6. A definitive provider failure creates exactly one wallet reversal and ledger reversal.
7. Pending, unexpected, no-response and timeout scenarios remain pending until the original request ID is requeried; never submit a second purchase for an uncertain outcome.
8. A repeated idempotency key for the same payload returns the original transaction; reusing it for a different payload is rejected.
9. Receipt and transaction history expose safe customer/provider fields and never expose the internal customer-identifier HMAC.
10. Verify that no request reaches `https://vtpass.com/api` while the environment is sandbox.

## Operational note

Sandbox test wallet funds and sandbox account provisioning are controlled by VTpass. ZannyPay's local wallet reservation is a separate ledger movement and must be reconciled with the provider result. Sandbox test completion is not approval for live purchases.
