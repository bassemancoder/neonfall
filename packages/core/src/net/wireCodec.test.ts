import { describe, expect, it } from 'vitest';
import { decodeWireFrame, decodeWireText, encodeWireText } from './wireCodec';

describe('room wire codec', () => {
  it('round trips UTF-8 JSON and hides it from a text view', () => {
    const text = JSON.stringify({ type: 'join', nickname: 'Zoë 東京', cells: 'A'.repeat(600) });
    const frame = encodeWireText(text);
    expect(decodeWireText(frame)).toBe(text);
    expect(frame.byteLength).toBeLessThan(text.length / 4);
    expect(new TextDecoder().decode(frame)).not.toContain('nickname');
  });

  it.each([256 * 1024 - 1, 256 * 1024, 256 * 1024 + 1, 1_000_000])('decodes %i bytes exactly, past the reused buffer too', (length) => {
    const text = Array.from({ length }, (_, index) => String.fromCharCode(97 + (index * 7919) % 26)).join('');
    expect(decodeWireText(encodeWireText(text))).toBe(text);
    expect(decodeWireText(encodeWireText('{"short":true}'))).toBe('{"short":true}');
  });

  it('decodes only binary browser frames', () => {
    const frame = encodeWireText('{"type":"ping","id":1}');
    expect(decodeWireFrame(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength))).toBe('{"type":"ping","id":1}');
    expect(() => decodeWireFrame('{"type":"ping","id":1}')).toThrow(TypeError);
    expect(() => decodeWireFrame(new Uint8Array([0xff, 0xff, 0xff]).buffer)).toThrow();
  });
});
