import { asc, desc } from 'drizzle-orm';

import { db, sql } from '@/lib/db/client';
import { providerUsage, providers } from '@/lib/db/schema';

import type { ProviderUsageSummary, Result } from './types';

/** SQLSTATE only: postgres.js errors also carry query text and parameters. */
function storageFailure<T>(action: string, error: unknown): Result<T> {
  const state = (error as { code?: unknown } | null)?.code;
  const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
  return { ok: false, code: 'STORAGE_FAILED', message: `${action}失败${detail}` };
}

function emptySummary(providerId: number): ProviderUsageSummary {
  return {
    providerId,
    fiveHourRequests: 0,
    weeklyRequests: 0,
    monthlyRequests: 0,
    monthlyPromptTokens: 0,
    monthlyCompletionTokens: 0,
    monthlyEstimatedUsd: null,
    monthlyUnpricedCalls: 0,
  };
}

type MonthlyRow = {
  provider_id: number;
  requests: number;
  prompt_tokens: string;
  completion_tokens: string;
  estimated_usd: string;
  unpriced_calls: number;
};

/**
 * The whole month per provider, straight from the per-call ledger: requests,
 * tokens and the estimated spend.
 *
 * The month is read from one source on purpose. `provider_usage` holds a
 * counter that the recorder bumps per call, while the price lives on
 * `provider_models`; reading requests from one and cost from the other lets a
 * panel say "0 次" next to a non-zero estimate. Both numbers now come from the
 * same `api_calls` rows, so they can never disagree.
 *
 * Estimated, not billed: it applies each model's *current* published list price
 * to the tokens actually recorded, so a mid-month price change applies to the
 * whole month and cache discounts are ignored. Calls whose model has no
 * published price are counted separately (`unpriced_calls`) instead of being
 * priced at 0 — a `numeric` sum would otherwise report a paid model as free.
 */
async function readMonthlyLedger(windowStart: Date): Promise<MonthlyRow[]> {
  return sql<MonthlyRow[]>`
    select c.provider_id,
           count(*)::int as requests,
           coalesce(sum(c.prompt_tokens), 0)::bigint::text as prompt_tokens,
           coalesce(sum(c.completion_tokens), 0)::bigint::text as completion_tokens,
           coalesce(sum(
             case
               when m.input_usd_per_mtok is null or m.output_usd_per_mtok is null then 0
               else c.prompt_tokens::numeric * m.input_usd_per_mtok / 1000000
                  + c.completion_tokens::numeric * m.output_usd_per_mtok / 1000000
             end
           ), 0)::text as estimated_usd,
           count(*) filter (
             where m.input_usd_per_mtok is null or m.output_usd_per_mtok is null
           )::int as unpriced_calls
    from api_calls c
    left join provider_models m
      on m.provider_id = c.provider_id and m.model_id = c.model
    where c.provider_id is not null
      and c.created_at >= ${windowStart.toISOString()}
    group by c.provider_id
  `;
}

/**
 * The newest counter per provider/window. `provider_usage` is an append-only
 * ledger of windows, so summing every row would count old windows as current;
 * the latest `window_start` is the rolling figure the quota guard reads.
 * Providers without any row are returned with zeros, never omitted.
 */
export async function getProviderUsage(now: Date = new Date()): Promise<Result<ProviderUsageSummary[]>> {
  const monthStart = new Date(now);
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);

  try {
    const [providerRows, usageRows, monthlyRows] = await Promise.all([
      db.select({ id: providers.id }).from(providers).orderBy(asc(providers.id)),
      db
        .select({
          providerId: providerUsage.providerId,
          window: providerUsage.window,
          windowStart: providerUsage.windowStart,
          requests: providerUsage.requests,
          promptTokens: providerUsage.promptTokens,
          completionTokens: providerUsage.completionTokens,
          allowanceUsd: providerUsage.allowanceUsd,
        })
        .from(providerUsage)
        .orderBy(desc(providerUsage.windowStart)),
      readMonthlyLedger(monthStart),
    ]);

    const summaries = new Map<number, ProviderUsageSummary>();
    for (const provider of providerRows) {
      summaries.set(provider.id, emptySummary(provider.id));
    }

    // Rows arrive newest-first, so the first row seen for a window wins.
    const seen = new Set<string>();
    for (const row of usageRows) {
      const key = `${row.providerId}:${row.window}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const summary = summaries.get(row.providerId) ?? emptySummary(row.providerId);
      switch (row.window) {
        case '5h':
          summary.fiveHourRequests = row.requests;
          break;
        case 'weekly':
          summary.weeklyRequests = row.requests;
          break;
        // The month is filled from the ledger below, so it can carry the
        // estimated spend computed against the same rows.
        default:
          // `day` is a valid column value but has no bar in the settings panel.
          break;
      }
      summaries.set(row.providerId, summary);
    }

    for (const row of monthlyRows) {
      const summary = summaries.get(row.provider_id);
      if (summary === undefined) continue;
      const estimated = Number(row.estimated_usd);
      summary.monthlyRequests = row.requests;
      summary.monthlyPromptTokens = Number(row.prompt_tokens);
      summary.monthlyCompletionTokens = Number(row.completion_tokens);
      summary.monthlyUnpricedCalls = row.unpriced_calls;
      // Every call unpriced -> unknown, not $0.
      summary.monthlyEstimatedUsd =
        row.unpriced_calls > 0 && row.unpriced_calls === row.requests
          ? null
          : Number.isFinite(estimated)
            ? estimated
            : null;
    }

    return { ok: true, value: [...summaries.values()] };
  } catch (error) {
    return storageFailure('读取 provider 用量', error);
  }
}
