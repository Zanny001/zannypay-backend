import { createHash } from 'crypto';

const RECIPIENT_CACHE_TTL_MS = 10 * 60 * 1000;
const RECIPIENT_CACHE_MAX_ENTRIES = 500;

type CachedRecipient = { recipientCode: string; expiresAt: number };

const recipients = new Map<string, CachedRecipient>();

function cacheKey(
  bankCode: string,
  accountNumber: string,
  verifiedName: string,
) {
  return createHash('sha256')
    .update(
      `${bankCode}\0${accountNumber}\0${verifiedName.trim().toLocaleLowerCase()}`,
    )
    .digest('hex');
}

/**
 * Reuses a Paystack recipient only after the caller has independently
 * verified the exact bank account and recipient name for this request.
 * Entries are process-local, bounded, short-lived, and contain no raw PII.
 */
export function getCachedPaystackRecipient(
  bankCode: string,
  accountNumber: string,
  verifiedName: string,
): string | null {
  const key = cacheKey(bankCode, accountNumber, verifiedName);
  const cached = recipients.get(key);
  if (!cached) return null;
  if (cached.expiresAt <= Date.now()) {
    recipients.delete(key);
    return null;
  }
  return cached.recipientCode;
}

export function cachePaystackRecipient(
  bankCode: string,
  accountNumber: string,
  verifiedName: string,
  recipientCode: string,
): void {
  if (!recipientCode || !verifiedName.trim()) return;
  const now = Date.now();
  for (const [key, entry] of recipients) {
    if (entry.expiresAt <= now) recipients.delete(key);
  }
  while (recipients.size >= RECIPIENT_CACHE_MAX_ENTRIES) {
    const oldestKey = recipients.keys().next().value;
    if (!oldestKey) break;
    recipients.delete(oldestKey);
  }
  recipients.set(cacheKey(bankCode, accountNumber, verifiedName), {
    recipientCode,
    expiresAt: now + RECIPIENT_CACHE_TTL_MS,
  });
}

/** Test helper; never used by production request handling. */
export function clearPaystackRecipientCacheForTests(): void {
  recipients.clear();
}
