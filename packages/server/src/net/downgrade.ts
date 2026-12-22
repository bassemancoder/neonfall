import { NETWORK_PROTOCOL_VERSION, type ServerMessage } from '@neonfall/core/net';

export type ServerMessageDowngrade = (message: ServerMessage, version: number) => ServerMessage;
export type DowngradeRegistry = ReadonlyMap<number, (message: ServerMessage) => ServerMessage>;

export function createDowngradeServerMessage(
  currentVersion: number,
  registry: DowngradeRegistry,
): ServerMessageDowngrade {
  return (message, version) => {
    let adapted = message;
    for (let targetVersion = currentVersion - 1; targetVersion >= version; targetVersion--) {
      const transform = registry.get(targetVersion);
      if (transform) adapted = transform(adapted);
    }
    return adapted;
  };
}

export const downgradeServerMessage = createDowngradeServerMessage(NETWORK_PROTOCOL_VERSION, new Map());