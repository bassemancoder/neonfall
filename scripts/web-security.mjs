import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function webSecurityConfig(backendUrls = []) {
  const config = JSON.parse(readFileSync(new URL('../packages/web/public/staticwebapp.config.json', import.meta.url), 'utf8'));
  const policy = new Map(config.globalHeaders['Content-Security-Policy'].split(';').map((directive) => {
    const [name, ...values] = directive.trim().split(/\s+/);
    return [name, values];
  }));
  if (backendUrls.length) {
    const sources = new Set(["'self'"]);
    for (const value of backendUrls) {
      const url = new URL(value);
      if (!['https:', 'http:'].includes(url.protocol) || url.origin !== value || url.username || url.password) {
        throw new Error('Security policy requires exact HTTP(S) backend origins.');
      }
      sources.add(url.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      sources.add(url.origin);
    }
    policy.set('connect-src', [...sources]);
  }
  config.globalHeaders['Content-Security-Policy'] = [...policy].map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
  return config;
}

export function writeWebSecurityConfig(directory, backendUrls) {
  writeFileSync(resolve(directory, 'staticwebapp.config.json'), `${JSON.stringify(webSecurityConfig(backendUrls), null, 2)}\n`);
}