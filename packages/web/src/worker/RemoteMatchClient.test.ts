import { describe, expect, it, vi } from 'vitest';
import type { RemoteSession } from '../net/RemoteSession';
import { RemoteMatchClient } from './RemoteMatchClient';

function client() {
  const sendInput = vi.fn();
  const unsubscribe = vi.fn();
  const session = {
    sendInput,
    setSnapshotHandler: vi.fn(() => unsubscribe),
  } as unknown as RemoteSession;
  const source = new RemoteMatchClient(session, 'round-one', 20, { onSnapshot: vi.fn() });
  return { source, sendInput, unsubscribe };
}

describe('remote input attribution', () => {
  it('batches mixed sources in action order and labels legacy actions unknown', async () => {
    const { source, sendInput } = client();
    source.send('p1', 'moveLeft', 'keyboard');
    source.send('p1', 'hardDrop', 'touch');
    source.send('p1', 'rotateCw', 'gamepad');
    source.send('p1', 'moveRight');
    source.send('p1', 'softDropStop', 'keyboard');
    expect(sendInput).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(sendInput).toHaveBeenCalledExactlyOnceWith(
      ['moveLeft', 'hardDrop', 'rotateCw', 'moveRight', 'softDropStop'],
      'round-one',
      ['keyboard', 'touch', 'gamepad', 'unknown', 'keyboard'],
    );
    source.dispose();
  });

  it('starts each microtask batch with fresh aligned actions and sources', async () => {
    const { source, sendInput } = client();
    source.send('p1', 'moveLeft', 'keyboard');
    await Promise.resolve();
    source.send('p1', 'moveDown', 'touch');
    source.send('p1', 'hardDrop', 'gamepad');
    await Promise.resolve();
    expect(sendInput.mock.calls).toEqual([
      [['moveLeft'], 'round-one', ['keyboard']],
      [['moveDown', 'hardDrop'], 'round-one', ['touch', 'gamepad']],
    ]);
    source.dispose();
  });

  it('discards pending metadata and ignores input after disposal', async () => {
    const { source, sendInput, unsubscribe } = client();
    source.send('p1', 'hardDrop', 'touch');
    source.dispose();
    source.send('p1', 'moveLeft', 'keyboard');
    await Promise.resolve();
    expect(sendInput).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
