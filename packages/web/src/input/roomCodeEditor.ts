import { normalizeRoomCode, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '@neonfall/core/net';

export interface CodeEdit {
  value: string;
  cursor: number;
}

export function beginCodeEdit(value: string): CodeEdit {
  const normalized = normalizeRoomCode(value);
  return {
    value: Array.from({ length: ROOM_CODE_LENGTH }, (_, index) =>
      normalized[index] && ROOM_CODE_ALPHABET.includes(normalized[index])
        ? normalized[index]
        : ROOM_CODE_ALPHABET[0],
    ).join(''),
    cursor: 0,
  };
}

export function editCode(edit: CodeEdit, direction: 'up' | 'down' | 'left' | 'right'): CodeEdit {
  if (direction === 'left' || direction === 'right') {
    return {
      ...edit,
      cursor: Math.max(
        0,
        Math.min(ROOM_CODE_LENGTH - 1, edit.cursor + (direction === 'left' ? -1 : 1)),
      ),
    };
  }
  const index = ROOM_CODE_ALPHABET.indexOf(edit.value[edit.cursor]);
  const next =
    (index + (direction === 'up' ? 1 : -1) + ROOM_CODE_ALPHABET.length) % ROOM_CODE_ALPHABET.length;
  return {
    ...edit,
    value:
      edit.value.slice(0, edit.cursor) +
      ROOM_CODE_ALPHABET[next] +
      edit.value.slice(edit.cursor + 1),
  };
}
