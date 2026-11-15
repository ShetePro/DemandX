import { describe, expect, it } from 'vitest';

import { createScanBudget, remainingMs } from './budget';

const START = 1_000_000;

describe('createScanBudget', () => {
  it('spends a fixed wall-clock allowance from the moment the scan starts', () => {
    const budget = createScanBudget(60_000, START);

    expect(remainingMs(budget, START)).toBe(60_000);
    expect(remainingMs(budget, START + 45_000)).toBe(15_000);
  });

  it('never reports a negative allowance', () => {
    const budget = createScanBudget(500, START);

    expect(remainingMs(budget, START + 10_000)).toBe(0);
  });

  it('caps one phase at what is left, so no single step eats the rest', () => {
    const budget = createScanBudget(60_000, START);

    // 10s in, a step that may take half the allowance gets 25s, not 60s.
    expect(budget.slice(START + 10_000, { share: 0.5 })).toBe(25_000);
  });

  it('never grants more than the phase’s own ceiling', () => {
    const budget = createScanBudget(600_000, START);

    expect(budget.slice(START, { share: 0.5, ceilingMs: 30_000 })).toBe(30_000);
  });

  it('reports zero once the deadline passed, so callers skip work', () => {
    const budget = createScanBudget(1_000, START);

    expect(budget.expired(START + 1_000)).toBe(true);
    expect(budget.slice(START + 1_000, { share: 0.5 })).toBe(0);
  });
});
