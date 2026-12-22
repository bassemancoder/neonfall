import { afterEach, describe, expect, it, vi } from 'vitest';
import { inviteUrl, readInvite, resetLaunchInvite, takeLaunchInvite, withoutInvite } from './inviteLink';

function fakeHistory() {
  return { state: { neonfallBack: true }, replaceState: vi.fn() };
}

describe('invite links', () => {
  afterEach(() => resetLaunchInvite());

  it('reads a valid room code and normalizes what people paste', () => {
    expect(readInvite('?join=A2B3C4')).toBe('A2B3C4');
    expect(readInvite('?join=a2b-3c4')).toBe('A2B3C4');
    expect(readInvite('?debug=perf&join=%20a2b3c4%20')).toBe('A2B3C4');
  });

  it('ignores missing and malformed codes', () => {
    expect(readInvite('')).toBeNull();
    expect(readInvite('?join=')).toBeNull();
    expect(readInvite('?join=ABC')).toBeNull();
    expect(readInvite('?join=A2B3C4D')).toBeNull();
    expect(readInvite('?join=A0B1C4')).toBeNull();
    expect(readInvite('?join=<script>')).toBeNull();
  });

  it('removes only the invite parameter', () => {
    expect(withoutInvite('?join=A2B3C4')).toBe('');
    expect(withoutInvite('?debug=perf&join=A2B3C4&shard=1')).toBe('?debug=perf&shard=1');
    expect(withoutInvite('?debug=perf')).toBe('?debug=perf');
    expect(withoutInvite('?join=A2B3C4&EnforceFullScreen=1')).toBe('?EnforceFullScreen=1');
    expect(withoutInvite('')).toBe('');
  });

  it('builds a link from the page origin and path', () => {
    expect(inviteUrl('A2B3C4', { origin: 'https://neonfall.example', pathname: '/' })).toBe('https://neonfall.example/?join=A2B3C4');
  });

  it('strips the address bar once, keeping history state, and caches the code', () => {
    const history = fakeHistory();
    const location = { search: '?e2e=1&join=a2b3c4', pathname: '/', hash: '#x' };
    expect(takeLaunchInvite(location, history)).toBe('A2B3C4');
    expect(history.replaceState).toHaveBeenCalledWith({ neonfallBack: true }, '', '/?e2e=1#x');
    expect(takeLaunchInvite({ search: '?e2e=1', pathname: '/', hash: '' }, history)).toBe('A2B3C4');
    expect(history.replaceState).toHaveBeenCalledTimes(1);
  });

  it('strips an invalid invite without reporting it and leaves plain pages alone', () => {
    const history = fakeHistory();
    expect(takeLaunchInvite({ search: '?join=nope', pathname: '/', hash: '' }, history)).toBeNull();
    expect(history.replaceState).toHaveBeenCalledWith(history.state, '', '/');
    resetLaunchInvite();
    const untouched = fakeHistory();
    expect(takeLaunchInvite({ search: '?debug=perf', pathname: '/', hash: '' }, untouched)).toBeNull();
    expect(untouched.replaceState).not.toHaveBeenCalled();
  });
});
