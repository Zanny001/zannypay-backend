import {
  cachePaystackRecipient,
  clearPaystackRecipientCacheForTests,
  getCachedPaystackRecipient,
} from './paystack-recipient-cache';

describe('Paystack recipient cache', () => {
  beforeEach(() => clearPaystackRecipientCacheForTests());

  it('reuses a recipient only for the exact verified bank, account and name', () => {
    cachePaystackRecipient('044', '0123456789', 'Ada Lovelace', 'RCP_test');
    expect(
      getCachedPaystackRecipient('044', '0123456789', 'Ada Lovelace'),
    ).toBe('RCP_test');
    expect(
      getCachedPaystackRecipient('058', '0123456789', 'Ada Lovelace'),
    ).toBeNull();
    expect(
      getCachedPaystackRecipient('044', '0123456790', 'Ada Lovelace'),
    ).toBeNull();
    expect(
      getCachedPaystackRecipient('044', '0123456789', 'Grace Hopper'),
    ).toBeNull();
  });

  it('normalizes recipient-name casing and surrounding whitespace', () => {
    cachePaystackRecipient('044', '0123456789', ' Ada Lovelace ', 'RCP_test');
    expect(
      getCachedPaystackRecipient('044', '0123456789', 'ada lovelace'),
    ).toBe('RCP_test');
  });

  it('does not cache an empty recipient code or name', () => {
    cachePaystackRecipient('044', '0123456789', 'Ada Lovelace', '');
    cachePaystackRecipient('044', '0123456789', ' ', 'RCP_test');
    expect(
      getCachedPaystackRecipient('044', '0123456789', 'Ada Lovelace'),
    ).toBeNull();
  });

  it('expires cached recipients', () => {
    jest.useFakeTimers();
    try {
      cachePaystackRecipient('044', '0123456789', 'Ada Lovelace', 'RCP_test');
      jest.advanceTimersByTime(10 * 60 * 1000 + 1);
      expect(
        getCachedPaystackRecipient('044', '0123456789', 'Ada Lovelace'),
      ).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
