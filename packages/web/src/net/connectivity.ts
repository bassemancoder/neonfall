import { guestGamerTag } from '@neonfall/core/net';

export type NetworkMode = 'offline' | 'online';

export interface NetworkPermission {
  readonly mode: NetworkMode;
  readonly name: string;
  readonly signal: AbortSignal;
}

let controller = new AbortController();
let state: NetworkPermission = { mode: 'offline', name: '', signal: controller.signal };
const listeners = new Set<() => void>();

export function getConnectivity(): NetworkPermission {
  return state;
}

export function subscribeConnectivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Online needs a guest gamer tag, except while an account supplies the public name: `nameless`
 * lets a player with no guest tag go online to sign in. A rejected non-empty name still goes offline.
 */
export function setConnectivity(mode: NetworkMode, name: string, nameless = false): void {
  const clean = guestGamerTag(name);
  const effective = mode === 'online' && (clean || (nameless && !name.trim())) ? 'online' : 'offline';
  if (state.mode === effective && state.name === clean) return;
  if (state.mode === effective) {
    state = { ...state, name: clean };
    for (const listener of listeners) listener();
    return;
  }
  const previous = controller;
  controller = new AbortController();
  state = { mode: effective, name: clean, signal: controller.signal };
  previous.abort();
  for (const listener of listeners) listener();
}

export function onlinePermission(): NetworkPermission | null {
  return state.mode === 'online' ? state : null;
}

export function requireOnline(permission: NetworkPermission | null): asserts permission is NetworkPermission {
  if (!permission || permission.signal !== state.signal || state.mode !== 'online' || permission.mode !== 'online' || permission.signal.aborted) {
    throw new DOMException('Offline mode', 'AbortError');
  }
}

export async function backendRequest<Result>(
  permission: NetworkPermission | null,
  request: (signal: AbortSignal) => Promise<Result>,
): Promise<Result> {
  requireOnline(permission);
  const signal = AbortSignal.any([permission.signal, AbortSignal.timeout(8_000)]);
  const result = await request(signal);
  requireOnline(permission);
  return result;
}