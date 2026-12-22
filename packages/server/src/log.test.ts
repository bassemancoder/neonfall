import { afterEach, describe, expect, it } from 'vitest';
import { captureLogs, configureLog, errorFields, log, logLevelFrom } from './log';

describe('server log', () => {
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  it('writes one JSON line per event with the live context', () => {
    const lines: string[] = [];
    let generation = 'g1';
    const previous = captureLogs();
    restore = previous.restore;
    configureLog({ level: 'info', sink: (line) => lines.push(line), context: () => ({ shard: 2, generation }) });
    log.info('first', { rooms: 3 });
    generation = 'g2';
    log.warn('second');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'info', event: 'first', shard: 2, generation: 'g1', rooms: 3 });
    expect(JSON.parse(lines[1]!)).toMatchObject({ level: 'warn', event: 'second', generation: 'g2' });
    expect(typeof JSON.parse(lines[0]!).ts).toBe('string');
  });

  it('drops lines below the configured level', () => {
    const capture = captureLogs('warn');
    restore = capture.restore;
    log.debug('quiet');
    log.info('quiet');
    log.error('loud');
    expect(capture.records.map((record) => record.event)).toEqual(['loud']);
    expect(log.enabled('info')).toBe(false);
  });

  it('never throws when the sink or fields fail', () => {
    const previous = captureLogs();
    restore = previous.restore;
    configureLog({ level: 'debug', sink: () => { throw new Error('disk full'); } });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => log.info('cyclic', cyclic)).not.toThrow();
  });

  it('parses levels with an info fallback', () => {
    expect(logLevelFrom('debug')).toBe('debug');
    expect(logLevelFrom('verbose')).toBe('info');
    expect(logLevelFrom(undefined)).toBe('info');
  });

  it('tags owners with a keyed pseudonym only when configured', () => {
    const untagged = captureLogs();
    expect(log.tag('acct:google:123')).toBeUndefined();
    untagged.restore();
    const capture = captureLogs('debug', Buffer.alloc(32, 7));
    restore = capture.restore;
    const tag = log.tag('acct:google:123');
    expect(tag).toMatch(/^[0-9a-f]{12}$/);
    expect(log.tag('acct:google:123')).toBe(tag);
    expect(log.tag('acct:google:456')).not.toBe(tag);
    expect(tag).not.toContain('123');
  });

  it('redacts private profile partition identities from Cosmos errors and causes', () => {
    const account = 'Abcdefghijklmnopqrstuv';
    const error = new Error(`partition profile:${account}`, { cause: new Error(`/docs/profile%3A${account}/profile`) });
    const fields = JSON.stringify(errorFields(error));
    expect(fields).not.toContain(account);
    expect(fields).toContain('profile:[redacted]');
  });

  it('keeps safe error details and drops parse messages that can quote bodies', () => {
    const cosmos = Object.assign(new Error('Request rate is large'), { code: 429, substatus: 3200, retryAfterInMs: 125 });
    expect(errorFields(cosmos)).toMatchObject({
      error: 'Error', code: 429, substatus: 3200, retryAfterMs: 125, message: 'Request rate is large',
    });
    expect(errorFields(cosmos).stack).toMatch(/^at /);
    let parse: unknown;
    try { JSON.parse('{"resumeToken":"secret"'); } catch (error) { parse = error; }
    const fields = errorFields(parse);
    expect(fields.error).toBe('SyntaxError');
    expect(JSON.stringify(fields)).not.toContain('secret');
    expect(errorFields('boom')).toEqual({ error: 'string' });
    expect(errorFields(new Error('outer', { cause: new Error('inner') })).cause).toMatchObject({ message: 'inner' });
    expect(String(errorFields(new Error('x'.repeat(500))).message).length).toBeLessThan(310);
    const owner = `acct:${'a'.repeat(43)}`;
    const quoted = errorFields(Object.assign(new Error(`Request rate is large. RequestUri: /docs/solo:${owner}:keyboard`), { code: 429 }));
    expect(quoted.message).toBe('Request rate is large. RequestUri: /docs/solo:acct:[redacted]:keyboard');
    expect(JSON.stringify(quoted)).not.toContain(owner);
  });
});
