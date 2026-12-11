import { createHash } from 'crypto';

type CachedBankAccountResolution = {
  accountName: string;
  expiresAt: number;
};

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 5000;
const resolutions = new Map<string, CachedBankAccountResolution>();

function cacheKey(accountNumber: string, bankCode: string) {
  return createHash('sha256')
    .update(`${bankCode.trim()}:${accountNumber.trim()}`)
    .digest('hex');
}

/**
 * Short-lived, process-local cache populated only after Paystack account
 * resolution succeeds. It removes the duplicate provider lookup between
 * the mobile pre-confirmation step and the server-side payout submission.
 * The exact account and bank code are part of the key; expired entries are
 * never accepted and the payout still creates a fresh provider recipient.
 */
export function rememberVerifiedBankAccount(
  accountNumber: string,
  bankCode: string,
  accountName: string,
) {
  if (
    !/^\d{10}$/.test(accountNumber) ||
    !/^\d{2,8}$/.test(bankCode) ||
    !accountName.trim()
  ) {
    return;
  }
  const now = Date.now();
  for (const [key, value] of resolutions) {
    if (value.expiresAt <= now) resolutions.delete(key);
  }
  if (resolutions.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = resolutions.keys().next().value;
    if (oldestKey) resolutions.delete(oldestKey);
  }
  resolutions.set(cacheKey(accountNumber, bankCode), {
    accountName: accountName.trim(),
    expiresAt: now + CACHE_TTL_MS,
  });
}

export function getRecentlyVerifiedBankAccount(
  accountNumber: string,
  bankCode: string,
) {
  const key = cacheKey(accountNumber, bankCode);
  const cached = resolutions.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    resolutions.delete(key);
    return null;
  }
  return cached.accountName;
}
