import { formatDate } from '@/lib/utils/format';

/** One model's activity inside the report window. */
export interface ModelUsageRow {
  providerId: number | null;
  providerName: string | null;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  /** `null` only for a row whose timestamp could not be read. */
  lastCallAt: Date | null;
  /** List price from `provider_models`, USD per million tokens; `null` unknown. */
  inputUsdPerMtok: number | null;
  outputUsdPerMtok: number | null;
}

/** Price pair a cost estimate needs; both sides must be published. */
export type PricedTokens = Pick<ModelUsageRow, 'promptTokens' | 'completionTokens'> & {
  inputUsdPerMtok: number | null;
  outputUsdPerMtok: number | null;
};

/**
 * Estimated USD for one model's tokens, from the price the provider publishes
 * per million tokens. `null` — never `0` — when either direction is unpriced: a
 * half price cannot price a call, and guessing zero would report a paid model as
 * free. A published zero stays zero.
 *
 * This is an estimate by construction: it applies today's list price to the
 * whole window, ignores cache tiers and any discount the provider actually
 * applied, so it can only be shown labelled as such.
 */
export function estimatedUsd(row: PricedTokens): number | null {
  const { inputUsdPerMtok, outputUsdPerMtok } = row;
  if (inputUsdPerMtok === null || outputUsdPerMtok === null) return null;
  return (row.promptTokens / 1_000_000) * inputUsdPerMtok +
    (row.completionTokens / 1_000_000) * outputUsdPerMtok;
}

export interface UsageEstimate {
  /** Sum over the models whose price is known. */
  usd: number;
  pricedModels: number;
  unpricedModels: number;
  /** Tokens whose cost is not in `usd`, so the total can say what it omits. */
  unpricedTokens: number;
}

/**
 * Window total plus its own coverage. The page must be able to say "N 个模型
 * 没有价格" rather than presenting a partial sum as the bill.
 */
export function estimateTotal(rows: readonly ModelUsageRow[]): UsageEstimate {
  let usd = 0;
  let pricedModels = 0;
  let unpricedModels = 0;
  let unpricedTokens = 0;

  for (const row of rows) {
    const cost = estimatedUsd(row);
    if (cost === null) {
      unpricedModels += 1;
      unpricedTokens += totalTokens(row);
      continue;
    }
    usd += cost;
    pricedModels += 1;
  }

  return { usd, pricedModels, unpricedModels, unpricedTokens };
}

/** One model on one local day; the line chart's raw input. */
export interface DailyModelUsage {
  /** Local `YYYY-MM-DD`. */
  date: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

/** Models past the chart limit are summed into this series. */
export const OTHER_MODELS_LABEL = '其他模型';

/**
 * How many models get their own line. The palette has four series colours and
 * `其他模型` takes the neutral one, so a fifth model would need a borrowed hue.
 */
export const CHART_MODEL_LIMIT = 4;

/** One line-chart row: the x value plus one numeric column per series. */
export type DailySeriesRow = Record<string, string | number> & { date: string };

/** Prompt + completion: what the table sorts by and the share is computed from. */
export function totalTokens(row: Pick<ModelUsageRow, 'promptTokens' | 'completionTokens'>): number {
  return row.promptTokens + row.completionTokens;
}

/**
 * The local dates of the report window, oldest first. Uses the app's own
 * formatter, so an axis label reads the same as every other date on screen.
 */
export function recentDates(days: number, now: Date = new Date()): string[] {
  const dates: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(now);
    day.setDate(day.getDate() - offset);
    dates.push(formatDate(day));
  }
  return dates;
}

/**
 * Highest token volume first, ties by call count then id, so unchanged data
 * never reshuffles a legend or a bar order between renders.
 */
export function rankByTokens(rows: readonly ModelUsageRow[]): ModelUsageRow[] {
  return [...rows].sort(
    (left, right) =>
      totalTokens(right) - totalTokens(left) ||
      right.calls - left.calls ||
      left.model.localeCompare(right.model),
  );
}

/** The models worth their own chart line. */
export function topModels(rows: readonly ModelUsageRow[], limit = CHART_MODEL_LIMIT): string[] {
  return rankByTokens(rows)
    .slice(0, limit)
    .map((row) => row.model);
}

/** How many bars the bar chart draws before the rest are only in the table. */
export const BAR_CHART_LIMIT = 10;

/**
 * Pivot the daily rows into recharts rows: one row per date in the window and
 * one column per series. A day with no calls is 0, not missing, so the line
 * shows the real gap instead of interpolating across it.
 */
export function buildDailySeries(
  daily: readonly DailyModelUsage[],
  series: readonly string[],
  dates: readonly string[],
): DailySeriesRow[] {
  const named = new Set(series);
  const hasOther = daily.some((point) => !named.has(point.model));
  const byDate = new Map<string, Map<string, number>>();

  for (const point of daily) {
    const key = named.has(point.model) ? point.model : OTHER_MODELS_LABEL;
    const bucket = byDate.get(point.date) ?? new Map<string, number>();
    bucket.set(key, (bucket.get(key) ?? 0) + point.promptTokens + point.completionTokens);
    byDate.set(point.date, bucket);
  }

  return dates.map((date) => {
    const bucket = byDate.get(date);
    const row: DailySeriesRow = { date };
    for (const name of series) row[name] = bucket?.get(name) ?? 0;
    if (hasOther) row[OTHER_MODELS_LABEL] = bucket?.get(OTHER_MODELS_LABEL) ?? 0;
    return row;
  });
}
