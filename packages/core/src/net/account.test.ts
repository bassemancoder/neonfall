import { describe, expect, it } from 'vitest';
import { anonGuestTag, gamerTagKey, gamerTagProblem, isAccountName, isAccountSession, isAnonGuestTag, isValidGamerTag } from './account';

describe('gamer tags', () => {
  it.each(['Neo_Fox', 'abcde', 'A1234567-9', 'player1', 'Dark-Nite'])('accepts %s', (tag) => {
    expect(gamerTagProblem(tag)).toBeNull();
    expect(isValidGamerTag(tag)).toBe(true);
    expect(isAccountName(tag)).toBe(true);
  });

  it('bounds the length to 5-10 characters', () => {
    expect(gamerTagProblem('abcd')).toBe('length');
    expect(gamerTagProblem('abcde')).toBeNull();
    expect(gamerTagProblem('abcdefghij')).toBeNull();
    expect(gamerTagProblem('abcdefghijk')).toBe('length');
  });

  it.each(['Neo Fox', 'Jos\u00e9e', 'abc.de', 'abc<de', '\uff41bcde', 'abcde\u200b'])('rejects characters in %s', (tag) => {
    expect(gamerTagProblem(tag)).not.toBeNull();
    expect(isAccountName(tag)).toBe(false);
  });

  it.each(['FuckYou', 'f_u_c_k', 'BigDick99', 'sh1tlord', 'xx_porn_xx', 'Player', 'GUEST', 'Neonfall_1', 'MyNeonfall', 'admin'])(
    'blocks %s',
    (tag) => {
      expect(gamerTagProblem(tag)).toBe('blocked');
      expect(isAccountName(tag)).toBe(true);
    },
  );

  it('compares tags regardless of case', () => {
    expect(gamerTagKey('NeoFox')).toBe(gamerTagKey('neofox'));
  });

  it('requires a gamer tag in an account session', () => {
    const marker = { sessionId: 'session-marker-123456', expiresAt: 1_900_000_000_000 };
    expect(isAccountSession({ ...marker, leaderboardName: 'NeoFox' })).toBe(true);
    expect(isAccountSession({ ...marker, leaderboardName: 'Alex M.' })).toBe(false);
    expect(isAccountSession(marker)).toBe(false);
  });
});

describe('dealt guest tags', () => {
  it.each(['Anon-00000', 'Anon-04217', 'Anon-99999'])('accepts %s', (tag) => {
    expect(isAnonGuestTag(tag)).toBe(true);
    expect(anonGuestTag(tag)).toBe(tag);
  });

  it.each(['', 'AdaGuest', 'anon-12345', 'ANON-12345', 'Anon-1234', 'Anon-123456', ' Anon-12345', 'Anon-12345 ',
    'Anon_12345', 'Anon-1234a', 'Anon-45500', 'Anon-71117', 12345, null])('refuses %j', (value) => {
    expect(isAnonGuestTag(value)).toBe(false);
    expect(anonGuestTag(value)).toBe('');
  });

});