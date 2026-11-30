# Encryption key rotation runbook

This is a controlled maintenance operation. Do not run it against production
until there is a verified restorable database backup, a maintenance window,
and an approved rollback plan.

The script rotates `User.bvnEncrypted`, `User.ninEncrypted`,
`AdminUser.twoFactorSecret`. Customer PII and admin 2FA use separate
AES-256-GCM keys. All four old/new key values must be unique 32-byte hex
strings. The script rejects duplicate keys.

1. Take and verify a restorable encrypted database backup.
2. Generate new customer-PII and admin-2FA keys in the approved secret manager.
3. Configure the old and new keys only in the maintenance environment. Never
   paste them into logs, chat, tickets or source control.
4. Run the default dry-run: `npm run rotate:keys`. It decrypts every selected
   value and verifies re-encryption without writing.
5. Stop if any undecryptable rows or pagination errors are reported.
6. During the approved maintenance window, run
   `npm run rotate:keys -- --apply`.
7. Confirm zero failures and zero compare-and-swap conflicts. If the process
   stops part-way, rerun; already-rotated rows are detected safely.
8. Verify records with the new keys, switch application secrets, and restart
   services. Keep old keys in restricted recovery escrow until backup restore
   and application verification are complete.
9. Destroy old keys only under the approved key-destruction policy.

The script does not change application environment variables, deploy code, or
delete old keys. A dry-run is mandatory before `--apply`.
