import { retryDelayMs } from './retry-delay.policy.js';

const settings = { baseDelayMs: 1_000, maxDelayMs: 8_000 };

describe('retryDelayMs', () => {
  it.each([
    [1, 500, 1_000],
    [2, 1_000, 2_000],
    [4, 4_000, 8_000],
    [5, 4_000, 8_000],
    [10_000, 4_000, 8_000],
  ])('after %i failures waits between %i and %i ms', (attempts, min, max) => {
    expect(retryDelayMs(attempts, settings, () => 0)).toBe(min);
    expect(retryDelayMs(attempts, settings, () => 0.999_999)).toBe(max);
  });
});
