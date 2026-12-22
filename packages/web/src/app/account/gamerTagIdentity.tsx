import { createContext, useContext } from 'react';
import type { RoomPlayer } from '@neonfall/core/net';
import { translate } from '@/i18n';
import styles from './GamerTag.module.css';

/** Verified tags belong to signed-in accounts; guest tags are self-chosen and unverified. */
export type TagIdentity = 'verified' | 'guest';

/** Account tags only use letters, digits, _ and -, so this prefix can never appear on a verified tag. */
export const GUEST_TAG_PREFIX = '~';

export function displayGamerTag(name: string, identity?: TagIdentity): string {
  return identity === 'guest' ? `${GUEST_TAG_PREFIX}${name}` : name;
}

/** CPUs carry no identity, so they show no marker. */
export function roomPlayerIdentity(player: Pick<RoomPlayer, 'bot' | 'verified'>): TagIdentity | undefined {
  if (player.bot) return undefined;
  return player.verified ? 'verified' : 'guest';
}

export function roomTagIdentities(players: readonly RoomPlayer[]): ReadonlyMap<string, TagIdentity> {
  const identities = new Map<string, TagIdentity>();
  for (const player of players) {
    const identity = roomPlayerIdentity(player);
    if (identity) identities.set(player.id, identity);
  }
  return identities;
}

const TagIdentities = createContext<ReadonlyMap<string, TagIdentity> | null>(null);

/** Online screens provide their room's identities; local play provides none, so names stay unmarked. */
export const TagIdentityProvider = TagIdentities.Provider;

export function useTagIdentities(): ReadonlyMap<string, TagIdentity> | null {
  return useContext(TagIdentities);
}

export function useTagIdentity(playerId: string | undefined): TagIdentity | undefined {
  const identities = useContext(TagIdentities);
  return playerId === undefined ? undefined : identities?.get(playerId);
}

/** The one place a gamer tag's verification marker is drawn. */
export function TaggedName({ name, identity }: { name: string; identity?: TagIdentity | undefined }) {
  if (identity !== 'guest') return <>{name}</>;
  return <><span className={styles.guestMark} title={translate('Guest gamer tag (not verified)')} data-guest-tag>
    {GUEST_TAG_PREFIX}</span>{name}</>;
}

/** A pilot or seat name looked up in the surrounding room's identities. */
export function PlayerTag({ name, playerId }: { name: string; playerId: string | undefined }) {
  return <TaggedName name={name} identity={useTagIdentity(playerId)} />;
}
