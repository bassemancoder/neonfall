import { describe, expect, it } from 'vitest';
import type { DailyRankedEntry } from '@neonfall/core/net';
import { DailyRace, OWN_BEST_KEY, RACE_BOARD_ROWS, raceChip } from './race';

function entry(name: string, score: number, patch: Partial<DailyRankedEntry> = {}): DailyRankedEntry {
  return {
    name, score, rank: 0, isMine: false, controlType: 'keyboard', playerCount: 1, country: 'XX',
    lines: 0, level: 1, elapsedTicks: 60, piecesPlaced: 1, createdAt: 0, ...patch,
  };
}

describe('DailyRace', () => {
  it('passes rivals only when the score is strictly higher', () => {
    const race = new DailyRace([entry('Alpha', 300), entry('Bravo', 200), entry('Charlie', 100)]);
    expect(race.standing().rank).toBe(4);
    expect(race.update(100)).toEqual([]);
    expect(race.standing().rank).toBe(4);
    expect(race.update(101).map((rival) => rival.name)).toEqual(['Charlie']);
    expect(race.standing().rank).toBe(3);
    expect(race.update(101)).toEqual([]);
  });

  it('passes several rivals in one update, highest first', () => {
    const race = new DailyRace([entry('Alpha', 300), entry('Bravo', 200), entry('Charlie', 100)]);
    expect(race.update(250).map((rival) => rival.name)).toEqual(['Bravo', 'Charlie']);
    expect(race.standing()).toMatchObject({ rank: 2, ahead: [{ name: 'Alpha' }] });
    expect(race.update(301).map((rival) => rival.name)).toEqual(['Alpha']);
    expect(race.standing()).toEqual({ rank: 1, ahead: [] });
  });

  it('keeps one row per rival and shows the nearest few, highest first', () => {
    const race = new DailyRace([
      entry('Alpha', 500), entry('Alpha', 450, { controlType: 'touch' }), entry('Bravo', 400),
      entry('Charlie', 300), entry('Delta', 200),
    ]);
    expect(race.standing(3).ahead.map((rival) => rival.name)).toEqual(['Bravo', 'Charlie', 'Delta']);
    expect(race.standing().rank).toBe(5);
    expect(race.update(460).map((rival) => rival.name)).toEqual(['Bravo', 'Charlie', 'Delta']);
    expect(race.standing().ahead.map((rival) => rival.name)).toEqual(['Alpha']);
  });

  it('shows the player\'s own best without counting it toward the rank', () => {
    const race = new DailyRace([
      entry('Alpha', 300), entry('Me', 200, { isMine: true }), entry('Me', 150, { isMine: true, controlType: 'touch' }),
    ]);
    expect(race.standing(3)).toMatchObject({ rank: 2, ahead: [{ name: 'Alpha' }, { key: OWN_BEST_KEY, best: true, score: 200 }] });
    expect(raceChip(race)).toEqual({ rank: '#2', next: 'Your best', gap: '+201' });
    expect(race.update(201)).toEqual([{ key: OWN_BEST_KEY, name: '', score: 200, best: true }]);
    expect(race.standing().rank).toBe(2);
  });

  it('never announces a rival the score had already passed when standings refresh', () => {
    const race = new DailyRace([entry('Alpha', 300)]);
    race.update(250);
    race.setStandings([entry('Alpha', 300), entry('Late', 120), entry('Raised', 900)]);
    expect(race.standing().rank).toBe(3);
    expect(race.update(260)).toEqual([]);
    expect(race.update(301).map((rival) => rival.name)).toEqual(['Alpha']);
  });

  it('reports no rank below a full page of standings', () => {
    const race = new DailyRace(Array.from({ length: RACE_BOARD_ROWS }, (_, index) => entry(`P${index}`, 1_000 + index)));
    expect(race.standing().rank).toBeNull();
    race.update(999);
    expect(race.standing().rank).toBeNull();
    expect(race.update(1_001).map((rival) => rival.name)).toEqual(['P0']);
    expect(race.standing().rank).toBe(RACE_BOARD_ROWS);
    expect(raceChip(new DailyRace([entry('Solo', 5)]))).toEqual({ rank: '#2', next: 'Solo', gap: '+6' });
    const leader = new DailyRace([entry('Solo', 5)]);
    leader.update(6);
    expect(raceChip(leader)).toEqual({ rank: '#1', next: null, gap: null });
  });

  it('races the player\'s own best even when it ranks below the full top page', () => {
    const page = Array.from({ length: RACE_BOARD_ROWS }, (_, index) => entry(`P${index}`, 1_000 + index));
    const race = new DailyRace(page, [entry('Me', 500, { isMine: true }), entry('Me', 400, { isMine: true, controlType: 'touch' })]);
    expect(race.standing().ahead).toEqual([{ key: OWN_BEST_KEY, name: '', score: 500, best: true }]);
    expect(race.update(500)).toEqual([]);
    expect(race.update(501)).toEqual([{ key: OWN_BEST_KEY, name: '', score: 500, best: true }]);
    expect(race.standing().rank).toBeNull();
    expect(race.update(1_001).map((rival) => rival.name)).toEqual(['P0']);
    expect(race.standing().rank).toBe(RACE_BOARD_ROWS);
  });
});
