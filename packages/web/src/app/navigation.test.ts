import { describe, expect, it } from 'vitest';
import { backScreen, backToScreen, HOME, pushScreen, replaceScreen, SCREEN_STACK, type Screen } from './navigation';

const solo: Screen = { name: 'title', view: 'solo' };
const multiplayer: Screen = { name: 'title', view: 'multiplayer' };
const request = { gameMode: 'marathon', seed: 0, matchMode: 'solo', playerCount: 1 } as const;

function walk(...screens: Screen[]): readonly Screen[] {
  return screens.reduce<readonly Screen[]>((stack, screen) => pushScreen(stack, screen, SCREEN_STACK), [HOME]);
}

const names = (stack: readonly Screen[]) => stack.map(SCREEN_STACK.key);

describe('screen history', () => {
  it('returns one level at a time and never behind the main screen', () => {
    let stack = walk(multiplayer, { name: 'remoteSetup' }, { name: 'lobby' });
    expect(names(stack)).toEqual(['title:root', 'title:multiplayer', 'remoteSetup', 'lobby']);
    stack = backScreen(stack, SCREEN_STACK);
    expect(names(stack)).toEqual(['title:root', 'title:multiplayer', 'remoteSetup']);
    stack = backScreen(backScreen(stack, SCREEN_STACK), SCREEN_STACK);
    expect(stack).toEqual([HOME]);
    expect(backScreen(stack, SCREEN_STACK)).toBe(stack);
  });

  it('clears everything behind the main screen however it is reached', () => {
    const deep = walk(solo, { name: 'game', request });
    expect(pushScreen(deep, { ...HOME, focus: 'about' } as Screen, SCREEN_STACK)).toEqual([{ ...HOME, focus: 'about' }]);
    expect(replaceScreen(deep, HOME, SCREEN_STACK)).toEqual([HOME]);
  });

  it('returns to the screen a shared destination was opened from', () => {
    const fromDaily = walk({ name: 'daily', mode: 'marathon' }, { name: 'leaderboard' });
    const fromMenu = walk({ name: 'leaderboard' });
    expect(backScreen(fromDaily, SCREEN_STACK, (parent) => ({ ...parent, focusLeaderboard: true })))
      .toEqual([HOME, { name: 'daily', mode: 'marathon', focusLeaderboard: true }]);
    expect(backScreen(fromMenu, SCREEN_STACK)).toEqual([HOME]);
  });

  it('records a return hint on the screen being left and drops it once that screen is left again', () => {
    let stack = pushScreen(walk(solo), { name: 'game', request }, SCREEN_STACK, (current) => ({ ...current, soloFocus: 'marathon' } as Screen));
    stack = backScreen(stack, SCREEN_STACK);
    expect(stack.at(-1)).toEqual({ ...solo, soloFocus: 'marathon' });
    stack = pushScreen(stack, { name: 'game', request }, SCREEN_STACK);
    expect(stack.at(-2)).toEqual(solo);
  });

  it('returns from an About document to About, then to its main-screen entry', () => {
    let stack = pushScreen([HOME], { name: 'about' }, SCREEN_STACK, (current) => ({ ...current, focus: 'about' } as Screen));
    stack = pushScreen(stack, { name: 'legal' }, SCREEN_STACK, (current) => ({ ...current, focus: 'legal' } as Screen));
    expect(names(stack)).toEqual(['title:root', 'about', 'legal']);
    stack = backScreen(stack, SCREEN_STACK);
    expect(stack).toEqual([{ ...HOME, focus: 'about' }, { name: 'about', focus: 'legal' }]);
    expect(backScreen(stack, SCREEN_STACK)).toEqual([{ ...HOME, focus: 'about' }]);
    stack = pushScreen(stack, { name: 'privacy' }, SCREEN_STACK, (current) => ({ ...current, focus: 'privacy' } as Screen));
    expect(names(stack)).toEqual(['title:root', 'about', 'privacy']);
    expect(backScreen(stack, SCREEN_STACK)).toEqual([{ ...HOME, focus: 'about' }, { name: 'about', focus: 'privacy' }]);
  });

  it('lets a replaced screen drop out of the way back', () => {
    const again = { name: 'tactics', game: {} as never, key: 2 } as Screen;
    const stack = replaceScreen(walk(multiplayer, { name: 'localSetup' }, { name: 'tactics', game: {} as never, key: 1 }), again, SCREEN_STACK);
    expect(names(stack)).toEqual(['title:root', 'title:multiplayer', 'localSetup', 'tactics']);
    expect(names(backScreen(stack, SCREEN_STACK))).toEqual(['title:root', 'title:multiplayer', 'localSetup']);
  });

  it('reopening a screen already in the history returns to it rather than stacking a loop', () => {
    const stack = walk(multiplayer, { name: 'remoteSetup' }, { name: 'remoteHost' });
    expect(pushScreen(stack, { name: 'remoteSetup' }, SCREEN_STACK))
      .toEqual([HOME, multiplayer, { name: 'remoteSetup' }]);
  });

  it('returns a created room to its hosting page, then to Online Play', () => {
    const stack = walk(multiplayer, { name: 'remoteSetup' }, { name: 'remoteHost' }, { name: 'lobby' });
    const hosting = backScreen(stack, SCREEN_STACK);
    expect(names(hosting)).toEqual(['title:root', 'title:multiplayer', 'remoteSetup', 'remoteHost']);
    expect(names(backScreen(hosting, SCREEN_STACK))).toEqual(['title:root', 'title:multiplayer', 'remoteSetup']);
  });

  it('drops an invite once Online Play is left, so returning shows an empty code', () => {
    const stack = walk({ name: 'remoteSetup', invite: 'A2B3C4' }, { name: 'lobby' });
    expect(backScreen(stack, SCREEN_STACK)).toEqual([HOME, { name: 'remoteSetup' }]);
    expect(backToScreen(stack, 'remoteSetup', { name: 'remoteSetup' }, SCREEN_STACK)).toEqual([HOME, { name: 'remoteSetup' }]);
  });

  it('returns straight to a named screen, or replaces the current one when it is missing', () => {
    const stack = walk(multiplayer, { name: 'remoteSetup' }, { name: 'remoteHost' }, { name: 'lobby' });
    expect(names(backToScreen(stack, 'remoteSetup', { name: 'remoteSetup' }, SCREEN_STACK)))
      .toEqual(['title:root', 'title:multiplayer', 'remoteSetup']);
    expect(names(backToScreen(walk({ name: 'lobby' }), 'remoteSetup', { name: 'remoteSetup' }, SCREEN_STACK)))
      .toEqual(['title:root', 'remoteSetup']);
  });

  it('bounds the history while keeping the main screen at the bottom', () => {
    let stack: readonly Screen[] = [HOME];
    for (let index = 0; index < 40; index++) {
      stack = pushScreen(stack, { name: 'tactics', game: {} as never, key: index }, { ...SCREEN_STACK, key: (screen) => `${SCREEN_STACK.key(screen)}${screen.name === 'tactics' ? screen.key : ''}` });
    }
    expect(stack).toHaveLength(16);
    expect(stack[0]).toEqual(HOME);
  });
});
