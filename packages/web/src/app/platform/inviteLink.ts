import { isRoomCode, normalizeRoomCode } from '@neonfall/core/net';

export const INVITE_PARAM = 'join';

/** The valid room code named by a `?join=` query, or null. */
export function readInvite(search: string): string | null {
  const raw = new URLSearchParams(search).get(INVITE_PARAM);
  if (raw === null) return null;
  const code = normalizeRoomCode(raw);
  return isRoomCode(code) ? code : null;
}

/** The query without `join`, keeping every other flag in its original order. */
export function withoutInvite(search: string): string {
  const query = new URLSearchParams(search);
  if (!query.has(INVITE_PARAM)) return search;
  query.delete(INVITE_PARAM);
  const rest = query.toString();
  return rest ? `?${rest}` : '';
}

/** A shareable link that opens this page with the room code filled in. */
export function inviteUrl(code: string, location: Pick<Location, 'origin' | 'pathname'> = window.location): string {
  return `${location.origin}${location.pathname}?${INVITE_PARAM}=${encodeURIComponent(code)}`;
}

let launchInvite: string | null | undefined;

/** Reads the page's invite once (cached: React may run initializers twice) and strips it so a reload never reopens it. */
export function takeLaunchInvite(
  location: Pick<Location, 'search' | 'pathname' | 'hash'> = window.location,
  history: Pick<History, 'replaceState' | 'state'> = window.history,
): string | null {
  if (launchInvite !== undefined) return launchInvite;
  launchInvite = readInvite(location.search);
  const search = withoutInvite(location.search);
  if (search !== location.search) history.replaceState(history.state, '', `${location.pathname}${search}${location.hash}`);
  return launchInvite;
}

/** Test seam: forget the cached launch invite. */
export function resetLaunchInvite(): void {
  launchInvite = undefined;
}
