/**
 * Build safe lookup variants for Nigerian phone numbers.
 *
 * Signup historically persisted the phone string exactly as submitted, so
 * legacy rows may contain 080..., 23480..., or +23480... representations.
 * Keep exact and punctuation-stripped forms, then add equivalent Nigerian
 * national/international forms. This is lookup-only: it never rewrites stored
 * customer data or changes authentication identifiers.
 */
export function phoneLookupCandidates(identifier: string): string[] {
  const raw = String(identifier || '').trim();
  if (!raw) return [];

  const compact = raw.replace(/[\s().-]/g, '');
  const digits = compact.replace(/\D/g, '');
  const candidates = new Set<string>([raw, compact]);

  if (digits) candidates.add(digits);
  if (compact.startsWith('+') && digits) candidates.add(`+${digits}`);

  if (digits.length === 11 && digits.startsWith('0')) {
    const international = `234${digits.slice(1)}`;
    candidates.add(international);
    candidates.add(`+${international}`);
  } else if (digits.length === 13 && digits.startsWith('234')) {
    const national = `0${digits.slice(3)}`;
    candidates.add(national);
    candidates.add(`+${digits}`);
  } else if (digits.length === 10) {
    const national = `0${digits}`;
    const international = `234${digits}`;
    candidates.add(national);
    candidates.add(international);
    candidates.add(`+${international}`);
  }

  return [...candidates].filter(Boolean);
}
