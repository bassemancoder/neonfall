import { NEXT_PREVIEW_COUNT } from './constants';
import { PIECE_TYPES, type PieceType } from './pieces';
import { cloneRng, shuffleInPlace, type Rng } from './rng';

export interface Bag {
  rng: Rng;
  queue: PieceType[];
}

/** Keeps at least one full bag beyond the preview window so `next` is always answerable. */
const MIN_QUEUE = NEXT_PREVIEW_COUNT + PIECE_TYPES.length;

function refill(bag: Bag): void {
  while (bag.queue.length < MIN_QUEUE) {
    const next = [...PIECE_TYPES];
    shuffleInPlace(bag.rng, next);
    bag.queue.push(...next);
  }
}

export function createBag(rng: Rng): Bag {
  const bag: Bag = { rng, queue: [] };
  refill(bag);
  return bag;
}

/** A bag that deals `queue` first, then fresh shuffled bags from `rng`. */
export function bagFrom(rng: Rng, queue: readonly PieceType[]): Bag {
  const bag: Bag = { rng, queue: [...queue] };
  refill(bag);
  return bag;
}

export function cloneBag(bag: Bag): Bag {
  return { rng: cloneRng(bag.rng), queue: [...bag.queue] };
}

export function drawPiece(bag: Bag): PieceType {
  const piece = bag.queue.shift() as PieceType;
  refill(bag);
  return piece;
}

export function previewPieces(bag: Bag, count = NEXT_PREVIEW_COUNT): PieceType[] {
  return bag.queue.slice(0, count);
}
