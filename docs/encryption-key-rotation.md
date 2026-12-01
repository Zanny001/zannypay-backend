# Encryption key rotation runbook

This is a controlled maintenance operation. Do not run it against production
until there is a verified restorable database backup, a maintenance window,
an approved rollback plan, and application writes to the affected encrypted
fields have been paused.

The script rotates `User.bvnEncrypted`, `User.ninEncrypted`, and
`AdminUser.twoFactorSecret`. It preserves the application's existing
AES-256-GCM payload format: `ivHex:authTagHex:ciphertextHex`. Customer PII
and admin 2FA use separate keys. All four old/new key values must be unique
32-byte hex strings. The script rejects duplicate keys.

1. Take and verify a restorable encrypted database backup.
2. Generate new customer-PII and admin-2FA keys in the approved secret manager.
3. Configure the old and new keys only in the restricted maintenance environment.
   Never paste keys into logs, chat, tickets or source control.
4. Pause writes that can update BVN, NIN or admin 2FA secrets. Keep the old
   application keys active while the rotation runs.
5. Run the default read-only preflight: `npm run rotate:keys`. It decrypts
   every selected value and verifies re-encryption without writing.
6. Stop if any undecryptable rows, pagination errors or unexpected counts appear.
7. During the approved maintenance window, run
   `npm run rotate:keys -- --apply`.
8. Confirm zero failures and zero compare-and-swap conflicts. If the process
   stops part-way, rerun with the same old/new key pair; already-rotated rows
   are detected safely.
9. Verify row counts and decrypt samples through the application crypto utility
   using the new keys. Resume writes only after the application is configured
   with the new keys and the verification succeeds.
10. Keep old keys in restricted recovery escrow until backup restore and
    application verification are complete. Destroy old keys only under the
    approved key-destruction policy.

The script does not change application environment variables, deploy code, or
delete old keys. A dry-run is mandatory before `--apply`. Do not run this
against a live database without explicit approval and an independently
verified recovery path.
