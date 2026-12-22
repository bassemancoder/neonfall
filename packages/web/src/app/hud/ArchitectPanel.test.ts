import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, BLUEPRINTS, type ArchitectSnapshot } from '@neonfall/core/engine/architect';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { blueprintHint, blueprintName, blueprintRequirement } from '../architectLabels';
import { ArchitectCompact, ArchitectPanel, ArchitectSummary } from './ArchitectPanel';

const architect: ArchitectSnapshot = {
  current: 'foundation', next: 'tower', progress: 4, target: 6,
  baseReward: 500, speedBonus: 123, maxSpeedBonus: 500, completed: 0, lastCompletion: null,
  remainingTicks: BLUEPRINTS.foundation.windowTicks, expired: 0, lastExpiry: null,
};

afterEach(() => setLanguage('en'));

describe('Architect panel', () => {
  it.each(LANGUAGES)('shows the complete objective and snapshot rewards in %s with no extra controls', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(ArchitectPanel, { architect }));
    expect(markup).toContain(`aria-label="${translate('Blueprint details')}"`);
    expect(markup).toContain(translate('Foundation'));
    expect(markup).toContain(blueprintRequirement('foundation'));
    expect(markup).toContain(translate('Progress {{progress}} / {{target}}', { progress: 4, target: 6 }));
    expect(markup).toContain(translate('Base {{points}}', { points: 500 }));
    expect(markup).toContain(translate('Speed bonus +{{points}}', { points: 123 }));
    expect(markup).toContain(translate('Next: {{blueprint}}', { blueprint: blueprintName('tower') }));
    expect(markup).toContain(blueprintRequirement('tower'));
    expect(markup).toContain(translate('Blueprints completed: {{total}}', { total: 0 }));
    expect(markup).toContain('<progress');
    expect(markup).toContain('value="4" max="6"');
    expect(markup).not.toContain('<button');
  });

  it('keeps the active requirement and base reward after the authoritative speed bonus reaches zero', () => {
    const markup = renderToStaticMarkup(createElement(ArchitectPanel, { architect: { ...architect, speedBonus: 0 } }));
    expect(markup).toContain('data-blueprint="foundation"');
    expect(markup).toContain('data-progress="4"');
    expect(markup).toContain('Base 500');
    expect(markup).toContain('Speed bonus +0');
    expect(markup).toContain('Finish before the speed bonus runs out, or the blueprint is replaced.');
  });

  it.each(LANGUAGES)('shows every current/next requirement and completion in %s', (language) => {
    setLanguage(language);
    for (const [index, current] of BLUEPRINT_IDS.entries()) {
      const next = BLUEPRINT_IDS[(index + 3) % BLUEPRINT_IDS.length]!;
      const target = BLUEPRINTS[current].target;
      const completed: ArchitectSnapshot = {
        ...architect, current, next, progress: 0, target, completed: 2,
        lastCompletion: { blueprint: 'foundation', reward: 750, tick: 1800 },
      };
      const markup = renderToStaticMarkup(createElement(ArchitectPanel, { architect: completed }));
      expect(markup).toContain(blueprintName(current));
      expect(markup).toContain(blueprintRequirement(current));
      expect(markup).toContain(blueprintName(next));
      expect(markup).toContain(blueprintRequirement(next));
      expect(markup).toContain(translate('{{blueprint}} complete! +{{points}}', { blueprint: blueprintName('foundation'), points: 750 }));
      expect(markup).toContain(translate('Blueprints completed: {{total}}', { total: 2 }));
      expect(markup).not.toContain('{{');
      const summary = renderToStaticMarkup(createElement(ArchitectSummary, { architect: completed }));
      expect(summary).toContain(translate('Blueprints completed: {{total}}', { total: 2 }));
      expect(summary).toContain(`0 / ${target}`);
      expect(summary).not.toContain('Best');
      expect(summary).not.toContain('Replay');
    }
  });

  it.each(LANGUAGES)('shows the current objective hint instead of the next blueprint in the compact %s HUD', (language) => {
    setLanguage(language);
    for (const [index, current] of BLUEPRINT_IDS.entries()) {
      const next = BLUEPRINT_IDS[(index + 1) % BLUEPRINT_IDS.length]!;
      const value = { ...architect, current, next, target: BLUEPRINTS[current].target, progress: BLUEPRINTS[current].target - 1 };
      const markup = renderToStaticMarkup(createElement(ArchitectCompact, { architect: value }));
      const text = markup.replace(/<[^>]+>/g, '');
      expect(markup).toContain(`aria-label="${translate('Blueprint')}"`);
      expect(markup).toContain(blueprintName(current));
      expect(text).toContain(blueprintHint(current));
      expect(text).not.toContain(blueprintName(next));
      expect(markup).toContain(translate('Speed bonus +{{points}}', { points: 123 }));
      expect(markup).not.toContain(translate('Next: {{blueprint}}', { blueprint: blueprintName(next) }));
      expect(markup).toContain(`value="${value.progress}" max="${value.target}"`);
      expect(markup).toContain(`aria-description="${blueprintRequirement(current)}"`);
      expect(text).not.toContain(blueprintRequirement(current));
      expect(markup).not.toContain(translate('Base {{points}}', { points: 500 }));
      expect(markup).not.toContain(translate('Blueprints completed: {{total}}', { total: 0 }));
      expect(markup).not.toContain('<button');
    }
  });

  it('explains Tower on the final compact line rather than previewing Precision', () => {
    const markup = renderToStaticMarkup(createElement(ArchitectCompact, { architect: {
      ...architect, current: 'tower', next: 'precision', progress: 0, target: 1,
    } }));
    expect(markup).toContain('data-testid="architect-hint">Clear 4 at once</span>');
    expect(markup).toContain('aria-description="Clear four lines at once."');
    expect(markup).not.toContain('Precision');
  });

  it('does not announce snapshot-only completions or put a visible reward panel in the compact HUD', () => {
    const markup = renderToStaticMarkup(createElement(ArchitectCompact, { architect: {
      ...architect, lastCompletion: { blueprint: 'foundation', reward: 750, tick: 1800 },
    } }));
    expect(markup).not.toContain('aria-live="polite"');
    expect(markup).not.toContain('Foundation complete! +750');
    expect(markup).not.toContain('data-testid="architect-details"');
  });

  it.each(['stacked', 'column', 'inline'] as const)('retains name, fraction, bonus and accessible current hint in %s priority layouts', (kind) => {
    const markup = renderToStaticMarkup(createElement(ArchitectCompact, { architect, boardId: 'b2', geometry: {
      kind, rect: { x: 241, y: 44, width: kind === 'column' ? 32 : kind === 'stacked' ? 50 : 75,
        height: kind === 'inline' ? 12 : kind === 'column' ? 36 : 24 },
      stats: { x: 244, y: 56, width: 70, height: 27 }, statsInset: 5, scoreHeight: 15, detailsHeight: 12,
    } }));
    expect(markup).toContain(`data-architect-layout="${kind}"`);
    expect(markup).toContain('data-architect-board-id="b2"');
    expect(markup).toContain('Foundation');
    expect(markup).toContain('4/6');
    expect(markup).toContain('+123');
    expect(markup).toContain('data-testid="architect-hint">Clear 6 lines');
    expect(markup).toContain('aria-description="Clear 6 lines in total."');
  });

  it.each(LANGUAGES)('keeps complete worst-case fraction and bonus text in every narrow %s layout', (language) => {
    setLanguage(language);
    for (const kind of ['stacked', 'column'] as const) {
      for (const current of BLUEPRINT_IDS) {
        const target = BLUEPRINTS[current].target;
        const markup = renderToStaticMarkup(createElement(ArchitectCompact, {
          architect: { ...architect, current, target, progress: target - 1, speedBonus: 500 },
          geometry: { kind, rect: { x: 0, y: 0, width: kind === 'column' ? 32 : 50, height: kind === 'column' ? 36 : 24 },
            stats: { x: 0, y: 36, width: 70, height: 32 }, statsInset: 0, scoreHeight: 20, detailsHeight: 12 },
        }));
        expect(markup).toContain(`data-architect-value="progress">${target - 1}/${target}</span>`);
        expect(markup).toContain('data-architect-value="bonus"');
        expect(markup).toContain('+500</span>');
        expect(markup).toContain(blueprintName(current));
        expect(markup).toContain(blueprintRequirement(current));
      }
    }
  });

  it('marks the summary as running out only in the last fifth of the window', () => {
    const window = BLUEPRINTS.foundation.windowTicks;
    const calm = renderToStaticMarkup(createElement(ArchitectCompact, {
      architect: { ...architect, remainingTicks: Math.floor(window / 5) + 1 },
    }));
    expect(calm).not.toContain('data-architect-running-out');
    for (const remainingTicks of [Math.floor(window / 5), 0]) {
      expect(renderToStaticMarkup(createElement(ArchitectCompact, { architect: { ...architect, remainingTicks } })))
        .toContain('data-architect-running-out="true"');
    }
  });

  it('reports expiries and the most recent outcome in the details card', () => {
    const expired = renderToStaticMarkup(createElement(ArchitectPanel, {
      architect: {
        ...architect, expired: 2, completed: 1,
        lastCompletion: { blueprint: 'tower' as const, reward: 900, tick: 10 },
        lastExpiry: { blueprint: 'twist' as const, penalty: 250, tick: 20 },
      },
    }));
    expect(expired).toContain('Blueprints expired: 2');
    expect(expired).toContain(`${blueprintName('twist')} expired. -250`);
    expect(expired).not.toContain('complete! +900');

    const completed = renderToStaticMarkup(createElement(ArchitectPanel, {
      architect: {
        ...architect, expired: 1, completed: 1,
        lastCompletion: { blueprint: 'tower' as const, reward: 900, tick: 30 },
        lastExpiry: { blueprint: 'twist' as const, penalty: 250, tick: 20 },
      },
    }));
    expect(completed).toContain(`${blueprintName('tower')} complete! +900`);
    expect(completed).not.toContain('expired. -250');
  });
});
