import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLanguage, translate } from '@/i18n';
import { LANGUAGES } from '@/i18n/languages';
import { GamerTag } from './GamerTag';

afterEach(() => setLanguage('en'));

describe('reusable gamer tag', () => {
  it.each(LANGUAGES)('names the selected player in %s without an account or navigation dependency', (language) => {
    setLanguage(language);
    const markup = renderToStaticMarkup(createElement(GamerTag, { tag: 'Other_123', onOpenProfile: vi.fn() }));
    expect(markup).toContain('type="button"');
    expect(markup).toContain(`aria-label="${translate('View profile of {{name}}', { name: 'Other_123' })}"`);
    expect(markup).toContain('data-gamer-tag');
    expect(markup).toContain('>Other_123</span>');
    expect(markup).not.toContain('href=');
  });

  it('passes each displayed tag to its own profile callback', () => {
    const open = vi.fn();
    for (const tag of ['PlayerOne', 'PlayerTwo']) {
      const element = GamerTag({ tag, onOpenProfile: open });
      element.props.onClick();
    }
    expect(open.mock.calls).toEqual([['PlayerOne'], ['PlayerTwo']]);
  });

  it('renders plain non-focusable text when profile viewing is unavailable', () => {
    const markup = renderToStaticMarkup(createElement(GamerTag, { tag: 'PlayerOne', className: 'rosterName' }));
    expect(markup).toMatch(/^<span /);
    expect(markup).toContain('rosterName');
    expect(markup).not.toMatch(/button|tabindex|aria-label/);
  });

  it('keeps a caller-provided accessible label without changing the profile target', () => {
    const open = vi.fn();
    const props = { tag: 'PlayerOne', onOpenProfile: open, 'aria-label': 'Gamer tag' };
    expect(renderToStaticMarkup(createElement(GamerTag, props))).toContain('aria-label="Gamer tag"');
    GamerTag(props).props.onClick();
    expect(open).toHaveBeenCalledWith('PlayerOne');
  });
});