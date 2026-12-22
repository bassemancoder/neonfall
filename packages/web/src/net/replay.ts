import {
  isLeaderboardReplay, isLeaderboardScope, isRankedGameModeId, isReplayId, PUBLIC_REPLAY_MAX_BYTES,
  type LeaderboardReplay, type LeaderboardScope, type RankedGameModeId,
} from '@neonfall/core/net';
import { onlinePermission } from './connectivity';
import { fetchScoreResource, type BoardOptions } from './leaderboard';
import { validateLeaderboardReplay } from '@neonfall/contract/validators';

export type ReplayResult<Recording> = { state: 'ready'; replay: Recording } |
  { state: 'unavailable' | 'changed' | 'error' | 'cancelled' };
export type ReplayOptions = Omit<BoardOptions, 'account' | 'playerId' | 'request'> & { request?: typeof fetch };

export function fetchLeaderboardReplay(
  mode: RankedGameModeId, scope: LeaderboardScope, replayId: string, options: ReplayOptions = {},
): Promise<ReplayResult<LeaderboardReplay>> {
  if (!isRankedGameModeId(mode) || !isLeaderboardScope(scope) || !isReplayId(replayId)) {
    return Promise.resolve({ state: 'unavailable' });
  }
  return fetchReplay(`/leaderboard/replay?mode=${mode}&scope=${scope}&replayId=${replayId}`,
    (value): value is LeaderboardReplay => validateLeaderboardReplay(value) && isLeaderboardReplay(value) && value.replayId === replayId &&
      value.gameMode === mode && value.scope === scope, options);
}

export async function fetchReplay<Recording>(
  path: string, validate: (value: unknown) => value is Recording, options: ReplayOptions = {},
): Promise<ReplayResult<Recording>> {
  const permission = onlinePermission();
  if (!permission || options.signal?.aborted) return { state: 'cancelled' };
  const { request = fetch, ...transport } = options;
  const result = await fetchScoreResource<ReplayResult<Recording>>(
    path,
    (value): value is ReplayResult<Recording> => {
      if (typeof value !== 'object' || value === null || !('state' in value)) return false;
      return value.state === 'unavailable' || value.state === 'changed' ||
        (value.state === 'ready' && 'replay' in value && validate(value.replay));
    },
    { ...transport, request: async (url, init) => {
      const response = await request(url, init);
      if (response.status === 404 || response.status === 409) {
        await response.body?.cancel();
        return { ok: true, status: 200, json: async () => ({ state: response.status === 409 ? 'changed' : 'unavailable' }) };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, status: response.status, json: async () => null };
      }
      return { ok: true, status: 200, json: async () => ({ state: 'ready', replay: await readReplay(response, init?.signal) }) };
    } },
  );
  if (permission.signal.aborted || options.signal?.aborted) return { state: 'cancelled' };
  return result ?? { state: 'error' };
}

export async function readReplay(response: Response, signal?: AbortSignal | null): Promise<unknown> {
  if (!response.body) throw new Error('Missing replay');
  const reader = response.body.getReader();
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    if (Number(response.headers.get('content-length')) > PUBLIC_REPLAY_MAX_BYTES) throw new Error('Replay too large');
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > PUBLIC_REPLAY_MAX_BYTES) throw new Error('Replay too large');
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}