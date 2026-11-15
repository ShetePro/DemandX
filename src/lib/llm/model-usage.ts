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

/** Ranges the usage page offers, narrowest last. */
export const USAGE_RANGES = ['all', 'today', 'week', 'month'] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];

/** Tab copy; one word each, so the row reads as a filter rather than a menu. */
export const USAGE_RANGE_LABELS: Readonly<Record<UsageRange, string>> = {
  all: '全部',
  today: '今日',
  week: '本周',
  month: '本月',
};

/** Default range: the month matches the quota window the page also shows. */
export const DEFAULT_USAGE_RANGE: UsageRange = 'month';

/**
 * Read `?range=` from the URL. Anything unrecognised falls back to the default
 * instead of erroring: a hand-edited or stale link must still render a page.
 */
export function parseUsageRange(value: string | string[] | undefined): UsageRange {
  const raw = Array.isArray(value) ? value[0] : value;
  return USAGE_RANGES.find((range) => range === raw) ?? DEFAULT_USAGE_RANGE;
}

/**
 * Start of the range in local time, or `null` for 全部 (no lower bound).
 *
 * Local, not UTC, because the axis labels are local: a call at 00:30 belongs to
 * 今日 for the operator, even though it is the previous day in UTC.
 */
export function rangeStart(range: UsageRange, now: Date = new Date()): Date | null {
  switch (range) {
    case 'today':
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    case 'week': {
      // Monday-based, matching the ISO week the quota guard already uses.
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const daysSinceMonday = (day.getDay() + 6) % 7;
      day.setDate(day.getDate() - daysSinceMonday);
      return day;
    }
    case 'month':
      return new Date(now.getFullYear(), now.getMonth(), 1);
    case 'all':
      return null;
  }
}

/** `hour` for 今日, `day` for the rest: a one-day window needs finer buckets. */
export type UsageBucket = 'hour' | 'day';

export function rangeBucket(range: UsageRange): UsageBucket {
  return range === 'today' ? 'hour' : 'day';
}

/** Local `YYYY-MM-DD`, from the app formatter so labels match every other date. */
function dayKey(date: Date): string {
  return formatDate(date);
}

/** Local `YYYY-MM-DD HH:00`; the hour bucket needed to see intraday spikes. */
function hourKey(date: Date): string {
  return `${formatDate(date)} ${String(date.getHours()).padStart(2, '0')}:00`;
}

/**
 * Every bucket of the range, oldest first, with no gaps — the chart draws a zero
 * for a bucket with no call rather than interpolating across it.
 *
 * 全部 has no natural start, so the caller supplies the earliest stored day
 * (`oldest`); without one there is nothing to plot and the list is empty.
 * 本月 stops at today: plotting the remaining days of the month as zero would
 * read as a collapse in usage rather than as a month still in progress.
 */
export function bucketKeys(range: UsageRange, now: Date = new Date(), oldest?: string): string[] {
  const keys: string[] = [];
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (range === 'today') {
    for (let hour = 0; hour < 24; hour += 1) {
      const at = new Date(today);
      at.setHours(hour);
      keys.push(hourKey(at));
    }
    return keys;
  }

  let cursor: Date;
  if (range === 'all') {
    const [year, month, day] = (oldest ?? '').split('-').map(Number);
    if (year === undefined || month === undefined || day === undefined) return [];
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return [];
    cursor = new Date(year, month - 1, day);
    // A stored day in the future (clock skew) would otherwise loop forever.
    if (cursor > today) return [];
  } else {
    const start = rangeStart(range, now);
    cursor = start === null ? today : new Date(start);
  }

  while (cursor <= today) {
    keys.push(dayKey(cursor));
    const next = new Date(cursor);
    next.setDate(next.getDate() + 1);
    cursor = next;
  }
  return keys;
}

/** Axis label for one bucket: the hour within 今日, month-day otherwise. */
export function bucketLabel(range: UsageRange, key: string): string {
  return rangeBucket(range) === 'hour' ? key.slice(11) : key.slice(5);
}

/** One model on one bucket (local day, or hour within 今日). */
export interface DailyModelUsage {
  /** Local `YYYY-MM-DD`, or `YYYY-MM-DD HH:00` for an hourly bucket. */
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
