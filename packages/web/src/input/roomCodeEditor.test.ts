import { expect, it } from 'vitest';
import { isRoomCode, ROOM_CODE_ALPHABET } from '@neonfall/core/net';
import { beginCodeEdit, editCode } from './roomCodeEditor';

it('normalizes existing text and initializes all six positions', () => {
  expect(beginCodeEdit(' b-c0 ').value).toBe('BCAAAA');
  expect(isRoomCode(beginCodeEdit('').value)).toBe(true);
});

it('cycles exactly the generator alphabet and bounds cursor movement', () => {
  let state = beginCodeEdit('');
  expect(editCode(state, 'left').cursor).toBe(0);
  for (const character of ROOM_CODE_ALPHABET) {
    expect(state.value[0]).toBe(character);
    state = editCode(state, 'up');
  }
  expect(state.value).toBe('AAAAAA');
  expect(editCode(state, 'down').value).toBe('9AAAAA');
  for (let index = 0; index < 9; index++) state = editCode(state, 'right');
  expect(state.cursor).toBe(5);
  expect(editCode(state, 'up').value).toBe('AAAAAB');
});
