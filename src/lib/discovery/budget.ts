/**
 * One wall-clock allowance for a whole scan.
 *
 * The phases used to carry independent budgets — 30s for the plan, 260s for the
 * model, 120s per angle, plus per-request search timeouts — so a slow provider
 * could spend every one of them in turn and leave the operator watching a
 * spinner for many minutes before the first useful phase. A shared deadline
 * makes the total an invariant instead of a sum of ceilings: every step asks
 * what is left and gets a slice of that, never its own full budget.
 */
export interface ScanBudget {
  /** Epoch ms at which the scan must stop starting new work. */
  readonly deadlineAt: number;
  /**
   * Time to grant one step: the smaller of `ceilingMs` and `share` of what is
   * left. `0` means the deadline passed and the caller must not start.
   */
  slice(
    now: number,
    options: { share: number; ceilingMs?: number },
  ): number;
  /** True once no new work may start. */
  expired(now: number): boolean;
}

/**
 * @param totalMs what the whole scan may take
 * @param startedAt when it began (injected so tests pin the clock)
 */
export function createScanBudget(totalMs: number, startedAt: number = Date.now()): ScanBudget {
  const deadlineAt = startedAt + Math.max(0, totalMs);
  const budget: ScanBudget = {
    deadlineAt,
    slice(now, { share, ceilingMs }) {
      const left = remainingMs(budget, now);
      if (left <= 0) return 0;
      const granted = Math.floor(left * Math.min(Math.max(share, 0), 1));
      if (ceilingMs === undefined) return granted;
      return Math.max(0, Math.min(granted, ceilingMs));
    },
    expired(now) {
      return now >= deadlineAt;
    },
  };
  return budget;
}

/** Milliseconds left, floored at zero. */
export function remainingMs(budget: ScanBudget, now: number = Date.now()): number {
  return Math.max(0, budget.deadlineAt - now);
}
