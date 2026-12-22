import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { ACHIEVEMENT_IDS, DAILY_CLEAR_STREAK_TARGETS, DAILY_LINES_TARGETS, DAILY_RUNS_TARGETS, DAILY_SPEED_TARGETS, DAILY_TSPIN_CHAIN_TARGETS, type ProfileView as ProfileData } from '@neonfall/core/net/profile';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { achievementBadge, formatPlayTime, ProfileView } from './ProfileScreen';

afterEach(() => setLanguage('en'));
const now = Date.parse('2026-10-01T12:00:00Z');
const empty: ProfileData = { gamerTag: 'Player_123', serverNow: now, unlocks: [], dailyModes: [], dailyStreak: { lastCompletedDate: null, length: 0 } };

describe('profile presentation', () => {
  it('gives every achievement a glyph of its own', () => {
    const glyphs = ACHIEVEMENT_IDS.map((id) =>
      renderToStaticMarkup(createElement(achievementBadge(id).Icon)).replace(/\sclass="[^"]*"/, ''));
    expect(glyphs.every((glyph) => glyph.startsWith('<svg') && glyph.endsWith('</svg>'))).toBe(true);
    expect(new Set(glyphs).size).toBe(ACHIEVEMENT_IDS.length);
  });
  it.each(LANGUAGES)('keeps untouched achievements collapsed and localized in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile: empty, now }));
    for (const id of ACHIEVEMENT_IDS) expect(markup).toContain(`data-achievement="${id}"`);
    expect(markup.match(/data-unlocked="false"/g)).toHaveLength(ACHIEVEMENT_IDS.length);
    expect(markup.match(/data-achievement-state="unachieved"/g)).toHaveLength(ACHIEVEMENT_IDS.length);
    expect(markup.match(/data-achievement-pattern=/g)).toHaveLength(ACHIEVEMENT_IDS.length);
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('hidden=""');
    expect(markup).toContain(translate('Locked'));
    expect(markup).not.toContain('data-achievement-group-toggle="earned"');
    expect(markup).not.toContain('data-achievement-group-toggle="progress"');
    expect(markup).toContain(translate('{{earned}} / {{total}} achievements', { earned: 0, total: ACHIEVEMENT_IDS.length }));
    expect(markup).toContain(translate('T-Spin Clear'));
    expect(markup).toContain(translate('Clear lines with a full T-spin in a Daily run.'));
    for (const count of DAILY_TSPIN_CHAIN_TARGETS) {
      expect(markup).toContain(translate('T-Spin Chain {{count}}', { count }));
      expect(markup).toContain(translate('Clear lines with a full T-spin {{count}} times in a row in a Daily run, with no other line clear in between.', { count }));
    }
    for (const count of DAILY_CLEAR_STREAK_TARGETS) {
      expect(markup).toContain(translate('Clear Streak {{count}}', { count }));
      expect(markup).toContain(translate('Clear {{count}} lines in a row in a Daily run, without a piece that clears nothing.', { count }));
    }
    for (const target of DAILY_LINES_TARGETS) {
      const count = new Intl.NumberFormat(language).format(target);
      expect(markup).toContain(translate('Daily Lines {{count}}', { count }));
      expect(markup).toContain(translate('Clear {{count}} lines in one day.', { count }));
    }
    for (const target of DAILY_RUNS_TARGETS) {
      const count = new Intl.NumberFormat(language).format(target);
      expect(markup).toContain(translate('Daily Runs {{count}}', { count }));
      expect(markup).toContain(translate('Finish {{count}} Daily challenges in total.', { count }));
    }
    for (const target of DAILY_SPEED_TARGETS) {
      const rate = new Intl.NumberFormat(language).format(target.perSecond);
      expect(markup).toContain(translate(target.stat === 'piecesPlaced' ? 'Daily Pace: {{rate}} pieces/sec' : 'Daily Clears: {{rate}} lines/sec', { rate }));
      expect(markup).toContain(translate(target.stat === 'piecesPlaced'
        ? 'Average {{rate}} pieces/sec in a Daily run.' : 'Average {{rate}} lines/sec in a Daily run.', { rate }));
    }
    expect(markup).toContain(translate('Finish all three Daily modes.'));
    expect(markup).toContain(translate('Finish any Daily challenge.'));
    expect(markup).not.toContain('{{');
    expect(markup).toContain(translate('Daily dates and line counts reset at 05:00 UTC, and one Daily a day counts toward a streak. Every finished Daily run counts toward Daily Runs, on any day. Speed goals need a Daily run of at least {{seconds}} active seconds. Daily lines count only your own clears in ranked games, Daily runs, ranked online rounds and tournaments. Tournament byes and forfeits do not count, except a final won by forfeit. Earned achievements stay unlocked.', { seconds: 60 }));
  });

  it('retains earned badges after a gap, caps active streaks and ignores unknown future badges', () => {
    const profile: ProfileData = { ...empty, dailyModes: ['ultra'], dailyStreak: { lastCompletedDate: '2026-09-30', length: 90 },
      unlocks: [{ id: 'daily_streak_90', unlockedAt: now, definitionVersion: 1 }, { id: 'future', unlockedAt: now, definitionVersion: 1 }] };
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now }));
    expect(markup).toContain('Daily streak: 90+');
    expect(markup).toContain(`1 / ${ACHIEVEMENT_IDS.length} achievements`);
    const expired = renderToStaticMarkup(createElement(ProfileView, { profile, now: now + 86_400_000 }));
    expect(expired).toContain('Daily streak: 0');
    expect(expired.match(/data-unlocked="true"/g)).toHaveLength(1);
  });

  it('shows earned badges and partial Daily goals expanded before the collapsed untouched goals', () => {
    const profile: ProfileData = { ...empty, dailyModes: ['ultra'], dailyStreak: { lastCompletedDate: '2026-10-01', length: 7 },
      unlocks: ['daily_first', 'daily_streak_5', 'daily_pps_1', 'tournament_first_match'].map((id) => ({ id, definitionVersion: 1, unlockedAt: now })) };
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now }));
    for (const [state, label, count, expanded] of [['earned', 'Unlocked', 4, true], ['progress', 'In Progress', 4, true],
      ['unachieved', 'Locked', ACHIEVEMENT_IDS.length - 8, false]] as const) {
      const start = markup.slice(markup.indexOf(`data-achievement-group-toggle="${state}"`));
      const toggle = start.slice(0, start.indexOf('</button>'));
      expect(toggle).toContain(`aria-expanded="${expanded}"`);
      expect(toggle).toMatch(new RegExp(`<span>${label}</span><span[^>]*>${count}</span>`));
      const region = markup.match(new RegExp(`<div[^>]*data-achievement-group="${state}"[^>]*>`))![0];
      expect(region.includes('hidden=""')).toBe(!expanded);
    }
    expect(markup.match(/data-achievement-state="earned"/g)).toHaveLength(4);
    expect(markup.match(/data-achievement-state="progress"/g)).toHaveLength(4);
    expect(markup.match(/data-achievement-state="unachieved"/g)).toHaveLength(ACHIEVEMENT_IDS.length - 8);
    const collapsed = markup.indexOf('hidden=""');
    for (const id of ['daily_first', 'daily_streak_5', 'daily_pps_1', 'tournament_first_match', 'daily_both_modes', 'daily_streak_10', 'daily_streak_30', 'daily_streak_90']) {
      expect(markup.indexOf(`data-achievement="${id}"`)).toBeLessThan(collapsed);
    }
    for (const id of ['daily_pps_1_5', 'daily_pps_2', 'tournament_first_win']) {
      expect(markup.indexOf(`data-achievement="${id}"`)).toBeGreaterThan(collapsed);
    }
    const expired = renderToStaticMarkup(createElement(ProfileView, { profile, now: now + 2 * 86_400_000 }));
    expect(expired.match(/data-achievement-state="earned"/g)).toHaveLength(4);
    expect(expired.match(/data-achievement-state="progress"/g)).toHaveLength(1);
    expect(expired.indexOf('data-achievement="daily_streak_10"')).toBeGreaterThan(expired.indexOf('hidden=""'));
  });

  it('counts Daily All-Rounder toward all three modes and keeps an earlier two-mode grant', () => {
    const partial = renderToStaticMarkup(createElement(ProfileView, { profile: { ...empty, dailyModes: ['marathon', 'ultra'] }, now }));
    const card = partial.slice(partial.indexOf('data-achievement="daily_both_modes"'));
    expect(card.slice(0, card.indexOf('</li>'))).toMatch(/value="2" max="3".*2 \/ 3/s);
    const legacy = renderToStaticMarkup(createElement(ProfileView, { profile: { ...empty, dailyModes: ['marathon', 'ultra'],
      unlocks: [{ id: 'daily_both_modes', definitionVersion: 1, unlockedAt: now }] }, now }));
    expect(legacy).toMatch(/data-achievement="daily_both_modes" data-unlocked="true"/);
  });

  it('shows today\'s lines toward each locked Daily Lines tier and drops them at the reset', () => {
    const profile: ProfileData = { ...empty, dailyLines: { date: '2026-10-01', lines: 1_234 },
      unlocks: ['daily_lines_100', 'daily_lines_1000'].map((id) => ({ id, definitionVersion: 1, unlockedAt: now })) };
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now }));
    const card = (id: string, html = markup) => {
      const start = html.slice(html.indexOf(`data-achievement="${id}"`));
      return start.slice(0, start.indexOf('</li>'));
    };
    expect(card('daily_lines_1000')).toContain('data-achievement-state="earned"');
    expect(card('daily_lines_10000')).toMatch(/data-achievement-state="progress".*value="1234" max="10000".*1,234 \/ 10,000/s);
    expect(card('daily_lines_20000')).toMatch(/1,234 \/ 20,000/);
    const tomorrow = renderToStaticMarkup(createElement(ProfileView, { profile, now: now + 86_400_000 }));
    expect(card('daily_lines_10000', tomorrow)).toContain('data-achievement-state="unachieved"');
    expect(card('daily_lines_1000', tomorrow)).toContain('data-achievement-state="earned"');
  });

  it('shows the lifetime Daily run total toward each locked Daily Runs tier, across days', () => {
    const profile: ProfileData = { ...empty, dailyRuns: 123,
      unlocks: ['daily_runs_10', 'daily_runs_100'].map((id) => ({ id, definitionVersion: 1, unlockedAt: now })) };
    const card = (id: string, html: string) => {
      const start = html.slice(html.indexOf(`data-achievement="${id}"`));
      return start.slice(0, start.indexOf('</li>'));
    };
    for (const at of [now, now + 30 * 86_400_000]) {
      const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now: at }));
      expect(card('daily_runs_100', markup)).toContain('data-achievement-state="earned"');
      expect(card('daily_runs_1000', markup)).toMatch(/data-achievement-state="progress".*value="123" max="1000".*123 \/ 1,000/s);
      expect(card('daily_runs_10000', markup)).toMatch(/123 \/ 10,000/);
    }
    const fresh = renderToStaticMarkup(createElement(ProfileView, { profile: empty, now }));
    expect(card('daily_runs_10', fresh)).toContain('data-achievement-state="unachieved"');
  });

  it('omits empty progress and collapsed sections when every achievement is earned', () => {
    const profile: ProfileData = { ...empty,
      unlocks: ACHIEVEMENT_IDS.map((id) => ({ id, definitionVersion: 1, unlockedAt: now })) };
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now }));
    expect(markup.match(/data-achievement-state="earned"/g)).toHaveLength(ACHIEVEMENT_IDS.length);
    expect(markup).not.toContain('data-unachieved-toggle');
    expect(markup).not.toContain(translate('In Progress'));
  });

  it.each(LANGUAGES)('shows lifetime totals, or zeros before any counted game, in %s', (language) => {
    setLanguage(language);
    const stat = (html: string, id: string) => html.match(new RegExp(`data-profile-stat="${id}"><dt>([^<]*)</dt><dd>(.*?)</dd>`))!.slice(1)
      .map((part) => part.replace(/<[^>]*>/g, ''));
    const fresh = renderToStaticMarkup(createElement(ProfileView, { profile: empty, now }));
    const zero = new Intl.NumberFormat(language).format(0);
    expect(stat(fresh, 'games')).toEqual([translate('Games played'), zero]);
    expect(stat(fresh, 'time')).toEqual([translate('Play time'), translate('{{seconds}} s', { seconds: 0 })]);
    const profile: ProfileData = { ...empty, totals: { games: 1_234, lines: 56_789, pieces: 123_456, ticks: (125 * 60 + 7) * 3_600 } };
    const markup = renderToStaticMarkup(createElement(ProfileView, { profile, now }));
    const format = new Intl.NumberFormat(language);
    expect(stat(markup, 'games')).toEqual([translate('Games played'), format.format(1_234)]);
    expect(stat(markup, 'lines')).toEqual([translate('Lines cleared'), format.format(56_789)]);
    expect(stat(markup, 'pieces')).toEqual([translate('Pieces placed'), format.format(123_456)]);
    expect(stat(markup, 'time')).toEqual([translate('Play time'), translate('{{hours}} h {{minutes}} min', { hours: format.format(125), minutes: 7 })]);
    expect(markup).toContain(translate('Totals from your ranked games, Daily runs, ranked online rounds and tournament matches, counting only your own lines and pieces.'));
    expect(markup.indexOf('data-profile-stats')).toBeLessThan(markup.indexOf('data-achievement-group-toggle'));
  });

  it('formats play time below an hour in minutes and seconds', () => {
    expect(formatPlayTime(59 * 60 + 59)).toBe('59 s');
    expect(formatPlayTime(59 * 3_600 + 59 * 60)).toBe('59 min');
    expect(formatPlayTime(60 * 3_600)).toBe('1 h 0 min');
  });
});