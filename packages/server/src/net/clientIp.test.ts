import { describe, expect, it } from 'vitest';
import { clientIp, trustProxyFromEnvironment } from './clientIp';

describe('finding the caller behind a proxy', () => {
  it('trusts the last hop, because that is the one the platform added', () => {
    expect(clientIp('203.0.113.9, 198.51.100.4', '10.0.0.1', true)).toBe('198.51.100.4');
  });

  it('cannot be told who to blame by the caller', () => {
    // A spoofed header is only ever a prefix: the real address is still appended after it.
    expect(clientIp('1.1.1.1', '10.0.0.1', true)).toBe('1.1.1.1');
    expect(clientIp('1.1.1.1, 203.0.113.7', '10.0.0.1', true)).toBe('203.0.113.7');
  });

  it('falls back to the socket when nothing was forwarded', () => {
    expect(clientIp(undefined, '10.0.0.1')).toBe('10.0.0.1');
    expect(clientIp('  ', '10.0.0.1')).toBe('10.0.0.1');
    expect(clientIp(undefined, undefined)).toBe('unknown');
  });

  it('drops the port App Service writes alongside the address', () => {
    expect(clientIp('203.0.113.9:52344', undefined, true)).toBe('203.0.113.9');
    expect(clientIp('[2001:db8::1]:443', undefined, true)).toBe('2001:db8::1');
    expect(clientIp('2001:db8::1', undefined, true)).toBe('2001:db8::1');
  });

  it('ignores forged forwarded addresses on direct connections', () => {
    expect(clientIp('1.1.1.1', '203.0.113.7')).toBe('203.0.113.7');
    expect(clientIp(['1.1.1.1', '2.2.2.2'], '203.0.113.7', false)).toBe('203.0.113.7');
  });

  it('trusts Azure only when configured or running on App Service', () => {
    expect(trustProxyFromEnvironment({})).toBe(false);
    expect(trustProxyFromEnvironment({ WEBSITE_INSTANCE_ID: 'instance' })).toBe(true);
    expect(trustProxyFromEnvironment({ TRUST_PROXY: 'azure' })).toBe(true);
    expect(trustProxyFromEnvironment({ TRUST_PROXY: 'direct', WEBSITE_INSTANCE_ID: 'instance' })).toBe(false);
    expect(() => trustProxyFromEnvironment({ TRUST_PROXY: 'true' })).toThrow('TRUST_PROXY');
  });
});
