import { describe, expect, it } from 'vitest';
import {
  createRoomCode,
  isRoomCode,
  isValidNickname,
  normalizeRoomCode,
  ROOM_CODE_LENGTH,
  sanitizeNickname,
  shardOf,
  uniqueNickname,
} from './roomCode';

describe('room codes', () => {
  it('generates codes of the fixed length from the safe alphabet', () => {
    let counter = 0;
    const code = createRoomCode((bound) => counter++ % bound, 0);
    expect(code).toHaveLength(ROOM_CODE_LENGTH);
    expect(isRoomCode(code)).toBe(true);
  });

  it('never emits characters that are easy to misread', () => {
    for (let seed = 0; seed < 32; seed++) {
      const code = createRoomCode(() => seed, 0);
      expect(code).not.toMatch(/[O0I1]/);
    }
  });

  it('accepts a code however the player typed it', () => {
    expect(normalizeRoomCode(' ab-c2d3 ')).toBe('ABC2D3');
  });

  it('rejects codes of the wrong shape', () => {
    expect(isRoomCode('ABC2D')).toBe(false);
    expect(isRoomCode('ABC2DDD')).toBe(false);
    expect(isRoomCode('ABC0DD')).toBe(false);
  });
});

describe('shard routing', () => {
  it('encodes the owning shard in the first character', () => {
    expect(shardOf(createRoomCode(() => 0, 0))).toBe(0);
    expect(shardOf(createRoomCode(() => 0, 1))).toBe(1);
    expect(shardOf(createRoomCode(() => 0, 31))).toBe(31);
  });

  it('routes without any lookup, from the code alone', () => {
    const code = createRoomCode(() => 5, 2);
    expect(shardOf(code)).toBe(2);
    expect(shardOf(normalizeRoomCode(code.toLowerCase()))).toBe(2);
  });

  it('reports no shard for a malformed code', () => {
    expect(shardOf('nope')).toBe(-1);
    expect(shardOf('ABC0DD')).toBe(-1);
  });

  it('gives different shards non-overlapping code spaces', () => {
    const onShard1 = createRoomCode(() => 7, 1);
    const onShard2 = createRoomCode(() => 7, 2);
    expect(onShard1).not.toBe(onShard2);
  });
});

describe('nicknames', () => {
  it('strips control characters and angle brackets', () => {
    expect(sanitizeNickname('Sam<script>\u0007')).toBe('Samscript');
  });

  it('collapses whitespace and trims', () => {
    expect(sanitizeNickname('  Big   Sam  ')).toBe('Big Sam');
  });

  it('caps the length', () => {
    expect(sanitizeNickname('a'.repeat(19))).toHaveLength(19);
    expect(sanitizeNickname('a'.repeat(20))).toHaveLength(20);
    expect(sanitizeNickname('a'.repeat(21))).toHaveLength(20);
    expect(sanitizeNickname('a'.repeat(19) + '\u{1f600}')).toBe('a'.repeat(19));
  });

  it('rejects a name that sanitises to nothing', () => {
    expect(isValidNickname('   ')).toBe(false);
    expect(isValidNickname('<<>>')).toBe(false);
    expect(isValidNickname('\u200b\u200d')).toBe(false);
    expect(isValidNickname('Sam')).toBe(true);
  });

  it.each([
    'fuck', 'FUCK', 'sex', 'porn', 'fuck_123', 'fuck-123', 'fuck123', '123sex', 'po\u200brn', '\uff30\uff2f\uff32\uff2e',
    'fuckyou', 'f4ck', 'fuuuck', 'f_u_c_k', 'f-u-c-k', 'f u c k', 'BigDick', 'sh1t', 'xXfuckXx', 'n1gger',
    'putain', 'Salope 42', 'Encul\u00e9', '\u0441\u0443\u043a\u0430', '\u0445\u0443\u0439\u043d\u044f',
    '\u3061\u3093\u3053', '\u30de\u30f3\u30b3', '\u6b7b\u306d',
  ])(
    'rejects an inappropriate nickname: %s',
    (nickname) => {
      expect(isValidNickname(nickname)).toBe(false);
    },
  );

  it.each([
    'Sam', 'Cassidy', 'Scunthorpe', 'Dickinson', 'Sexton', 'Jos\u00e9', 'Cassidy123', '123Sexton', 'Player42', '42',
    'Assassin', 'Classic', 'Bass', 'Hancock', 'Titan', 'Therapist', 'Cocktail', 'Shiitake', 'Grape', 'Cumberland',
    'Essex', 'Peacock', 'Analyst', 'Dickens', 'Passion', 'Cockpit', 'Grasshopper', 'Arsenal', 'Documents', 'Dominique',
    'Connor', 'Pro_Gamer', 'Dark-Knight', 'Frost Bite', 'Bonjour', 'Pierre', '\u041d\u0430\u0442\u0430\u0448\u0430',
    '\u041f\u0440\u0438\u0432\u0435\u0442', '\u3055\u304f\u3089', '\u30d1\u30b9\u30ef\u30fc\u30c9',
  ])(
    'accepts a legitimate nickname: %s',
    (nickname) => {
      expect(isValidNickname(nickname)).toBe(true);
    },
  );

  it('keeps names distinct within a room', () => {
    expect(uniqueNickname('Sam', ['Sam'])).toBe('Sam 2');
    expect(uniqueNickname('Sam', ['Sam', 'Sam 2'])).toBe('Sam 3');
    expect(uniqueNickname('Sam', [])).toBe('Sam');
  });

  it.each([
    { reserved: [], expected: 'Player' },
    { reserved: ['Player'], expected: 'Player 2' },
    { reserved: ['Player', 'Player 2'], expected: 'Player 3' },
  ])('uses the unique fallback "$expected" when shortening creates a blocked name', ({ reserved, expected }) => {
    const desired = 'A'.repeat(14) + ' Asset';
    const taken = [desired, ...reserved];
    expect(isValidNickname(desired)).toBe(true);

    const name = uniqueNickname(desired, taken);
    expect(name).toBe(expected);
    expect(isValidNickname(name)).toBe(true);
    expect(name.length).toBeLessThanOrEqual(20);
    expect(taken).not.toContain(name);
  });

  it('reserves enough room for multi-digit suffixes', () => {
    const desired = 'a'.repeat(20);
    const taken = [desired];
    for (let count = 2; count <= 12; count++) {
      const name = uniqueNickname(desired, taken);
      expect(name).toHaveLength(20);
      expect(name.endsWith(` ${count}`)).toBe(true);
      expect(taken).not.toContain(name);
      taken.push(name);
    }
  });

  it('falls back to a usable name when the input is empty', () => {
    expect(uniqueNickname('   ', [])).toBe('Player');
  });
});
