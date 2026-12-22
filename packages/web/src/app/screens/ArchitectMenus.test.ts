import { createElement } from 'react';
import type * as ReactModule from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import type { RoomState } from '@neonfall/core/net';
import { getConnectivity } from '@/net/connectivity';
import { modeLabel } from '../format';
import * as persistence from '../persistence';
import { TitleScreen } from './title/TitleScreen';
import { LocalSetupScreen } from './local/LocalSetupScreen';
import { LobbyScreen } from './online/LobbyScreen';
import { LeaderboardScreen, type LeaderboardBoard } from './leaderboard/LeaderboardScreen';

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof ReactModule>();
  return {
    ...react,
    useSyncExternalStore: <Snapshot>(subscribe: (callback: () => void) => () => void, getSnapshot: () => Snapshot) =>
      react.useSyncExternalStore(subscribe, getSnapshot, getSnapshot),
  };
});

afterEach(() => vi.restoreAllMocks());

describe('Architect menu boundaries', () => {
  it('offers a normal solo entry with ordinary eligibility and saved records', () => {
    const best = vi.spyOn(persistence, 'loadBest').mockReturnValue({ score: 777, lines: 40, elapsedTicks: 600 });
    const history = vi.spyOn(persistence, 'loadHistory').mockReturnValue([
      { score: 777, lines: 40, elapsedTicks: 600, piecesPlaced: 50, at: 1 },
      { score: 555, lines: 40, elapsedTicks: 800, piecesPlaced: 50, at: 2 },
    ]);
    const noop = () => undefined;
    const markup = renderToStaticMarkup(createElement(TitleScreen, {
      view: 'solo', onOpen: noop, onBack: noop,
      soloFocus: 'architect', network: getConnectivity(), onboarding: null, onSignIn: noop, scoreStatus: null,
      blockGeometry: 'planar', onBlockGeometryChange: noop,
      onChangeMode: noop, onCancelName: noop, onStartSolo: noop,
      onLocalMultiplayer: noop, onRemoteMultiplayer: noop, onSettings: noop, onHelp: noop,
      onAbout: noop, onLeaderboard: noop, onDailyChallenge: noop,
    }));
    const architect = markup.match(/<button[^>]*data-solo-mode="architect"[^>]*>[\s\S]*?<\/button>/)?.[0];
    expect(architect).toBeDefined();
    expect(architect).toContain('Architect');
    expect(architect).not.toContain('Prototype');
    expect(architect).toContain('Complete blueprints for points.');
    expect(architect).toContain('data-leaderboard="unranked"');
    expect(architect).not.toContain('no leaderboard, saved records or replays');
    expect(architect).toContain('Best');
    expect(architect).toContain('Recent');
    expect(best).toHaveBeenCalledWith('architect', 'planar');
    expect(history).toHaveBeenCalledWith('architect', 'planar');
    expect(markup).toContain('Best 777');
    for (const mode of GAME_MODE_IDS) expect(markup).toContain(`data-solo-mode="${mode}"`);
    expect([...markup.matchAll(/data-solo-mode="([^"]+)"/g)].map((match) => match[1]))
      .toEqual([...GAME_MODE_IDS.filter((mode) => mode !== 'chill'), 'chill']);
  });

  it('offers Architect in Local Play without removing any established mode', () => {
    const markup = renderToStaticMarkup(createElement(LocalSetupScreen, {
      onBack: () => undefined, onStart: () => undefined, onStartTactics: () => undefined,
    }));
    for (const mode of GAME_MODE_IDS) {
      expect(markup).toContain(modeLabel(mode));
    }
  });

  it('renders Blocks as an independent selector with configured CPUs available in projected play', () => {
    const noop = () => undefined;
    const solo = renderToStaticMarkup(createElement(TitleScreen, {
      view: 'solo', onOpen: noop, onBack: noop, network: getConnectivity(), onboarding: null, onSignIn: noop, scoreStatus: null,
      blockGeometry: 'projected3d', onBlockGeometryChange: noop,
      onChangeMode: noop, onCancelName: noop, onStartSolo: noop,
      onLocalMultiplayer: noop, onRemoteMultiplayer: noop, onSettings: noop, onHelp: noop,
      onAbout: noop, onLeaderboard: noop, onDailyChallenge: noop,
    }));
    expect(solo).toContain('aria-label="Blocks"');
    expect(solo).toMatch(/aria-pressed="true"[^>]*>Projected 3D/);

    const local = renderToStaticMarkup(createElement(LocalSetupScreen, {
      initialRequest: {
        gameMode: 'marathon', matchMode: 'versus', seed: 0, playerCount: 2,
        blockGeometry: 'projected3d', bots: [null, null],
      },
      onBack: noop, onStart: noop, onStartTactics: noop,
    }));
    expect(local).toContain('aria-label="Blocks"');
    expect(local).toMatch(/aria-pressed="true"[^>]*>Projected 3D/);
    expect(local).not.toMatch(/disabled=""[^>]*aria-label="P1 CPU Easy"/);

    const room: RoomState = {
      code: 'ABCDEF', visibility: 'private', name: null,
      gameMode: 'marathon', matchMode: 'versus', blockGeometry: 'projected3d', extended: false, powers: false,
      phase: 'lobby', started: false, roundId: null, lobbyRevision: 1, maxPlayers: 4, maxSpectators: 5,
      players: [{ id: 'p1', name: 'Player', connected: true, host: true, ready: true, spectator: false, ping: null }],
    };
    const lobby = renderToStaticMarkup(createElement(LobbyScreen, {
      room, localPlayerId: 'p1', connected: true, error: null,
      onConfigure: noop, onSpectator: noop, onAddBot: noop, onRemoveBot: noop,
      onKick: noop, onStart: noop, onReady: noop, onLeave: noop,
      feedback: { messages: [], canSend: true }, onFeedback: () => true,
    }));
    expect(lobby).toMatch(/aria-pressed="true"[^>]*>Projected 3D/);
    expect(lobby).toContain('aria-label="Add Easy bot"');
    expect(lobby).not.toMatch(/disabled=""[^>]*aria-label="Add (Easy|Normal|Hard|Ace) bot"/);
  });

  it.each(['solo', 'versus', 'coop', 'versusWar', 'teamWar'] as const)('offers Architect in the %s online lobby', (matchMode) => {
    const room: RoomState = {
      code: 'ABCDEF', visibility: 'private', name: null,
      gameMode: 'marathon', matchMode, extended: false, powers: false,
      phase: 'lobby', started: false, roundId: null, lobbyRevision: 1, maxPlayers: 4, maxSpectators: 5,
      players: [{ id: 'p1', name: 'Player', connected: true, host: true, ready: true, spectator: false, ping: null }],
    };
    const noop = () => undefined;
    const markup = renderToStaticMarkup(createElement(LobbyScreen, {
      room, localPlayerId: 'p1', connected: true, error: null,
      onConfigure: noop, onSpectator: noop, onAddBot: noop, onRemoveBot: noop,
      onKick: noop, onStart: noop, onReady: noop, onLeave: noop,
      feedback: { messages: [], canSend: true }, onFeedback: () => true,
    }));
    expect(markup).toContain('Architect');
    for (const mode of GAME_MODE_IDS.filter((mode) => matchMode !== 'teamWar' || ['marathon', 'cosmic', 'architect', 'chill'].includes(mode))) {
      expect(markup).toContain(modeLabel(mode));
    }
  });

  it.each<LeaderboardBoard>([
    { kind: 'ordinary', mode: 'architect', scope: 'solo' },
    { kind: 'ordinary', mode: 'architect', scope: 'teamWar' },
    { kind: 'daily', mode: 'ultra', day: 'today' },
    { kind: 'daily', mode: 'marathon', day: 'yesterday' },
  ])('keeps six explicit leaderboard choices with supported selection: %j', (initialBoard) => {
    const markup = renderToStaticMarkup(createElement(LeaderboardScreen, {
      initialBoard, onBack: () => undefined, onReplay: () => undefined,
    }));
    const buttons = [...markup.matchAll(/<button[^>]*data-leaderboard-mode="([^"]+)"[^>]*>/g)];
    expect(buttons.map((button) => button[1])).toEqual(['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect']);
    const architect = buttons.find((button) => button[1] === 'architect')![0];
    expect(architect.includes('disabled')).toBe(initialBoard.kind === 'daily');
    expect(architect.includes('aria-pressed="true"')).toBe(initialBoard.kind === 'ordinary');
    if (initialBoard.kind === 'daily') {
      expect(buttons.filter((button) => button[0].includes('disabled')).map((button) => button[1])).toEqual(['sprint', 'cosmic', 'architect']);
    }
  });
});
