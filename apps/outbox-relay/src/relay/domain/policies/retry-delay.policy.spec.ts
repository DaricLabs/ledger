import { retryDelayMs, type IRetrySettings } from './retry-delay.policy.js';

const settings: IRetrySettings = { baseDelayMs: 1_000, maxDelayMs: 30_000 };
const lowest = () => 0;
const highest = () => 0.999_999;

describe('retryDelayMs', () => {
  it.each([
    [1, 1_000],
    [2, 2_000],
    [3, 4_000],
    [4, 8_000],
    [5, 16_000],
  ])('doubles the ceiling with each failure (failure %i: ceiling %i ms)', (attempts, ceiling) => {
    expect(retryDelayMs(attempts, settings, lowest)).toBe(ceiling / 2);
    expect(retryDelayMs(attempts, settings, highest)).toBe(ceiling);
  });

  it('never waits more than the maximum, however many times it failed', () => {
    for (const attempts of [6, 7, 20, 1_000, Number.MAX_SAFE_INTEGER]) {
      expect(retryDelayMs(attempts, settings, highest)).toBe(30_000);
      expect(retryDelayMs(attempts, settings, lowest)).toBe(15_000);
    }
  });

  it('always keeps half of the wait, so the pause is real', () => {
    expect(retryDelayMs(3, settings, lowest)).toBe(2_000);
  });

  it('spreads the wait between half the ceiling and the ceiling', () => {
    expect(retryDelayMs(2, settings, () => 0.5)).toBe(1_500);
  });

  it('treats a count below 1 like the first failure', () => {
    expect(retryDelayMs(0, settings, highest)).toBe(1_000);
    expect(retryDelayMs(-5, settings, highest)).toBe(1_000);
  });

  it('is a whole number of at least 1 ms', () => {
    const tiny: IRetrySettings = { baseDelayMs: 1, maxDelayMs: 1 };

    expect(retryDelayMs(1, tiny, lowest)).toBe(1);
    expect(Number.isInteger(retryDelayMs(3, { baseDelayMs: 7, maxDelayMs: 100 }, () => 0.37))).toBe(
      true,
    );
  });

  it('uses Math.random by default, and stays inside the bounds', () => {
    for (let i = 0; i < 200; i++) {
      const delay = retryDelayMs(3, settings);

      expect(delay).toBeGreaterThanOrEqual(2_000);
      expect(delay).toBeLessThanOrEqual(4_000);
    }
  });
});
