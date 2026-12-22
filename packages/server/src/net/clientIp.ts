/**
 * Forwarded addresses are used only behind an explicitly trusted proxy. Azure appends
 * the address its front end saw to
 * any `x-forwarded-for` the caller sent, so the LAST entry is the trustworthy one; taking
 * the first would let anyone pick their own identity for rate limiting and geolocation.
 */
export function clientIp(
  forwardedFor: string | string[] | undefined,
  remoteAddress: string | undefined,
  trustProxy = false,
): string {
  if (!trustProxy) return stripPort(remoteAddress ?? 'unknown');
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(',') : (forwardedFor ?? '');
  const hops = header
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);

  const last = hops[hops.length - 1];
  return stripPort(last ?? remoteAddress ?? 'unknown');
}

export function trustProxyFromEnvironment(environment: NodeJS.ProcessEnv): boolean {
  const mode = environment.TRUST_PROXY;
  if (mode === 'azure') return true;
  if (mode === 'direct') return false;
  if (mode !== undefined) throw new Error('TRUST_PROXY must be azure or direct.');
  return Boolean(environment.WEBSITE_INSTANCE_ID);
}

/** App Service writes `address:port`, while a bare IPv6 address is full of colons itself. */
function stripPort(value: string): string {
  const bracketed = /^\[(.+)\](?::\d+)?$/.exec(value);
  if (bracketed) return bracketed[1] as string;

  const parts = value.split(':');
  if (parts.length === 2 && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
    return parts[0] as string;
  }
  return value;
}
