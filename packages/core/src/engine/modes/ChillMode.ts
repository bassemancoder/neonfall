import { BaseGameMode } from './GameMode';

export const MIN_CHILL_LEVEL = 1;
export const MAX_CHILL_LEVEL = 20;
export const DEFAULT_CHILL_LEVEL = 1;

export function isChillLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= MIN_CHILL_LEVEL && value <= MAX_CHILL_LEVEL;
}

export class ChillMode extends BaseGameMode {
  readonly id = 'chill';
  readonly name = 'Chill';
  override readonly startLevel: number;

  constructor(level = DEFAULT_CHILL_LEVEL) {
    super();
    if (!isChillLevel(level)) throw new Error('Chill level must be an integer from 1 to 20');
    this.startLevel = level;
  }
}