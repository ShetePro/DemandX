import type { ZodType } from 'zod';

import type { ProviderKind, Result } from './types';

/** Which fallback chain a call runs on. Mirrors `llm_chains.profile`. */
export type Profile = 'bulk' | 'quality';

export type Prompt = { system: string; user: string };

/** How one call walks the chains. */
export type CallOptions = {
  profile: Profile;
  /**
   * Tried only after every item in `profile` failed. Pipeline stages set this
   * so a slow quality model degrades to the fast chain instead of failing the
   * whole run.
   */
  fallbackProfile?: Profile;
  /** Per-attempt timeout; defaults to the adapter's 120s. */
  timeoutMs?: number;
  /** Aborting cancels the in-flight provider request and stops the chain. */
  signal?: AbortSignal;
  /**
   * Epoch ms by which this call must be finished. The chain splits what is left
   * evenly across the items it has not tried yet, so a slow first model still
   * leaves room for its fallbacks — unlike `signal`, which cancels everything.
   */
  deadlineAt?: number;
  /**
   * Race the chain instead of walking it: every item starts at once and the
   * first usable answer wins. For interactive, latency-bound calls (the radar
   * plan) this is the difference between "three dead providers each burn a
   * slice" and "whichever provider is healthy answers now". Failures are still
   * reported per item when nothing works.
   */
  race?: boolean;
  /** Stop after this many chain items (per-angle calls use one model only). */
  maxItems?: number;
  /**
   * Hard ceiling on generated tokens. Set where the JSON schema already bounds
   * the answer: an unbounded model that rambles past its contract is billed for
   * text the caller throws away.
   */
  maxOutputTokens?: number;
  /** Attributed to the run that paid for this call, when there is one. */
  usageContext?: UsageContext;
};

/**
 * Which run a call belongs to. Pipeline stages pass theirs so the per-call
 * ledger can answer "what did this run cost and which model answered it" —
 * without it every row is unattributed (measured: 580/580 rows had no run).
 */
export type UsageContext = { runId?: number | null };

/** Token counts as reported by the provider; 0 when it reports nothing. */
export type Usage = { in: number; out: number };

/** One resolved `llm_chains` row, joined with its provider. Never carries a key. */
export type ChainItem = {
  providerId: number;
  providerName: string;
  kind: ProviderKind;
  baseUrl: string;
  modelId: string;
  /** Operator-configured extra request headers; adapters send them first. */
  headers: Record<string, string>;
};

/**
 * The only LLM surface upper layers see. Pipeline and chat code never imports a
 * provider adapter or knows which provider answered — `used` is for logging and
 * the settings UI, not for branching.
 */
export interface LlmPort {
  structured<T>(
    schema: ZodType<T>,
    prompt: Prompt,
    o: CallOptions,
  ): Promise<Result<{ data: T; used: ChainItem; usage: Usage }>>;

  text(
    prompt: Prompt,
    o: CallOptions,
  ): Promise<Result<{ text: string; used: ChainItem; usage: Usage }>>;
}
