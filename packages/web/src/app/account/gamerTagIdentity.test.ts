import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { RoomPlayer } from '@neonfall/core/net';
import { setLanguage } from '@/i18n';
import { GamerTag } from './GamerTag';
import {
  displayGamerTag, GUEST_TAG_PREFIX, PlayerTag, roomPlayerIdentity, roomTagIdentities, TaggedName, TagIdentityProvider,
} from './gamerTagIdentity';

afterEach(() => setLanguage('en'));

const player = (patch: Partial<RoomPlayer>): RoomPlayer => ({
  id: 'p1', name: 'AdaTag', ready: false, connected: true, host: false, spectator: false, ping: null, ...patch,
});

describe('gamer tag identity', () => {
  it('marks only guest tags with a prefix no account tag can contain', () => {
    expect(GUEST_TAG_PREFIX).not.toMatch(/[A-Za-z0-9_-]/);
    expect(displayGamerTag('AdaTag', 'guest')).toBe('~AdaTag');
    expect(displayGamerTag('AdaTag', 'verified')).toBe('AdaTag');
    expect(displayGamerTag('AdaTag')).toBe('AdaTag');
  });

  it('reads verification from the room and never marks CPUs', () => {
    expect(roomPlayerIdentity(player({ verified: true }))).toBe('verified');
    expect(roomPlayerIdentity(player({}))).toBe('guest');
    expect(roomPlayerIdentity(player({ bot: { difficulty: 'normal' } }))).toBeUndefined();
    expect(roomPlayerIdentity(player({ verified: true, substituteBot: { difficulty: 'normal' } }))).toBe('verified');
    const identities = roomTagIdentities([
      player({ id: 'p1', verified: true }), player({ id: 'p2' }), player({ id: 'p3', bot: { difficulty: 'easy' } }), player({ id: 's1', spectator: true }),
    ]);
    expect([...identities]).toEqual([['p1', 'verified'], ['p2', 'guest'], ['s1', 'guest']]);
  });

  it('draws the marker in one component and leaves verified, CPU and local names untouched', () => {
    const guest = renderToStaticMarkup(createElement(TaggedName, { name: 'AdaTag', identity: 'guest' }));
    expect(guest).toContain('data-guest-tag');
    expect(guest).toContain('title="Guest gamer tag (not verified)"');
    expect(guest.replace(/<[^>]+>/g, '')).toBe('~AdaTag');
    expect(renderToStaticMarkup(createElement(TaggedName, { name: 'AdaTag', identity: 'verified' }))).toBe('AdaTag');
    expect(renderToStaticMarkup(createElement(TaggedName, { name: 'AdaTag' }))).toBe('AdaTag');
  });

  it('looks pilots up in the surrounding room, and marks nothing without one', () => {
    const tag = createElement(PlayerTag, { name: 'AdaTag', playerId: 'p2' });
    expect(renderToStaticMarkup(tag)).toBe('AdaTag');
    const room = createElement(TagIdentityProvider, { value: new Map([['p2', 'guest' as const]]) }, tag);
    expect(renderToStaticMarkup(room).replace(/<[^>]+>/g, '')).toBe('~AdaTag');
  });

  it('lets the shared gamer tag component show a guest', () => {
    const markup = renderToStaticMarkup(createElement(GamerTag, { tag: 'AdaTag', identity: 'guest' }));
    expect(markup).toContain('title="~AdaTag"');
    expect(markup).toContain('data-guest-tag');
  });
});
