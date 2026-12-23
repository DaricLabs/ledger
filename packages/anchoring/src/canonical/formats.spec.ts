import { isUtcTimestamp, toUtcTimestamp } from './formats.js';

describe('timestamps', () => {
  it('writes a Date in the hashed format', () => {
    const text = toUtcTimestamp(new Date('2026-03-04T05:06:07.008Z'));

    expect(text).toBe('2026-03-04T05:06:07.008000Z');
    expect(isUtcTimestamp(text)).toBe(true);
  });

  it.each([
    '2026-13-01T00:00:00.000000Z',
    '2026-02-29T00:00:00.000000Z',
    '2026-01-01T24:00:00.000000Z',
    '2026-01-01 00:00:00.000000Z',
    '+010000-01-01T00:00:00.000000Z',
  ])('refuses %s', (text) => {
    expect(isUtcTimestamp(text)).toBe(false);
  });
});
