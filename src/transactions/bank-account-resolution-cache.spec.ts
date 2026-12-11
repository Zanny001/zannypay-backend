import {
  getRecentlyVerifiedBankAccount,
  rememberVerifiedBankAccount,
} from './bank-account-resolution-cache';

describe('bank account resolution cache', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('reuses a verified name only for the exact account and bank code', () => {
    rememberVerifiedBankAccount('2123456789', '057', 'Ada Example');

    expect(getRecentlyVerifiedBankAccount('2123456789', '057')).toBe(
      'Ada Example',
    );
    expect(getRecentlyVerifiedBankAccount('2123456789', '058')).toBeNull();
    expect(getRecentlyVerifiedBankAccount('1123456789', '057')).toBeNull();
  });

  it('expires verified names after the short cache window', () => {
    jest.useFakeTimers();
    rememberVerifiedBankAccount('1123456789', '057', 'Ada Example');

    expect(getRecentlyVerifiedBankAccount('1123456789', '057')).toBe(
      'Ada Example',
    );
    jest.advanceTimersByTime(60_001);
    expect(getRecentlyVerifiedBankAccount('1123456789', '057')).toBeNull();
  });

  it('does not cache malformed account details or empty names', () => {
    rememberVerifiedBankAccount('123', '057', 'Ada Example');
    rememberVerifiedBankAccount('3123456789', '057', '   ');

    expect(getRecentlyVerifiedBankAccount('123', '057')).toBeNull();
    expect(getRecentlyVerifiedBankAccount('3123456789', '057')).toBeNull();
  });
});
