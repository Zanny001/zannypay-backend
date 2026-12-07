import { phoneLookupCandidates } from './phone-number.util';

describe('phoneLookupCandidates', () => {
  it('matches Nigerian local and international forms', () => {
    expect(phoneLookupCandidates('08012345678')).toEqual(
      expect.arrayContaining([
        '08012345678',
        '2348012345678',
        '+2348012345678',
      ]),
    );
    expect(phoneLookupCandidates('+234 801 234 5678')).toEqual(
      expect.arrayContaining([
        '+234 801 234 5678',
        '+2348012345678',
        '08012345678',
      ]),
    );
    expect(phoneLookupCandidates('8012345678')).toEqual(
      expect.arrayContaining([
        '8012345678',
        '08012345678',
        '2348012345678',
        '+2348012345678',
      ]),
    );
  });

  it('preserves exact non-Nigerian identifiers without inventing a country code', () => {
    expect(phoneLookupCandidates('+1 (202) 555-0100')).toEqual(
      expect.arrayContaining(['+1 (202) 555-0100', '+12025550100']),
    );
    expect(phoneLookupCandidates('')).toEqual([]);
  });
});
