# ZannyChat partner payout API

This API is a dedicated server-to-server payout boundary. It is not a customer-wallet transfer API.

## Release gates

Keep ZANNYCHAT_PARTNER_API_ENABLED=false until both services have matching credentials, the ZannyChat payout adapter is deployed, Paystack webhook signing is verified, and the provider test-mode lifecycle passes. Live payouts additionally require a dedicated ZannyChat creator-payout Paystack account and `ZANNYCHAT_PARTNER_PAYSTACK_TRANSFERS_ENABLED=true`. Live credentials require `ZANNYCHAT_PARTNER_PAYSTACK_LIVE_TRANSFERS_ENABLED=true` and `ZANNYCHAT_PARTNER_PAYSTACK_LIVE_VERIFIED=true`. The integration never falls back to ZannyPay's general/customer Paystack credential. No production release flag is enabled by this change.

## Authentication

Every request uses:
- x-zp-key-id: the configured partner key ID.
- x-zp-timestamp: Unix seconds, within five minutes of server time.
- x-zp-nonce: unique random value (16–96 URL-safe characters).
- x-zp-signature: sha256=<hex HMAC-SHA256>.

The signature is HMAC-SHA256 over the exact UTF-8 byte sequence:

    <timestamp>.<nonce>.<raw HTTP request body>

GET requests sign an empty request body; POST requests sign their exact raw JSON bytes. The key ID, timestamp, nonce and signature must be regenerated for every request. The raw body is signed, so callers must not reserialize JSON after signing. Nonces are single-use and expire after ten minutes.

## Create an approved payout

POST /api/v1/partner/payouts

    {
      "payoutId": "ZannyChat's stable payout UUID",
      "idempotencyKey": "zannychat-payout-<stable-id>",
      "amountKobo": 500000,
      "currency": "NGN",
      "accountNumber": "0123456789",
      "bankCode": "058",
      "accountName": "Verified beneficiary name",
      "reason": "Approved creator withdrawal"
    }

Amounts are integer kobo. ZannyPay resolves the account through Paystack and requires the resolved account name and account number to match the request. The full account number is not stored in ZannyPay; only the last four digits and provider recipient token are retained. Payout creation is idempotent. A timeout or uncertain provider response remains pending; callers must query status and must never create a new payout to retry an ambiguous request.

## Query status

GET /api/v1/partner/payouts/:payoutId

The response reports only the matching partner's payout. Pending requests are verified against Paystack before a terminal state is recorded. Paystack webhook events are independently verified against the provider transfer object before updating the payout.

## Ownership and safety

- ZannyChat remains the source of truth for creator earnings, approval, payable amount and creator destination authorization.
- ZannyPay never reads, debits, or credits customer wallets for this integration.
- Paystack remains the external bank rail.
- The ZannyChat payout ID and idempotency key are persisted before provider submission.
- Provider status, transfer reference, fee and failure code are retained for reconciliation.
- Each payout reserves from a dedicated ZannyChat partner float account using a serialized, balanced double-entry journal. The payout is rejected before any bank transfer if the prefunded float is insufficient. Successful payout and processor-fee journals are recorded separately; failed payouts release the reservation; reversals restore principal without assuming the processor refunded its fee.
- The partner float starts at zero. It must be funded through a separately approved finance ledger operation before any payout can be accepted.
- The API is disabled by default and no payout is submitted until the operator explicitly configures the partner feature gate and provider gates.
- A partner payout is not proof of ZannyChat earnings settlement until ZannyChat independently confirms the matching payout ID, amount, currency and final status.

## Dedicated provider balance and prefunded float

The partner payout adapter uses only `ZANNYCHAT_PARTNER_PAYSTACK_SECRET_KEY`, a separate Paystack account/balance dedicated to ZannyChat creator payouts. It must not use `PAYSTACK_SECRET_KEY` from ZannyPay's general customer/payment flows. The partner-specific transfer and live-release flags are independent; absent configuration fails closed. Finance must confirm the dedicated provider balance is funded before recording a float credit.

## Prefunded float and finance control

The partner float starts at zero. A payout request is rejected before Paystack is called unless the float ledger has enough available principal. The reservation is serialized with a Postgres advisory transaction lock and posted as a balanced double-entry journal. On provider success, the payout clearing journal and processor-fee journal are recorded separately. A failed transfer reverses the reservation. A later provider reversal reverses the payout principal journals but does not assume Paystack refunded its fee.

Finance operations can inspect the balance at GET /api/v1/admin/partner-payout-float. After independently confirming that an incoming ZannyChat-to-ZannyPay bank transfer has settled, a SUPER_ADMIN or FINANCE_OFFICER can record the verified funding at POST /api/v1/admin/partner-payout-float/fund. That action requires the admin's normal 2FA-protected session plus step-up authentication, a unique external bank reference, a reason and an explicit received-funds attestation. The endpoint records a balanced journal and immutable funding row; it does not initiate a bank transfer or create funds on its own.
