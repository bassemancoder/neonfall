import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { BLUEPRINT_IDS, BLUEPRINTS, EXPIRY_PENALTY } from '@neonfall/core/engine/architect';
import { TICKS_PER_SECOND } from '@neonfall/core/engine/constants';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { blueprintName, blueprintRequirement, blueprintRule } from '../../architectLabels';
import { formatScore } from '../../format';
import { ArchitectGuide } from './ArchitectGuide';
import { HelpScreen } from './HelpScreen';
import { SoloModesTopic } from './helpTopics';

afterEach(() => setLanguage('en'));

describe('Architect user guide', () => {
  it.each(LANGUAGES)('lists the full catalog and authoritative bonus windows in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(ArchitectGuide));
    const order = [...markup.matchAll(/data-blueprint="([^"]+)"/g)].map((match) => match[1]);
    expect(order).toEqual(BLUEPRINT_IDS);
    for (const id of BLUEPRINT_IDS) {
      const entry = markup.match(new RegExp(`<li[^>]*data-blueprint="${id}"[^>]*>([\\s\\S]*?)</li>`))![1];
      expect(entry).toContain(blueprintName(id));
      expect(entry).toContain(blueprintRequirement(id));
      expect(entry).toContain(blueprintRule(id));
      expect(entry).toContain(translate('Speed bonus window: {{seconds}} active seconds', {
        seconds: BLUEPRINTS[id].windowTicks / TICKS_PER_SECOND,
      }));
    }
    expect(markup).toContain(translate('There are no skips. Each blueprint lasts exactly as long as its speed bonus: when that runs out the blueprint expires, costs {{penalty}} points and is replaced by the next one. Advanced objectives, especially full T-spins and perfect clears, are the most likely to expire.', { penalty: formatScore(EXPIRY_PENALTY) }));
    expect(markup).toContain(translate('All ten blueprints are shuffled into a set. Complete each once, then receive a freshly shuffled set. Any blueprint can be first. The last blueprint of one set may also be the first of the next.'));
    expect(markup).toContain(translate('Each game shuffles its sets separately from the falling pieces, so how quickly you complete objectives never changes their order. There is one active blueprint and one next preview; requirements never increase.'));
    expect(markup).not.toContain('<ol');
    expect(markup).not.toContain('{{');
    expect(markup).not.toContain('<button');
  });

  it.each(LANGUAGES)('embeds standard-mode, sharing and ranking rules with whole-point rewards in %s', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(ArchitectGuide));
    expect(markup).toContain('data-testid="architect-guide"');
    expect(markup).toContain(translate('Independent wells receive the same seeded blueprint sequence but advance separately. Co-op and each Team War well share one blueprint: every teammate’s placement can advance or reset its progress. The completing pilot receives the reward once, and it also counts in the shared well total.'));
    expect(markup).toContain(translate('Local pauses and countdowns freeze the bonus; online menus do not pause it. Line clears resolve immediately without stopping play; visual effects do not delay progress. Progress starts fresh on activation, and one placement can complete only the current blueprint. Moving, rotating and Hold never advance or reset progress.'));
    expect(markup).toContain(translate('Co-op Wide keeps the same targets, height limits and bonus windows across all twenty columns. Only normal placements and line clears count. Purge’s extra rows and incoming garbage or powers never complete a blueprint by themselves; blueprint rewards send no extra attacks.'));
    expect(markup).toContain(translate('Architect saves ordinary solo bests and recent runs. Local solo Replay works for guests and Offline games too. Eligible account runs rank by total score, including blueprint rewards, in all seven ordinary categories, with the usual P1 or original-host ownership. Only an available #1 recording is public; watching never saves records or uploads scores.'));
    expect(markup).toContain(translate('CPUs attempt the active blueprint within their difficulty’s skills and usual speed; advanced goals are not guaranteed. CPU seats and temporary substitutes remain unranked, even after a human returns. Daily Challenge offers only Blitz, Ultra and Marathon.'));
    expect(markup).not.toContain('Foundation needs six lines, Reinforcement');
    // The replay rule lives with the solo modes, one topic away from the blueprint catalog.
    expect(renderToStaticMarkup(createElement(SoloModesTopic))).toContain(translate('Replay availability depends on the current gameplay rules. Recordings from older line-clear timing are unavailable.'));
    // The guide is one entry of the help index, which keeps the shared return control.
    const index = renderToStaticMarkup(createElement(HelpScreen, { onBack: () => undefined }));
    expect(index).toContain(`>${translate('Architect blueprints')}</span>`);
    expect(index).toContain(`>${translate('Back')}</button>`);
    expect(index).not.toContain('data-testid="architect-guide"');
  });
});
