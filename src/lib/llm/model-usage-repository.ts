import { sql } from '@/lib/db/client';
import type { Result } from '@/lib/llm/types';

import type { DailyModelUsage, ModelUsageRow } from './model-usage';

export interface ModelUsageReport {
  /** Window the numbers cover, in days. */
  days: number;
  models: ModelUsageRow[];
  daily: DailyModelUsage[];
}

/** SQLSTATE only: postgres.js errors also carry query text and parameters. */
function storageFailure<T>(action: string, error: unknown): Result<T> {
  const state = (error as { code?: unknown } | null)?.code;
  const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
  return { ok: false, code: 'STORAGE_FAILED', message: `${action}失败${detail}` };
}

/**
 * The host zone, so a "day" on the chart is the operator's day rather than UTC.
 * Both queries use the same value, which is what keeps the line chart and the
 * table describing the same window.
 */
function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** bigint sums arrive as strings through postgres.js; a token count fits a double. */
function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** A nullable `numeric` arrives as a string; keep `null` (unknown) distinct from 0. */
function asOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * `sql` templates hand timestamps back as driver strings, not `Date`. Parsing
 * here keeps the row type honest; an unreadable value becomes `null` rather than
 * an invalid Date that would render as "NaN".
 */
function asDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Per-model token accounting for the last `days`, read from the `api_calls`
 * ledger. Deliberately one row per (provider, model): the same model id can be
 * served by two providers at different prices, and merging them would hide
 * exactly the comparison the page exists for.
 */
export async function readModelUsage(days = 30, now: Date = new Date()): Promise<Result<ModelUsageReport>> {
  const window = Math.min(Math.max(Math.trunc(days), 1), 365);
  const since = new Date(now.getTime() - window * 24 * 60 * 60 * 1000);
  const timeZone = localTimeZone();

  try {
    const modelRows = await sql<
      {
        provider_id: number | null;
        provider_name: string | null;
        model: string;
        calls: number;
        prompt_tokens: string;
        completion_tokens: string;
        last_call_at: unknown;
        input_usd_per_mtok: string | null;
        output_usd_per_mtok: string | null;
      }[]
    >`
      select c.provider_id,
             p.name as provider_name,
             coalesce(c.model, '未知模型') as model,
             count(*)::int as calls,
             coalesce(sum(c.prompt_tokens), 0)::bigint as prompt_tokens,
             coalesce(sum(c.completion_tokens), 0)::bigint as completion_tokens,
             max(c.created_at) as last_call_at,
             m.input_usd_per_mtok,
             m.output_usd_per_mtok
      from api_calls c
      left join providers p on p.id = c.provider_id
      -- The price lives on the model cache row. A deleted provider or an
      -- uncached model id simply yields NULL here, which the page reports as
      -- "未知" instead of pricing the call at zero.
      left join provider_models m
        on m.provider_id = c.provider_id and m.model_id = c.model
      where c.created_at >= ${since.toISOString()}
      group by c.provider_id, p.name, coalesce(c.model, '未知模型'),
               m.input_usd_per_mtok, m.output_usd_per_mtok
      order by coalesce(sum(c.prompt_tokens + c.completion_tokens), 0) desc,
               count(*) desc,
               coalesce(c.model, '未知模型') asc
    `;

    const dailyRows = await sql<
      { date: string; model: string; prompt_tokens: string; completion_tokens: string }[]
    >`
      select to_char(c.created_at at time zone ${timeZone}, 'YYYY-MM-DD') as date,
             coalesce(c.model, '未知模型') as model,
             coalesce(sum(c.prompt_tokens), 0)::bigint as prompt_tokens,
             coalesce(sum(c.completion_tokens), 0)::bigint as completion_tokens
      from api_calls c
      where c.created_at >= ${since.toISOString()}
      group by 1, 2
      order by 1 asc
    `;

    return {
      ok: true,
      value: {
        days: window,
        models: modelRows.map((row) => ({
          providerId: row.provider_id,
          providerName: row.provider_name,
          model: row.model,
          calls: row.calls,
          promptTokens: asNumber(row.prompt_tokens),
          completionTokens: asNumber(row.completion_tokens),
          lastCallAt: asDate(row.last_call_at),
          inputUsdPerMtok: asOptionalNumber(row.input_usd_per_mtok),
          outputUsdPerMtok: asOptionalNumber(row.output_usd_per_mtok),
        })),
        daily: dailyRows.map((row) => ({
          date: row.date,
          model: row.model,
          promptTokens: asNumber(row.prompt_tokens),
          completionTokens: asNumber(row.completion_tokens),
        })),
      },
    };
  } catch (error) {
    return storageFailure('读取模型用量', error);
  }
}
