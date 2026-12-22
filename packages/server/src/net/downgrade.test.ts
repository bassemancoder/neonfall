import { describe, expect, it, vi } from 'vitest';
import { MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, type ServerMessage } from '@neonfall/core/net';
import { createDowngradeServerMessage } from './downgrade';

describe('server message downgrade', () => {
  it('applies each target-version transform from newest to oldest', () => {
    const calls: number[] = [];
    const previousVersion = NETWORK_PROTOCOL_VERSION - 1;
    const olderVersion = previousVersion - 1;
    const registry = new Map<number, (message: ServerMessage) => ServerMessage>([
      [previousVersion, (message) => {
        calls.push(previousVersion);
        return message.type === 'joined'
          ? { ...message, room: { ...message.room, name: `Protocol ${previousVersion} room` } }
          : message;
      }],
      [olderVersion, (message) => {
        calls.push(olderVersion);
        if (message.type !== 'joined') return message;
        return { ...message, room: { ...message.room, name: `Protocol ${olderVersion} room` } };
      }],
    ]);
    const downgrade = createDowngradeServerMessage(NETWORK_PROTOCOL_VERSION, registry);
    const message = {
      type: 'joined', protocolVersion: NETWORK_PROTOCOL_VERSION, serverProtocolVersion: NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      playerId: 'p1', resumeToken: 'token', resumeGeneration: 0,
      room: {} as never,
    } satisfies ServerMessage;

    const current = downgrade(message, NETWORK_PROTOCOL_VERSION);
    const previous = downgrade(message, previousVersion);
    const older = downgrade(message, olderVersion);

    expect(current).toBe(message);
    expect(previous).toMatchObject({ serverProtocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      room: { name: `Protocol ${previousVersion} room` } });
    expect(older).toMatchObject({ serverProtocolVersion: NETWORK_PROTOCOL_VERSION, minProtocolVersion: MIN_NETWORK_PROTOCOL_VERSION,
      room: { name: `Protocol ${olderVersion} room` } });
    expect(calls).toEqual([previousVersion, previousVersion, olderVersion]);
    expect(message.serverProtocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
  });

  it('uses identity behavior with an empty registry', () => {
    const message = { type: 'error', code: 'badRequest', message: 'bad request' } satisfies ServerMessage;
    const transform = vi.fn((value: ServerMessage) => value);
    const downgrade = createDowngradeServerMessage(NETWORK_PROTOCOL_VERSION, new Map());

    expect(downgrade(message, MIN_NETWORK_PROTOCOL_VERSION)).toBe(message);
    expect(transform).not.toHaveBeenCalled();
  });
});