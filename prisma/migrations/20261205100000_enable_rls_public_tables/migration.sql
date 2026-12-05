-- Enable row-level security on all application tables in the exposed public schema.
--
-- This migration intentionally creates no client policies. ZannyPay currently
-- accesses application data through its trusted NestJS backend using the
-- postgres-owned connection. The anon and authenticated roles have no USAGE
-- on public and no table privileges; they must remain unable to access these
-- financial and personal-data tables directly.
--
-- Do not use FORCE ROW LEVEL SECURITY here: the backend connection is the
-- table owner (and has BYPASSRLS), and Prisma must continue to operate as the
-- trusted server-side data layer. A future least-privilege runtime role must
-- be designed together with request-scoped identity propagation and policies
-- before changing this execution model.
--
-- _prisma_migrations is intentionally excluded as Prisma's internal metadata.
-- WebSession already has RLS enabled; repeating ENABLE is safe and idempotent.

ALTER TABLE "AdminIpAllowlistEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdminSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdminUser" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AnalyticsEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Beneficiary" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Budget" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Card" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ChatMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Conversation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Dispute" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FraudAlert" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FraudRule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InternalNote" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Invoice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KycDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LedgerAccount" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LedgerEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LedgerReconciliationRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Loan" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Notification" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OtpCode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaystackBalanceLedgerEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PushToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RecurringTransfer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SanctionsScreeningResult" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SavingsGoal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Transaction" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Wallet" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WebSession" ENABLE ROW LEVEL SECURITY;
