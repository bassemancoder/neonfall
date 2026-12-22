import { useMemo, useState } from 'react';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { BlockGeometry } from '@neonfall/core/engine/types';
import type { LocalMatchRequest } from '@neonfall/core/game';
import type { DailyModeId, RoomVisibility } from '@neonfall/core/net';
import type { DailyAttempt } from '@/net/dailyChallenge';
import type { LeaderboardBoard, LeaderboardReplaySelection } from './screens/leaderboard/LeaderboardScreen';
import type { TacticsLocalGame } from './tactics/tacticsStorage';
import type { LocalMode } from './format';

export type TitleView = 'root' | 'solo' | 'multiplayer';

export type Screen =
  | { name: 'title'; view: TitleView; focus?: 'about' | 'daily' | 'leaderboard' | 'tournament' | 'gamerTag'; soloFocus?: GameModeId; blockGeometry?: BlockGeometry }
  | { name: 'profile' }
  | { name: 'settings' }
  | { name: 'help' }
  | { name: 'about'; focus?: 'credits' | 'legal' | 'privacy' | 'serverStatus' }
  | { name: 'credits'; focus?: 'notices' }
  | { name: 'legal' }
  | { name: 'privacy' }
  | { name: 'serverStatus' }
  | { name: 'licenseNotices' }
  | { name: 'leaderboard'; initialBoard?: LeaderboardBoard; returnTo?: LeaderboardReplaySelection }
  | { name: 'leaderboardReplay'; selection: LeaderboardReplaySelection }
  | { name: 'daily'; mode?: DailyModeId; focusLeaderboard?: boolean }
  | { name: 'dailyGame'; attempt: DailyAttempt }
  | { name: 'localSetup'; mode?: LocalMode; request?: LocalMatchRequest; tacticsAdvanced?: boolean }
  | { name: 'remoteSetup'; visibility?: RoomVisibility; invite?: string }
  | { name: 'remoteHost' }
  | { name: 'publicRooms' }
  | { name: 'lobby' }
  | { name: 'tournament' }
  | { name: 'party' }
  | { name: 'tournamentReplay'; tournamentId: string; hostShard: number; matchId: string; game: number }
  | { name: 'game'; request: LocalMatchRequest }
  | { name: 'tactics'; game: TacticsLocalGame; key: number };

export const HOME: Screen = { name: 'title', view: 'root' };

type TitleScreenState = Extract<Screen, { name: 'title' }>;

/** A return hint for a title entry; other screens pass through unchanged. */
export function titleHint(patch: Partial<Omit<TitleScreenState, 'name'>>): (screen: Screen) => Screen {
  return (screen) => (screen.name === 'title' ? { ...screen, ...patch } : screen);
}

const HINTS = ['focus', 'soloFocus', 'focusLeaderboard', 'returnTo', 'invite'] as const;

export const SCREEN_STACK: StackOptions<Screen> = {
  key: (screen) => (screen.name === 'title' ? `title:${screen.view}` : screen.name),
  isHome: (screen) => screen.name === 'title' && screen.view === 'root',
  clearHints: (screen) => {
    if (!HINTS.some((hint) => hint in screen)) return screen;
    const cleared: Record<string, unknown> = { ...screen };
    for (const hint of HINTS) delete cleared[hint];
    return cleared as Screen;
  },
};

/** How a screen stack identifies, resets and cleans its entries. */
export interface StackOptions<S> {
  /** Entries sharing a key are the same place: reopening one returns to it instead of stacking a copy. */
  key: (screen: S) => string;
  /** Reaching the home screen clears everything behind it. */
  isHome: (screen: S) => boolean;
  /** Drops one-shot return hints, such as which entry to focus, before an entry is left again. */
  clearHints: (screen: S) => S;
  limit?: number;
}

const DEFAULT_LIMIT = 16;

function bounded<S>(stack: S[], options: StackOptions<S>): S[] {
  const limit = options.limit ?? DEFAULT_LIMIT;
  return stack.length <= limit ? stack : [stack[0]!, ...stack.slice(stack.length - limit + 1)];
}

/** Opens `next` above the current screen; `hint` records on the current screen what to restore on return. */
export function pushScreen<S>(stack: readonly S[], next: S, options: StackOptions<S>, hint?: (current: S) => S): readonly S[] {
  if (options.isHome(next)) return [next];
  const existing = stack.findIndex((entry) => options.key(entry) === options.key(next));
  if (existing >= 0) return [...stack.slice(0, existing), next];
  const current = options.clearHints(stack[stack.length - 1]!);
  return bounded([...stack.slice(0, -1), hint ? hint(current) : current, next], options);
}

/** Swaps the current screen for `next`, so Back skips what it replaced. */
export function replaceScreen<S>(stack: readonly S[], next: S, options: StackOptions<S>): readonly S[] {
  if (options.isHome(next)) return [next];
  const existing = stack.findIndex((entry) => options.key(entry) === options.key(next));
  if (existing >= 0 && existing < stack.length - 1) return [...stack.slice(0, existing), next];
  return [...stack.slice(0, -1), next];
}

/** Returns to the previous screen, optionally updating it; the first screen has nothing behind it. */
export function backScreen<S>(stack: readonly S[], options: StackOptions<S>, update?: (parent: S) => S): readonly S[] {
  if (stack.length <= 1) return stack;
  const parent = stack[stack.length - 2]!;
  const restored = update ? update(parent) : parent;
  return options.isHome(restored) ? [restored] : [...stack.slice(0, -2), restored];
}

/** Returns to the nearest screen with `key`, or replaces the current one with `fallback` if there is none. */
export function backToScreen<S>(stack: readonly S[], key: string, fallback: S, options: StackOptions<S>): readonly S[] {
  const index = stack.map(options.key).lastIndexOf(key);
  if (index < 0) return replaceScreen(stack, fallback, options);
  const restored = stack[index]!;
  return options.isHome(restored) ? [restored] : stack.slice(0, index + 1);
}

export interface NavigationActions<S> {
  push: (next: S, hint?: (current: S) => S) => void;
  replace: (next: S) => void;
  back: (update?: (parent: S) => S) => void;
  backTo: (key: string, fallback: S) => void;
  home: () => void;
}

/** In-memory screen history: the browser URL and history never change. */
export function useNavigation<S>(home: S, options: StackOptions<S>): NavigationActions<S> & { screen: S; depth: number } {
  const [stack, setStack] = useState<readonly S[]>([home]);
  const actions = useMemo<NavigationActions<S>>(() => ({
    push: (next, hint) => setStack((current) => pushScreen(current, next, options, hint)),
    replace: (next) => setStack((current) => replaceScreen(current, next, options)),
    back: (update) => setStack((current) => backScreen(current, options, update)),
    backTo: (key, fallback) => setStack((current) => backToScreen(current, key, fallback, options)),
    home: () => setStack([home]),
  }), [home, options]);
  return { screen: stack[stack.length - 1]!, depth: stack.length, ...actions };
}
