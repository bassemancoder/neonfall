import { afterEach, describe, expect, it, vi } from 'vitest';
import { backendRequest, getConnectivity, onlinePermission, requireOnline, setConnectivity } from './connectivity';

afterEach(() => setConnectivity('offline', ''));

describe('backend permission', () => {
  it('preserves an existing run name and permission when the displayed name is edited', async () => {
    setConnectivity('online', 'Original');
    const permission = onlinePermission();
    setConnectivity('online', 'Updated');
    expect(permission?.name).toBe('Original');
    expect(onlinePermission()?.name).toBe('Updated');
    expect(permission?.signal.aborted).toBe(false);
    await expect(backendRequest(permission, async () => 'saved')).resolves.toBe('saved');
  });
  it('defaults to offline and never calls a supplied transport', async () => {
    expect(getConnectivity().mode).toBe('offline');
    const request = vi.fn();
    await expect(backendRequest(onlinePermission(), request)).rejects.toThrow('Offline');
    expect(request).not.toHaveBeenCalled();
  });

  it.each([' <<>> ', 'porn', 'SEX', 'fuck_123', 'Ada Lovelace', 'Ada', 'guest', 'MyNeonfall'])('cannot enable online with a rejected name: %s', (name) => {
    setConnectivity('online', name);
    expect(onlinePermission()).toBeNull();
    expect(getConnectivity().name).toBe('');
    setConnectivity('online', '  AdaGuest  ');
    expect(onlinePermission()?.name).toBe('AdaGuest');
  });

  it('goes online without a name only when asked to, for an account to name the player', () => {
    setConnectivity('online', '');
    expect(onlinePermission()).toBeNull();
    setConnectivity('online', '  ', true);
    expect(onlinePermission()?.name).toBe('');
    setConnectivity('offline', '');
    setConnectivity('online', 'porn', true);
    expect(onlinePermission()).toBeNull();
    setConnectivity('online', 'AdaGuest', true);
    expect(onlinePermission()?.name).toBe('AdaGuest');
  });

  it('revokes existing permission when a programmatic name change is rejected', () => {
    setConnectivity('online', 'AdaGuest');
    const permission = onlinePermission();
    setConnectivity('online', 'porn');
    expect(permission?.signal.aborted).toBe(true);
    expect(onlinePermission()).toBeNull();
    expect(getConnectivity().name).toBe('');
  });

  it('revokes in-flight work and never reuses a previous online permission', async () => {
    setConnectivity('online', 'AdaGuest');
    const permission = onlinePermission();
    let complete: (value: number) => void = () => {};
    let signal: AbortSignal | undefined;
    const pending = backendRequest(permission, (nextSignal) => {
      signal = nextSignal;
      return new Promise<number>((resolve) => { complete = resolve; });
    });
    setConnectivity('offline', 'AdaGuest');
    expect(signal?.aborted).toBe(true);
    setConnectivity('online', 'AdaGuest');
    expect(() => requireOnline(permission)).toThrow('Offline');
    complete(1);
    await expect(pending).rejects.toThrow('Offline');
  });
});