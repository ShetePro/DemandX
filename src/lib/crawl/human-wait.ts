import { setTimeout as delay } from 'node:timers/promises';

import { detectChallenge } from './challenge';
import type { HumanReason } from './port';

/** Poll cadence while waiting for a person: fast enough to feel instant. */
const POLL_INTERVAL_MS = 2_000;

function defaultSleep(ms: number): Promise<void> {
  return delay(ms);
}

export interface HumanWaitOptions {
  /** Re-reads the document; called once per poll. */
  snapshot: () => Promise<string>;
  /** Read per poll: a cleared challenge usually navigates. */
  currentUrl: () => string;
  /** Total time the operator gets, in milliseconds. `0` means do not wait. */
  timeoutMs: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called once, before the first poll, so the caller can alert the operator. */
  onWait?: (reason: HumanReason) => void;
}

export interface HumanWaitResult {
  /** `null`: the challenge is gone and the page can be read. */
  reason: HumanReason | null;
  waitedMs: number;
}

/**
 * Keeps the window open while the operator clears a challenge in it.
 *
 * This is deliberately *not* a solver: the page is never clicked, filled or
 * fingerprinted by code, and nothing is submitted. A person looks at the
 * window, does what the site asks, and the crawler notices the wall is gone
 * and resumes. Anything else would be the automated bypass the crawl policy
 * forbids.
 */
export async function waitForHumanClearance(
  expected: HumanReason,
  options: HumanWaitOptions,
): Promise<HumanWaitResult> {
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleep;

  if (options.timeoutMs <= 0) return { reason: expected, waitedMs: 0 };

  options.onWait?.(expected);

  let waitedMs = 0;
  while (waitedMs < options.timeoutMs) {
    await sleep(intervalMs);
    waitedMs += intervalMs;

    let html: string;
    try {
      html = await options.snapshot();
    } catch {
      // A navigating page throws; the next poll re-reads it.
      continue;
    }
    const now = detectChallenge(html, options.currentUrl());
    if (now === null) return { reason: null, waitedMs };
    // A different wall (login after a captcha, say) is a fresh decision: stop
    // waiting here and let the caller report it.
    if (now !== expected) return { reason: now, waitedMs };
  }

  return { reason: expected, waitedMs };
}
