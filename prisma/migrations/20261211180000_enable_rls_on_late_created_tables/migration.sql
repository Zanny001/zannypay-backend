-- Keep backend-only tables protected by RLS even though they were created
-- after the initial public-schema RLS hardening migration.
--
-- These tables are accessed by the trusted NestJS backend through the
-- postgres-owned Prisma connection. Match the existing execution model:
-- enable RLS, do not FORCE it, and do not add anon/authenticated policies.
-- The anon and authenticated roles have no USAGE on public and no table
-- privileges; application access remains server-side only.
--
-- _prisma_migrations remains intentionally excluded as Prisma's internal
-- migration metadata table (see 20261205100000_enable_rls_public_tables).

ALTER TABLE "PartnerPayout" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerRequestNonce" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerBeneficiary" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PartnerFloatFunding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TransactionReceiptVerification" ENABLE ROW LEVEL SECURITY;
