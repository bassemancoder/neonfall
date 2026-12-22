import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Match, coopMatchConfig, teamWarMatchConfig, versusMatchConfig, type MatchOutcome } from '@neonfall/core/game';
import { ResultsCards } from './ResultsCards';

function results(playerCount: number): MatchOutcome {
  const outcome = new Match(
    versusMatchConfig({
      gameMode: 'marathon',
      seed: 7,
      playerCount,
    }),
  ).outcome();
  outcome.winnerId = outcome.results[0]!.playerId;
  outcome.results.forEach((result, index) => {
    const count = index + 1;
    Object.assign(result, {
      rank: count,
      score: count * 1234,
      lines: count * 4,
      level: count,
      piecesPlaced: count * 10,
      elapsedTicks: 7200,
      garbageSent: count * 3,
      garbageReceived: count * 2,
      attackSent: count * 8,
    });
    Object.assign(result.clears, {
      singles: count,
      doubles: count + 1,
      triples: count + 2,
      fourLineClears: count + 3,
      maxCombo: count,
      maxBackToBack: count + 1,
      holds: count + 4,
    });
  });
  return outcome;
}

const render = (
  outcome: MatchOutcome,
  overrides: Partial<Parameters<typeof ResultsCards>[0]> = {},
) =>
  renderToStaticMarkup(
    createElement(ResultsCards, {
      outcome,
      matchMode: 'versusWar',
      mode: 'marathon',
      best: null,
      showBest: false,
      activeIndex: 0,
      onSelect: () => undefined,
      ...overrides,
    }),
  );

function value(markup: string, label: string): string {
  const result = markup.split(`<dt>${label}</dt><dd>`)[1]?.split('</dd>')[0];
  expect(result, `${label} is present`).toBeDefined();
  return result!;
}

describe('single-player result cards', () => {
  it('uses team ranks and shared counters without losing individual contributions', () => {
    const outcome = new Match(teamWarMatchConfig({ gameMode: 'marathon', seed: 7, playerCount: 4 })).outcome();
    outcome.winnerTeamId = 'b1';
    outcome.results[0].score = 123;
    outcome.results[1].score = 456;
    for (const activeIndex of [0, 1]) {
      const markup = render(outcome, { matchMode: 'teamWar', activeIndex });
      expect(value(markup, 'Team rank')).toBe('1');
      expect(value(markup, 'Score')).toBe(activeIndex === 0 ? '123' : '456');
      expect(markup).toContain('>Team A<');
      expect(markup).toContain('>Winner<');
      expect(markup).toContain('Shared board breakdown');
      expect(markup).toContain('Team lines sent');
    }
    expect(render(outcome, { matchMode: 'teamWar', activeIndex: 2 })).not.toContain('>Winner<');
  });

  it.each([1, 2, 3, 4, 5, 6])(
    'shows exactly one of %i players with their own detailed stats',
    (count) => {
      const outcome = results(count);
      for (let activeIndex = 0; activeIndex < count; activeIndex++) {
        const result = outcome.results[activeIndex]!;
        const markup = render(outcome, { activeIndex });
        expect(markup.match(/<article /g)).toHaveLength(1);
        expect(markup).toContain(`aria-label="${result.name} statistics"`);
        for (const other of outcome.results.filter((player) => player !== result)) {
          expect(markup).not.toContain(`aria-label="${other.name} statistics"`);
        }
        expect(value(markup, 'Rank')).toBe(String(result.rank));
        expect(value(markup, 'Score')).toBe(result.score.toLocaleString('en-US'));
        expect(value(markup, 'Time')).toBe('2:00.00');
        expect(value(markup, 'Lines')).toBe(String(result.lines));
        expect(value(markup, 'Level')).toBe(String(result.level));
        expect(value(markup, 'Pieces')).toBe(String(result.piecesPlaced));
        expect(value(markup, 'Pieces / sec')).toBe((result.piecesPlaced / 120).toFixed(2));
        expect(value(markup, 'Lines / piece')).toBe('0.40');
        expect(value(markup, 'Lines / sec')).toBe((result.lines / 120).toFixed(2));
        expect(value(markup, 'Total lines sent')).toBe(String(result.garbageSent));
        expect(value(markup, 'Total lines received')).toBe(String(result.garbageReceived));
        expect(value(markup, 'Attack / min')).toBe((result.attackSent / 2).toFixed(1));
        for (const [label, key] of [
          ['Singles', 'singles'],
          ['Doubles', 'doubles'],
          ['Triples', 'triples'],
          ['4-line clears', 'fourLineClears'],
          ['Best combo', 'maxCombo'],
          ['Best back to back', 'maxBackToBack'],
          ['Holds', 'holds'],
        ] as const)
          expect(value(markup, label)).toBe(String(result.clears[key]));
        expect(markup.includes('>Winner<')).toBe(result.playerId === outcome.winnerId);
      }
    },
  );

  it('opens the local player first after a loss, preserving actual rankings and outcome order', () => {
    const outcome = results(4);
    const originalOrder = outcome.results.map((result) => result.playerId);
    const markup = render(outcome, { localPlayerId: 'p4' });
    expect(markup).toContain('aria-label="Player 4 statistics"');
    expect(markup).toContain('>You<');
    expect(markup).not.toContain('>Winner<');
    expect(value(markup, 'Rank')).toBe('4');
    expect(value(markup, 'Score')).toBe('4,936');
    const next = render(outcome, { localPlayerId: 'p4', activeIndex: 1 });
    expect(next).toContain('aria-label="Player 1 statistics"');
    expect(next).toContain('>Winner<');
    expect(next).not.toContain('>You<');
    expect(outcome.results.map((result) => result.playerId)).toEqual(originalOrder);
  });

  it('offers bounded navigation and hides it entirely for one player', () => {
    expect(render(results(1))).not.toContain('Choose player');
    const first = render(results(4));
    expect(first.match(/<button[^>]*aria-label="Previous player"[^>]*>/)?.[0]).toContain(
      'disabled',
    );
    expect(first.match(/<button[^>]*aria-label="Next player"[^>]*>/)?.[0]).not.toContain(
      'disabled',
    );
    expect(first).toContain('>1 / 4</span>');
    const last = render(results(4), { activeIndex: 3 });
    expect(last.match(/<button[^>]*aria-label="Previous player"[^>]*>/)?.[0]).not.toContain(
      'disabled',
    );
    expect(last.match(/<button[^>]*aria-label="Next player"[^>]*>/)?.[0]).toContain('disabled');
  });

  it('shows special clears for the selected player, not another player', () => {
    const outcome = results(2);
    outcome.results[1]!.clears.tSpinDoubles = 2;
    outcome.results[1]!.clears.powersFired = 4;
    expect(render(outcome)).not.toContain('T-spin doubles');
    const markup = render(outcome, { activeIndex: 1 });
    expect(value(markup, 'T-spin doubles')).toBe('2');
    expect(value(markup, 'Powers fired')).toBe('4');
  });

  it('keeps zero totals and formats rates without NaN or Infinity', () => {
    const outcome = new Match(
      versusMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        playerCount: 2,
      }),
    ).outcome();
    const markup = render(outcome);
    expect(value(markup, 'Pieces / sec')).toBe('0.00');
    expect(value(markup, 'Lines / piece')).toBe('0.00');
    expect(value(markup, 'Lines / sec')).toBe('0.00');
    expect(value(markup, 'Total lines sent')).toBe('0');
    expect(value(markup, 'Total lines received')).toBe('0');
    expect(value(markup, 'Attack / min')).toBe('0.0');
    expect(markup).not.toMatch(/NaN|Infinity/);
  });

  it('reports unknown old-server counters as unavailable, not zero', () => {
    const outcome = results(1);
    Reflect.deleteProperty(outcome.results[0]!, 'garbageSent');
    Reflect.deleteProperty(outcome.results[0]!, 'garbageReceived');
    const markup = render(outcome);
    expect(value(markup, 'Total lines sent')).toBe('Unavailable');
    expect(value(markup, 'Total lines received')).toBe('Unavailable');
  });

  it('keeps personal bests exclusive to solo games and formats sprint time', () => {
    const best = { score: 9999, lines: 40, elapsedTicks: 3600 };
    expect(value(render(results(1), { matchMode: 'solo', showBest: true, best }), 'Best')).toBe(
      '9,999',
    );
    expect(
      value(
        render(results(1), { matchMode: 'solo', mode: 'sprint', showBest: true, best }),
        'Best',
      ),
    ).toBe('1:00.00');
    expect(render(results(1), { matchMode: 'solo', showBest: false, best })).not.toContain(
      '>Best<',
    );
    expect(render(results(2), { showBest: true, best })).not.toContain('>Best<');
  });

  it('labels co-op clears as shared while keeping individual contributions', () => {
    const outcome = new Match(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        playerCount: 4,
      }),
    ).outcome();
    outcome.results.forEach((result, index) => {
      result.score = (index + 1) * 100;
      result.clears.singles = 6;
    });
    for (let activeIndex = 0; activeIndex < 4; activeIndex++) {
      const markup = render(outcome, { matchMode: 'coop', activeIndex });
      expect(value(markup, 'Score')).toBe(String((activeIndex + 1) * 100));
      expect(value(markup, 'Singles')).toBe('6');
      expect(markup).toContain('Shared board breakdown');
      expect(markup).not.toContain('Total lines sent');
      expect(markup).not.toContain('>Rank<');
    }
  });
});
