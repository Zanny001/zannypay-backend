-- Add a provider-specific clearing account type for Monnify.
-- No ledger rows or balances are created/changed by this migration.
ALTER TYPE "LedgerAccountType"
ADD VALUE IF NOT EXISTS 'SYSTEM_MONNIFY_CLEARING';
