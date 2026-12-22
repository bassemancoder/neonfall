import { expect, type Page } from '@playwright/test';
import { createCosmicState } from '@neonfall/core/engine/cosmic';
import { nextInt } from '@neonfall/core/engine/rng';
import type { WorkerToMain } from '@neonfall/core/host';
import { test } from './fixtures';

test.use({ realCountdown: true });
import { expectCanvasPixels, leaveSettings, mediaElementPlays, observeMusic, openSettingsSection, playingMusic, playingTracks, readMatch, resumeMatch, restartLocalMatch, startSolo, waitForPiece } from './harness';
import { THEME_SAMPLES } from '../packages/web/src/audio/soundThemes';
import type * as AudioModule from '../packages/web/src/audio/AudioEngine';

for (const width of [320, 1440]) {
  test(`three Ace boards clear without waiting while recorded audio plays at ${width}px`, { tag: '@native-audio' }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      Math.random = () => 4242.25 / 0x7fffffff;
      localStorage.setItem('neonfall.v1', JSON.stringify({
        settingsVersion: 2, settings: { sound: true, soundVolume: 0.35, soundTheme: 'classic', music: false },
      }));
    });
    const requests: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith('.mp3')) requests.push(path);
    });
    await page.goto('/?e2e=1');
    const observation = await page.evaluateHandle(async () => {
      const path = '/src/audio/AudioEngine.ts';
      const { AudioEngine }: typeof AudioModule = await import(path);
      const clears: Array<{ boardId: string; tick: number; kind: string; delay: number; pending: number; active: boolean }> = [];
      const notes: Array<{ tick: number; kind: string; state: AudioContextState; duration: number }> = [];
      const NativeWorker = window.Worker;
      const workers: Worker[] = [];
      const observe = ({ data }: MessageEvent<WorkerToMain>) => {
        if (data.type !== 'snapshot') return;
        for (const entry of data.events) for (const event of entry.events) if (event.kind === 'lineClear') {
          const board = data.snapshot.boards.find(board => board.boardId === entry.boardId)!;
          clears.push({
            boardId: board.boardId, tick: data.snapshot.tick,
            kind: event.rows.length >= 4 || event.perfectClear ? 'fourLineClear' : 'clear',
            delay: board.clearDelay, pending: board.pendingClearRows.length,
            active: board.pilots[0].active !== null,
          });
          if (clears.length > 128) clears.shift();
        }
      };
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          workers.push(this);
          this.addEventListener('message', observe);
        }
      };
      const play = AudioEngine.prototype.play;
      const start = AudioBufferSourceNode.prototype.start;
      let sounding: string | null = null;
      AudioEngine.prototype.play = function (kind) {
        sounding = kind;
        try { play.call(this, kind); }
        finally { sounding = null; }
      };
      AudioBufferSourceNode.prototype.start = function (...args) {
        if (sounding === 'clear' || sounding === 'fourLineClear') {
          notes.push({ tick: window.__neonfall!.snapshot!.tick, kind: sounding,
            state: this.context.state, duration: this.buffer?.duration ?? 0 });
          if (notes.length > 128) notes.shift();
        }
        return start.apply(this, args);
      };
      return { clears, notes, restore: () => {
        for (const worker of workers) worker.removeEventListener('message', observe);
        window.Worker = NativeWorker;
        AudioEngine.prototype.play = play;
        AudioBufferSourceNode.prototype.start = start;
      } };
    });
    const observed = () => observation.evaluate(({ clears, notes }) => ({ clears, notes }));
    try {
      await page.getByRole('button', { name: /Multiplayer/ }).click();
      await page.getByRole('button', { name: /^Local/ }).click();
      await page.getByRole('button', { name: '3', exact: true }).click();
      for (let seat = 1; seat <= 3; seat++) await page.getByRole('button', { name: `P${seat} CPU Ace`, exact: true }).click();
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await waitForPiece(page);
      const startupRequests = [...requests];
      expect([...new Set(startupRequests)].sort()).toEqual(['/sfx/drop.mp3', '/sfx/four-line-clear.mp3', '/sfx/hold.mp3', '/sfx/line-clear.mp3']);
      await expect.poll(async () => {
        const { clears, notes } = await observed();
        return { kinds: [...new Set(notes.map(note => note.kind))].sort(), boards: new Set(clears.map(clear => clear.boardId)).size };
      }, { timeout: 15000 }).toEqual({ kinds: ['clear', 'fourLineClear'], boards: 3 });
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const playing = await observed();
      const cues = [...new Map(playing.clears.map(({ tick, kind }) => [`${tick}:${kind}`, { tick, kind }])).values()];
      expect(playing.notes.map(({ tick, kind }) => ({ tick, kind }))).toEqual(cues);
      expect(playing.notes.every(note => note.state === 'running' && note.duration > 0)).toBe(true);
      expect(playing.clears.every(clear => clear.delay === 0 && clear.pending === 0 && clear.active)).toBe(true);
      expect(new Set(playing.clears.map(clear => clear.boardId)).size).toBe(3);
      const pausedTick = (await readMatch(page))!.tick;
      await page.getByRole('switch', { name: 'Sound effects', exact: true }).uncheck();
      await resumeMatch(page);
      await expect.poll(async () => (await observed()).clears.filter(clear => clear.boardId === 'b1' && clear.tick > pausedTick).length,
        { timeout: 10000 }).toBeGreaterThanOrEqual(2);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const muted = await observed();
      expect(muted.notes).toEqual(playing.notes);
      expect(muted.clears.every(clear => clear.delay === 0 && clear.pending === 0 && clear.active)).toBe(true);
      expect(requests).toEqual(startupRequests);
      await expectCanvasPixels(page);
      await page.screenshot({ path: testInfo.outputPath(`ace-clear-audio-${width}.png`) });
    } finally {
      await testInfo.attach('ace-clear-audio', { body: JSON.stringify(await observed(), null, 2), contentType: 'application/json' });
      await observation.evaluate(probe => probe.restore());
      await observation.dispose();
    }
  });
}

interface CountdownAudioProbe {
  notes: { when: number; clock: number; state: AudioContextState; frequency: number; cancelled: boolean }[];
  digits: { value: number | null; at: number }[];
  audio: { event: string; at: number; context: number; state: AudioContextState; clock: number;
    hidden: boolean; focused: boolean; frequency?: number }[];
}

interface CosmicAudioProbe {
  events: { phase: 'cosmicWarning' | 'cosmicImpact'; kind: 'laser' | 'splash'; tick: number }[];
  notes: { from: number; to: number; tick: number | null; when: number; clock: number;
    state: AudioContextState; type: OscillatorType; ended: boolean }[];
}

for (const kind of ['laser', 'splash'] as const) for (const sound of [true, false]) {
  test(`Cosmic ${kind} warning and impact respect ${sound ? 'enabled' : 'muted'} effects`, { tag: '@native-audio' }, async ({ page }, testInfo) => {
    const seed = Array.from({ length: 32 }, (_, index) => index + 1).find(value =>
      nextInt(createCosmicState(value).rng, 2) === (kind === 'laser' ? 0 : 1))!;
    await page.setViewportSize({ width: kind === 'laser' ? 320 : 1440, height: 800 });
    await page.addInitScript((seed) => {
      Math.random = () => (seed + 0.25) / 0x7fffffff;
      localStorage.setItem('neonfall.v1', JSON.stringify({
        settingsVersion: 2, settings: { sound: true, soundVolume: 0.35, soundTheme: 'classic', music: false },
      }));
    }, seed);
    const requests = new Set<string>();
    const errors: string[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith('.mp3')) requests.add(path);
    });
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/?e2e=1');
    const observation = await page.evaluateHandle(() => {
      const probe: CosmicAudioProbe = { events: [], notes: [] };
      const NativeWorker = window.Worker;
      const workers: Worker[] = [];
      const observe = ({ data }: MessageEvent<WorkerToMain>) => {
        if (data.type !== 'snapshot') return;
        for (const entry of data.events) for (const event of entry.events) {
          if (event.kind !== 'cosmicWarning' && event.kind !== 'cosmicImpact') continue;
          probe.events.push({ phase: event.kind, kind: event.shot.kind, tick: data.snapshot.tick });
          if (probe.events.length > 128) probe.events.shift();
        }
      };
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          workers.push(this);
          this.addEventListener('message', observe);
        }
      };
      const starts = new WeakMap<AudioParam, number>();
      const ends = new WeakMap<AudioParam, number>();
      const set = AudioParam.prototype.setValueAtTime;
      const ramp = AudioParam.prototype.exponentialRampToValueAtTime;
      const start = OscillatorNode.prototype.start;
      AudioParam.prototype.setValueAtTime = function (value, when) {
        starts.set(this, value);
        return set.call(this, value, when);
      };
      AudioParam.prototype.exponentialRampToValueAtTime = function (value, when) {
        ends.set(this, value);
        return ramp.call(this, value, when);
      };
      OscillatorNode.prototype.start = function (when = 0) {
        const from = starts.get(this.frequency);
        const to = ends.get(this.frequency);
        if ((from === 420 || from === 1680) && to !== undefined) {
          const note = {
            from, to, tick: window.__neonfall?.snapshot?.tick ?? null, when, clock: this.context.currentTime,
            state: this.context.state, type: this.type, ended: false,
          };
          probe.notes.push(note);
          if (probe.notes.length > 128) probe.notes.shift();
          this.addEventListener('ended', () => { note.ended = true; }, { once: true });
        }
        return start.call(this, when);
      };
      return {
        ...probe,
        restore: () => {
          for (const worker of workers) worker.removeEventListener('message', observe);
          window.Worker = NativeWorker;
          AudioParam.prototype.setValueAtTime = set;
          AudioParam.prototype.exponentialRampToValueAtTime = ramp;
          OscillatorNode.prototype.start = start;
        },
      };
    });
    const observed = () => observation.evaluate(({ events, notes }) => ({ events, notes }));
    try {
      await startSolo(page, 'Cosmic');
      await page.keyboard.press('Space');
      await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(0);
      if (!sound) {
        await page.keyboard.press('Escape');
        await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
        await page.getByRole('switch', { name: 'Sound effects', exact: true }).uncheck();
        await expect(page.getByRole('switch', { name: 'Music', exact: true })).not.toBeChecked();
        await resumeMatch(page);
      }
      await expect.poll(async () => (await observed()).events, { timeout: 20000, intervals: [100, 200] }).toEqual([
        { phase: 'cosmicWarning', kind, tick: 900 },
        { phase: 'cosmicImpact', kind, tick: 945 },
      ]);
      await expect.poll(async () => (await readMatch(page))!.tick).toBeGreaterThanOrEqual(975);
      const probe = await observed();
      expect(probe.notes.map(note => ({
        from: note.from, to: note.to, tick: note.tick, type: note.type,
      }))).toEqual(sound ? [
        { from: 420, to: 1260, tick: 900, type: 'triangle' },
        { from: 1680, to: 90, tick: 945, type: 'sawtooth' },
      ] : []);
      if (sound) {
        expect(probe.notes.every(note => note.state === 'running' && note.clock > 0)).toBe(true);
        expect(probe.notes.every(note => Math.abs(note.when - note.clock) < 0.05)).toBe(true);
        await expect.poll(async () => (await observed()).notes.every(note => note.ended)).toBe(true);
      }
      expect([...requests].sort()).toEqual(['/sfx/drop.mp3', '/sfx/four-line-clear.mp3', '/sfx/hold.mp3', '/sfx/line-clear.mp3']);
      expect(errors).toEqual([]);
      await expectCanvasPixels(page);
    } finally {
      await testInfo.attach('cosmic-audio', { body: JSON.stringify(await observed(), null, 2), contentType: 'application/json' });
      await observation.evaluate(probe => probe.restore());
      await observation.dispose();
    }
  });
}

/**
 * Audio failures are swallowed on purpose, so a blocked or missing sound can never
 * interrupt a game. That also means a renamed file would go unnoticed, which is what this
 * watches for.
 */
test.describe('sound', () => {
  async function withSettings(page: Page, settings: Record<string, unknown>): Promise<void> {
    await page.goto('/?e2e=1&renderer=null');
    await page.evaluate((patch) => {
      const raw = localStorage.getItem('neonfall.v1');
      const parsed = raw ? JSON.parse(raw) : {};
      // Stored settings are discarded unless the version matches, so it has to be written.
      parsed.settingsVersion = 2;
      parsed.settings = { ...parsed.settings, ...patch };
      localStorage.setItem('neonfall.v1', JSON.stringify(parsed));
    }, settings);
    await page.goto('/?e2e=1&renderer=null');
  }

  async function dropAPiece(page: Page): Promise<void> {
    await startSolo(page);
    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(0);
  }

  for (const width of [320, 1440]) {
    test(`synchronizes cold-start and resume countdown beeps with slow frames at ${width}px`, { tag: '@native-audio' }, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 800 });
      await page.addInitScript(() => {
        if (!localStorage.getItem('neonfall.v1')) {
          localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings: { soundTheme: 'classic' } }));
        }
        const observed = window as unknown as { __countdownAudio: CountdownAudioProbe };
        const probe: CountdownAudioProbe = { notes: [], digits: [], audio: [] };
        observed.__countdownAudio = probe;
        const contexts = new Map<BaseAudioContext, number>();
        const record = (context: BaseAudioContext, event: string, frequency?: number) => {
          probe.audio.push({ event, at: performance.now(), context: contexts.get(context) ?? 0,
            state: context.state, clock: context.currentTime, hidden: document.hidden, focused: document.hasFocus(),
            ...(frequency === undefined ? {} : { frequency }) });
          if (probe.audio.length > 128) probe.audio.shift();
        };
        const recordVisibility = (event: Event) => {
          for (const context of contexts.keys()) record(context, event.type);
        };
        window.addEventListener('blur', recordVisibility);
        window.addEventListener('focus', recordVisibility);
        document.addEventListener('visibilitychange', recordVisibility);
        const createOscillator = BaseAudioContext.prototype.createOscillator;
        BaseAudioContext.prototype.createOscillator = function () {
          if (!contexts.has(this)) {
            contexts.set(this, contexts.size + 1);
            record(this, 'context');
            this.addEventListener('statechange', () => record(this, 'statechange'));
          }
          return createOscillator.call(this);
        };
        const resume = AudioContext.prototype.resume;
        AudioContext.prototype.resume = function () {
          record(this, 'resume-requested');
          return resume.call(this).then(() => { record(this, 'resume-completed'); });
        };
        const frequencies = new WeakMap<AudioParam, number>();
        const playing = new WeakMap<OscillatorNode, CountdownAudioProbe['notes'][number]>();
        const set = AudioParam.prototype.setValueAtTime;
        AudioParam.prototype.setValueAtTime = function (value, when) {
          frequencies.set(this, value);
          return set.call(this, value, when);
        };
        const start = OscillatorNode.prototype.start;
        OscillatorNode.prototype.start = function (when = 0) {
          const frequency = frequencies.get(this.frequency);
          record(this.context, 'oscillator-start', frequency ?? this.frequency.value);
          if (frequency === 660 || frequency === 988) {
            const note = { when, clock: this.context.currentTime, state: this.context.state, frequency, cancelled: false };
            probe.notes.push(note);
            playing.set(this, note);
          }
          return start.call(this, when);
        };
        const stop = OscillatorNode.prototype.stop;
        OscillatorNode.prototype.stop = function (when) {
          record(this.context, 'oscillator-stop', frequencies.get(this.frequency) ?? this.frequency.value);
          const note = playing.get(this);
          if (note && when === undefined) note.cancelled = true;
          return stop.call(this, when);
        };
        new MutationObserver(() => {
          const status = [...document.querySelectorAll('[role="status"]')]
            .find(element => element.textContent?.includes('Play begins'));
          const digit = status?.parentElement?.querySelector('[aria-hidden="true"]')?.textContent;
          const value = digit ? Number(digit) : null;
          if (value !== (probe.digits.at(-1)?.value ?? null)) {
            probe.digits.push({ value, at: performance.now() });
          }
        }).observe(document, { childList: true, subtree: true, characterData: true });
        window.requestAnimationFrame = callback => window.setTimeout(() => callback(performance.now()), 600);
        window.cancelAnimationFrame = handle => window.clearTimeout(handle);
      });
      const observations = () => page.evaluate(() =>
        (window as unknown as { __countdownAudio: CountdownAudioProbe }).__countdownAudio,
      );
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('/?e2e=1');

      for (const [phaseIndex, phase] of ['startup', 'resume'].entries()) {
        if (phase === 'startup') await startSolo(page);
        else {
          await page.keyboard.press('Escape');
          await resumeMatch(page);
        }
        const probe = await observations();
        await testInfo.attach(`countdown-audio-${phase}`, { body: JSON.stringify(probe, null, 2), contentType: 'application/json' });
        const notes = probe.notes.slice(phaseIndex * 4);
        const digits = probe.digits.slice(phaseIndex * 4);
        expect(notes.map(note => note.frequency)).toEqual([660, 660, 660, 988]);
        expect(notes.every(note => note.state === 'running' && note.clock > 0)).toBe(true);
        expect(notes.some(note => note.cancelled)).toBe(false);
        expect(digits.map(digit => digit.value)).toEqual([3, 2, 1, null]);
        for (let index = 1; index < 4; index++) {
          expect(notes[index]!.when - notes[index - 1]!.when).toBeCloseTo(1, 1);
          const elapsed = digits[index]!.at - digits[0]!.at;
          const audioElapsed = (notes[index]!.when - notes[0]!.when) * 1000;
          expect(Math.abs(elapsed - audioElapsed)).toBeLessThan(150);
        }
      }

      await expect.poll(() => page.locator('canvas').evaluate((canvas: HTMLCanvasElement) => {
        const context = canvas.getContext('2d');
        return context?.getImageData(0, 0, canvas.width, canvas.height).data
          .some((value, index) => index % 4 !== 3 && value > 40) ?? false;
      })).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`countdown-audio-${width}.png`) });
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const held = (await readMatch(page))!.tick;
      await page.getByRole('button', { name: 'Resume', exact: true }).click();
      await expect(page.getByRole('status')).toContainText('Play begins');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
      const cancelled = await observations();
      await testInfo.attach('countdown-audio-cancelled', { body: JSON.stringify(cancelled, null, 2), contentType: 'application/json' });
      expect(cancelled.notes).toHaveLength(12);
      expect(cancelled.notes.slice(-3).every(note => note.cancelled)).toBe(true);
      await page.waitForTimeout(3200);
      expect((await readMatch(page))!.tick).toBe(held);
      expect((await observations()).notes).toHaveLength(12);
      expect(errors).toEqual([]);
    });
  }

  test('fetches every clip it plays, and none of them fail', async ({ page }) => {
    const responses = new Map<string, number>();
    const errors: string[] = [];
    page.on('response', (response) => {
      if (response.url().includes('.mp3')) {
        responses.set(new URL(response.url()).pathname, response.status());
      }
    });
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto('/?e2e=1&renderer=null');
    await dropAPiece(page);
    const expected = ['/music/theme-country-western.mp3', ...Object.values(THEME_SAMPLES.zen).map((sample) => sample!.url)].sort();
    await expect.poll(() => responses.size, { timeout: 10_000 }).toBeGreaterThanOrEqual(expected.length);

    expect([...responses.keys()].sort()).toEqual(expected);
    for (const [path, status] of responses) {
      expect(status, `${path} should be served`).toBeLessThan(400);
    }
    expect(errors).toEqual([]);
  });

  test('downloads nothing at all when sound is off', async ({ page }) => {
    const requested: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('.mp3')) requested.push(request.url());
    });

    await withSettings(page, { sound: false, music: false });
    await dropAPiece(page);
    await page.waitForTimeout(500);

    expect(requested).toEqual([]);
  });

  test('individual sound switches fit, persist and silence only their sound in a match', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 700 });
    await page.addInitScript(() => {
      const counted = window as unknown as { __recordedEffects: number };
      counted.__recordedEffects = 0;
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        if (!this.loop) counted.__recordedEffects++;
        return start.apply(this, args);
      };
    });
    const recorded = () => page.evaluate(() => (window as unknown as { __recordedEffects: number }).__recordedEffects);
    await withSettings(page, { sound: true, music: false, soundTheme: 'classic' });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    const disclosure = page.getByRole('button', { name: 'Show sounds', exact: true });
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('[data-sound-group]')).toHaveCount(0);
    await disclosure.click();
    await expect(page.getByRole('button', { name: 'Hide sounds', exact: true })).toHaveAttribute('aria-expanded', 'true');
    const rows = page.locator('[data-sound-group]');
    await expect(rows).toHaveCount(13);
    for (const row of await rows.all()) {
      for (const button of await row.getByRole('button').all()) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
      }
      await expect(row.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
    }
    await page.locator('[data-sound-groups]').screenshot({ path: testInfo.outputPath('sound-switches-320.png') });

    const drop = page.getByRole('group', { name: 'Piece drop', exact: true });
    await drop.getByRole('button', { name: 'Off', exact: true }).click();
    await expect(drop.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings.mutedSounds)).toEqual(['drop']);
    await page.reload();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    await page.getByRole('button', { name: 'Show sounds', exact: true }).click();
    await expect(drop.getByRole('button', { name: 'Off', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await leaveSettings(page);

    await startSolo(page);
    for (let piece = 0; piece < 6; piece++) {
      await page.keyboard.press('Space');
      await page.waitForTimeout(300);
    }
    expect((await readMatch(page))!.filled).toBeGreaterThan(0);
    expect(await recorded()).toBe(0);

    await withSettings(page, { mutedSounds: [] });
    await startSolo(page);
    await expect.poll(async () => {
      await page.keyboard.press('Space');
      return recorded();
    }).toBeGreaterThan(0);
  });

  test('music version selection previews, resets, persists, and carries into a match', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await observeMusic(page);
    const activeTracks = () => playingTracks(page);
    const requested: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/music/')) requested.push(new URL(request.url()).pathname);
    });
    await withSettings(page, { sound: false, music: false });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    const versions = page.getByRole('group', { name: 'Music version', exact: true });
    const original = versions.getByRole('button', { name: 'Oldies', exact: true });
    const oriental = versions.getByRole('button', { name: 'Oriental', exact: true });
    const country = versions.getByRole('button', { name: 'Country', exact: true });
    await expect(country).toHaveAttribute('aria-pressed', 'true');
    await expect(versions.getByRole('button')).toHaveText(['Country', 'Oldies', 'Oriental']);
    await oriental.click();
    await expect(oriental).toHaveAttribute('aria-pressed', 'true');
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await versions.scrollIntoViewIfNeeded();
      let previousRight = 0;
      let rowTop: number | undefined;
      for (const option of [country, original, oriental]) {
        const box = (await option.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(previousRight);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(await option.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        if (rowTop !== undefined) expect(box.y).toBe(rowTop);
        rowTop = box.y;
        previousRight = box.x + box.width;
      }
      await versions.screenshot({ path: testInfo.outputPath(`music-versions-${width}.png`) });
    }
    await page.waitForTimeout(300);
    expect(requested).toEqual([]);

    const music = page.locator('section').filter({ has: page.getByText('Music', { exact: true }) });
    await music.getByRole('button', { name: 'On', exact: true }).click();
    await expect.poll(activeTracks).toEqual(['/music/theme.mp3']);
    expect(await playingMusic(page)).toEqual([{ track: '/music/theme.mp3', loop: true, volume: 0.25 }]);
    await original.click();
    await expect.poll(activeTracks).toEqual(['/music/theme-original.mp3']);
    await country.click();
    await expect.poll(activeTracks).toEqual(['/music/theme-country-western.mp3']);
    await oriental.click();
    await expect.poll(activeTracks).toEqual(['/music/theme.mp3']);

    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Reset to defaults', exact: true }).click();
    await expect.poll(activeTracks).toEqual(['/music/theme-country-western.mp3']);
    await openSettingsSection(page, 'audio');
    await expect(music.getByRole('button', { name: 'On', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('slider', { name: 'Music volume', exact: true })).toHaveValue('25');
    await expect(country).toHaveAttribute('aria-pressed', 'true');
    await oriental.click();
    await music.getByRole('button', { name: 'On', exact: true }).click();
    await expect.poll(activeTracks).toEqual(['/music/theme.mp3']);

    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
    expect(saved).toMatchObject({ musicVersion: 'oriental', music: true, musicVolume: 0.25 });
    await page.reload();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    await expect(oriental).toHaveAttribute('aria-pressed', 'true');
    await leaveSettings(page);
    await dropAPiece(page);
    await expect.poll(activeTracks).toEqual(['/music/theme.mp3']);
    await page.keyboard.press('Escape');
    await expect.poll(activeTracks).toEqual([]);
    await resumeMatch(page);
    await expect.poll(activeTracks).toEqual(['/music/theme.mp3']);
    expect(await mediaElementPlays(page)).toBe(0);
  });

  test('sound theme selection previews, persists, and plays its recordings in a match', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      const effects: { url: string; offset: number; audibleAt: number }[] = [];
      (window as unknown as { __effects: typeof effects }).__effects = effects;
      const names = new WeakMap<object, string>();
      const arrayBuffer = Response.prototype.arrayBuffer;
      Response.prototype.arrayBuffer = async function (this: Response) {
        const bytes = await arrayBuffer.call(this);
        if (this.url.includes('/sfx/')) names.set(bytes, new URL(this.url).pathname);
        return bytes;
      };
      const decode = BaseAudioContext.prototype.decodeAudioData;
      BaseAudioContext.prototype.decodeAudioData = function (this: BaseAudioContext, bytes: ArrayBuffer, ...rest: []) {
        const name = names.get(bytes);
        const decoded = decode.call(this, bytes, ...rest);
        if (name) void decoded.then((buffer) => { names.set(buffer, name); }, () => undefined);
        return decoded;
      };
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: Parameters<typeof start>) {
        const url = this.buffer ? names.get(this.buffer) : undefined;
        if (url && this.buffer) {
          const data = this.buffer.getChannelData(0);
          let first = 0;
          while (first < data.length && Math.abs(data[first]!) < 0.001) first++;
          effects.push({ url, offset: args[1] ?? 0, audibleAt: Math.min(first, Math.round(this.buffer.sampleRate * 0.05)) / this.buffer.sampleRate });
        }
        return start.apply(this, args);
      };
    });
    const effects = () => page.evaluate(() => (window as unknown as { __effects: { url: string; offset: number; audibleAt: number }[] }).__effects);
    const requested: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/sfx/')) requested.push(new URL(request.url()).pathname);
    });
    await withSettings(page, { music: false });
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    const themes = page.getByRole('group', { name: 'Sound theme', exact: true });
    await expect(themes.getByRole('button')).toHaveText(['Zen', 'Classic', 'Retro']);
    await expect(themes.getByRole('button', { name: 'Zen', exact: true })).toHaveAttribute('aria-pressed', 'true');
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await themes.scrollIntoViewIfNeeded();
      const boxes = await Promise.all((await themes.getByRole('button').all()).map(async (option) => (await option.boundingBox())!));
      for (const box of boxes) {
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.y).toBe(boxes[0]!.y);
      }
      await themes.screenshot({ path: testInfo.outputPath(`sound-themes-${width}.png`) });
    }

    requested.length = 0;
    await themes.getByRole('button', { name: 'Retro', exact: true }).click();
    await expect.poll(async () => (await effects()).map(effect => effect.url)).toEqual([
      '/sfx/retro/lock.mp3', '/sfx/retro/clear.mp3', '/sfx/retro/four-line-clear.mp3',
    ]);
    for (const effect of await effects()) expect(effect.offset).toBeCloseTo(effect.audibleAt, 4);
    expect(requested.every(url => url.startsWith('/sfx/retro/'))).toBe(true);
    expect(new Set(requested).size).toBe(15);

    const sound = page.locator('section').filter({ has: page.getByText('Sound', { exact: true }) });
    await sound.getByRole('button', { name: 'Off', exact: true }).click();
    await expect(themes).toHaveCount(0);
    await sound.getByRole('button', { name: 'On', exact: true }).click();
    await expect(themes.getByRole('button', { name: 'Retro', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
    expect(saved).toMatchObject({ soundTheme: 'retro', sound: true });
    await page.reload();
    requested.length = 0;
    await dropAPiece(page);
    await expect.poll(async () => (await effects()).map(effect => effect.url)).toContain('/sfx/retro/lock.mp3');
    expect(requested.some(url => url.startsWith('/sfx/retro/'))).toBe(true);
    expect(requested.filter(url => !url.startsWith('/sfx/retro/'))).toEqual([]);
  });
});

/**
 * The engine's own suspend is unit tested, but the wiring that calls it is not, and it was
 * silently reverted once by an unrelated commit. Only a real page can catch that, so the
 * Web Audio sources are instrumented here rather than any test hook being added to the app.
 */
test.describe('music while the game is not being watched', () => {
  async function playWithMusic(page: Page, settings: Record<string, unknown> = {}): Promise<void> {
    await observeMusic(page);

    await page.goto('/?e2e=1&renderer=null');
    await page.evaluate((patch) => {
      const raw = localStorage.getItem('neonfall.v1');
      const parsed = raw ? JSON.parse(raw) : {};
      parsed.settingsVersion = 2;
      parsed.settings = { ...parsed.settings, ...patch, sound: true, music: true };
      localStorage.setItem('neonfall.v1', JSON.stringify(parsed));
    }, settings);
    await page.goto('/?e2e=1&renderer=null');
    await startSolo(page);
    await expect.poll(() => playing(page), { timeout: 10_000 }).toBe(true);
  }

  const playing = async (page: Page) => (await playingTracks(page)).length > 0;

  /** Screen off or app switched away, which is what a phone reports on locking. */
  const hide = (page: Page, hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { value, configurable: true });
      Object.defineProperty(document, 'visibilityState', {
        value: value ? 'hidden' : 'visible',
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);

  test('stops when the screen goes away, and stays off on the pause it left behind', async ({
    page,
  }) => {
    await playWithMusic(page);

    await hide(page, true);
    expect(await playing(page)).toBe(false);

    // Coming back lands on the pause menu, which is no reason to start the music again.
    await hide(page, false);
    expect(await playing(page)).toBe(false);
  });

  test('starts again once the match is resumed', async ({ page }) => {
    await playWithMusic(page);

    await hide(page, true);
    await hide(page, false);
    await resumeMatch(page);

    await expect.poll(() => playing(page), { timeout: 5_000 }).toBe(true);
  });

  test('pause music switch controls the current run and survives restarts and reload', async ({ page }) => {
    await playWithMusic(page, { musicVolume: 0.6, soundVolume: 0.4, softDropMultiplier: 13 });
    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    const before = await readMatch(page);
    const music = page.getByRole('switch', { name: 'Music', exact: true });
    const effects = page.getByRole('switch', { name: 'Sound effects', exact: true });
    await expect(music).toBeChecked();
    await expect(effects).toBeChecked();
    expect(await playing(page)).toBe(false);

    await music.uncheck();
    await expect(effects).toBeChecked();
    expect(await readMatch(page)).toEqual(before);
    await resumeMatch(page);
    await expect.poll(async () => (await readMatch(page))?.tick ?? 0).toBeGreaterThan(before!.tick);
    expect(await playing(page)).toBe(false);

    await page.keyboard.press('Escape');
    await expect(music).not.toBeChecked();
    await music.check();
    expect(await playing(page)).toBe(false);
    await resumeMatch(page);
    await expect.poll(() => playing(page)).toBe(true);

    await page.keyboard.press('Escape');
    await music.uncheck();
    await resumeMatch(page);
    await page.keyboard.press('KeyR');
    await waitForPiece(page);
    expect(await playing(page)).toBe(false);
    await page.keyboard.press('Escape');
    await expect(music).not.toBeChecked();
    await expect(effects).toBeChecked();
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('neonfall.v1') ?? '{}').settings);
    expect(saved).toMatchObject({ music: false, sound: true, musicVolume: 0.6, soundVolume: 0.4, softDropMultiplier: 13 });

    await page.reload();
    await startSolo(page);
    await page.keyboard.press('Escape');
    await expect(music).not.toBeChecked();
    await expect(effects).toBeChecked();
    await page.getByRole('button', { name: 'Quit to menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Single Player', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await openSettingsSection(page, 'audio');
    await expect(page.getByRole('slider', { name: 'Sound volume', exact: true })).toHaveValue('40');
    await expect(page.getByRole('slider', { name: 'Music volume', exact: true })).toHaveCount(0);
  });

  test('pause sound-effects switch changes live effects independently of music', async ({ page }) => {
    await page.addInitScript(() => {
      const observed = window as unknown as { __effects: number };
      observed.__effects = 0;
      const sampleStart = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function(...args) {
        // Only music loops.
        if (!this.loop) observed.__effects++;
        return sampleStart.apply(this, args);
      };
      const oscillatorStart = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function(...args) {
        observed.__effects++;
        return oscillatorStart.apply(this, args);
      };
    });
    const effectCount = () => page.evaluate(() => (window as unknown as { __effects: number }).__effects);
    await playWithMusic(page);
    await page.keyboard.press('Space');
    await expect.poll(effectCount).toBeGreaterThan(0);
    await page.keyboard.press('Escape');
    const effects = page.getByRole('switch', { name: 'Sound effects', exact: true });
    await effects.uncheck();
    await expect(page.getByRole('switch', { name: 'Music', exact: true })).toBeChecked();
    const mutedAt = await effectCount();
    const filled = (await readMatch(page))!.filled;
    await resumeMatch(page);
    await expect.poll(() => playing(page)).toBe(true);
    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(filled);
    expect(await effectCount()).toBe(mutedAt);

    await page.keyboard.press('Escape');
    await expect(effects).not.toBeChecked();
    await effects.check();
    await page.getByRole('switch', { name: 'Music', exact: true }).uncheck();
    await resumeMatch(page);
    await page.keyboard.press('Space');
    await expect.poll(effectCount).toBeGreaterThan(mutedAt);
    expect(await playing(page)).toBe(false);
    await page.keyboard.press('Escape');
    await effects.uncheck();
    await page.reload();
    await startSolo(page);
    await page.keyboard.press('Escape');
    await expect(effects).not.toBeChecked();
    await expect(page.getByRole('switch', { name: 'Music', exact: true })).not.toBeChecked();
  });

  test('pause switches keep their state during the game when storage is unavailable', async ({ page }) => {
    await playWithMusic(page);
    await page.evaluate(() => {
      Storage.prototype.setItem = () => { throw new Error('Storage unavailable'); };
    });
    await page.keyboard.press('Escape');
    await page.getByRole('switch', { name: 'Music', exact: true }).uncheck();
    await page.getByRole('switch', { name: 'Sound effects', exact: true }).uncheck();
    await resumeMatch(page);
    await page.keyboard.press('Space');
    await expect.poll(async () => (await readMatch(page))?.filled ?? 0).toBeGreaterThan(0);
    expect(await playing(page)).toBe(false);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('switch', { name: 'Music', exact: true })).not.toBeChecked();
    await expect(page.getByRole('switch', { name: 'Sound effects', exact: true })).not.toBeChecked();
    // A restart builds a fresh session; it must keep the in-memory choices that storage could not save.
    await resumeMatch(page);
    await restartLocalMatch(page, () => page.keyboard.press('KeyR'));
    expect(await playing(page)).toBe(false);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('switch', { name: 'Music', exact: true })).not.toBeChecked();
    await expect(page.getByRole('switch', { name: 'Sound effects', exact: true })).not.toBeChecked();
  });
});

for (const width of [320, 390, 1440]) {
  test(`pause audio switches fit at ${width}px without disturbing the game`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 740 });
    await page.goto('/?e2e=1');
    await startSolo(page);
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Paused', exact: true })).toBeVisible();
    const before = await readMatch(page);
    for (const toggle of [page.getByRole('switch', { name: 'Music', exact: true }), page.getByRole('switch', { name: 'Sound effects', exact: true })]) {
      const enabled = await toggle.isChecked();
      await toggle.setChecked(!enabled);
      await expect(toggle).toBeChecked({ checked: !enabled });
      const box = await toggle.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
    expect(await readMatch(page)).toEqual(before);
    const quit = await page.getByRole('button', { name: 'Quit to menu', exact: true }).boundingBox();
    expect(quit!.y + quit!.height).toBeLessThanOrEqual(740);
    await page.screenshot({ path: testInfo.outputPath('pause-audio.png') });
  });
}
