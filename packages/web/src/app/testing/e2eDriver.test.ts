import { describe, expect, it } from 'vitest';
import { Match, soloMatchConfig } from '@neonfall/core/game';
import type { WorkerToMain } from '@neonfall/core/host';
import type { E2EClockReply } from '../../worker/e2eClock';
import { E2EDriver } from './e2eDriver';

class FakeWorker extends EventTarget {
  readonly sent: unknown[] = [];
  postMessage(message: unknown): void { this.sent.push(message); }
  receive(message: WorkerToMain | E2EClockReply): void {
    this.dispatchEvent(new MessageEvent('message', { data: message }));
  }
}

function setup() {
  const driver = new E2EDriver();
  const worker = new FakeWorker();
  const match = new Match(soloMatchConfig({ gameMode: 'marathon', seed: 4 }));
  driver.connect(worker);
  const sessionId = driver.markInput().sessionId;
  worker.receive({ type: 'e2e:clockReady', sessionId });
  worker.receive({ type: 'snapshot', snapshot: match.snapshot(), events: [] });
  driver.posted(worker, { type: 'resume' });
  worker.receive({ type: 'paused', paused: false });
  return { driver, worker, match, sessionId };
}

const geometry = { width: 640, height: 1200, cssWidth: 320, cssHeight: 600, dpr: 3, alpha: 1 };

describe('E2E state and render checkpoints', () => {
  it('acknowledges simulation separately from drawing the same snapshot', async () => {
    const { driver, worker, match, sessionId } = setup();
    expect((await driver.ready()).tick).toBe(0);
    const advancing = driver.advance(1);
    expect(worker.sent.at(-1)).toEqual({ type: 'e2e:advanceClock', sessionId, requestId: 1, ticks: 1 });
    const snapshot = match.advance().snapshot;
    worker.receive({ type: 'snapshot', snapshot, events: [] });
    worker.receive({ type: 'e2e:clockAdvanced', sessionId, requestId: 1, ticks: 1 });
    const checkpoint = await advancing;
    expect(checkpoint.tick).toBe(1);
    expect(driver.diagnostics().frame).toBeNull();
    const painted = driver.painted(checkpoint);
    driver.rendered(snapshot, geometry);
    const receipt = await painted;
    expect(receipt).toMatchObject({ ...checkpoint, ...geometry, layoutRevision: 1 });
    const repainting = driver.painted(checkpoint, receipt.frame);
    driver.rendered(snapshot, geometry);
    expect((await repainting).frame).toBeGreaterThan(receipt.frame);
    driver.posted(worker, { type: 'dispose' });
  });

  it('waits for the addressed real input after an explicit input mark', async () => {
    const { driver, worker } = setup();
    driver.posted(worker, { type: 'input', playerId: 'p1', actions: ['hold'] });
    const mark = driver.markInput();
    const received = driver.input(mark, 'p1', 'hold');
    driver.posted(worker, { type: 'input', playerId: 'p2', actions: ['hold'] });
    driver.posted(worker, { type: 'input', playerId: 'p1', actions: ['moveLeft', 'hold'] });
    await expect(received).resolves.toBe(true);
    driver.posted(worker, { type: 'dispose' });
  });

  it('rejects obsolete checkpoints and late frames from a replaced session', async () => {
    const { driver, worker, match, sessionId } = setup();
    const first = await driver.ready();
    worker.receive({ type: 'snapshot', snapshot: match.advance().snapshot, events: [] });
    await expect(driver.painted(first)).rejects.toThrow('superseded');
    const pending = driver.advance(1);
    const rejected = expect(pending).rejects.toThrow('session changed');
    const replacement = new FakeWorker();
    driver.connect(replacement);
    worker.receive({ type: 'e2e:clockAdvanced', sessionId, requestId: 1, ticks: 1 });
    driver.rendered(match.snapshot(), geometry);
    expect(driver.diagnostics().frame).toBeNull();
    await rejected;
    driver.posted(replacement, { type: 'dispose' });
  });

  it('keeps diagnostics bounded and propagates step rejection', async () => {
    const { driver, worker, sessionId } = setup();
    for (let index = 0; index < 200; index++) driver.posted(worker, { type: 'input', playerId: 'p1', actions: ['moveLeft'] });
    expect(driver.diagnostics().events).toHaveLength(128);
    const advancing = driver.advance(601);
    expect(() => driver.advance(1)).toThrow('already pending');
    worker.receive({ type: 'e2e:clockAdvanced', sessionId, requestId: 1, ticks: 0, error: 'Invalid tick count' });
    await expect(advancing).rejects.toThrow('Invalid tick count');
    driver.posted(worker, { type: 'dispose' });
  });
});