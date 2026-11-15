import { describe, expect, it } from 'vitest';

import {
  BAR_CHART_LIMIT,
  OTHER_MODELS_LABEL,
  bucketKeys,
  bucketLabel,
  buildDailySeries,
  estimateTotal,
  estimatedUsd,
  parseUsageRange,
  rangeBucket,
  rangeStart,
  rankByTokens,
  topModels,
  totalTokens,
  type DailyModelUsage,
  type ModelUsageRow,
} from './model-usage';

function row(overrides: Partial<ModelUsageRow> = {}): ModelUsageRow {
  return {
    providerId: 1,
    providerName: 'OpenCode Go',
    model: 'glm-5.3-flash',
    calls: 1,
    promptTokens: 10,
    completionTokens: 5,
    lastCallAt: new Date('2026-11-14T10:00:00Z'),
    inputUsdPerMtok: 0.15,
    outputUsdPerMtok: 0.6,
    ...overrides,
  };
}

describe('totalTokens', () => {
  it('sums both directions', () => {
    expect(totalTokens({ promptTokens: 120, completionTokens: 30 })).toBe(150);
  });
});

describe('rankByTokens', () => {
  it('orders by total tokens, then calls, then model id', () => {
    const ranked = rankByTokens([
      row({ model: 'b', promptTokens: 10, completionTokens: 10, calls: 1 }),
      row({ model: 'a', promptTokens: 30, completionTokens: 0, calls: 1 }),
      row({ model: 'c', promptTokens: 20, completionTokens: 0, calls: 9 }),
      row({ model: 'd', promptTokens: 20, completionTokens: 0, calls: 1 }),
    ]);

    // a=30 tokens; b/c/d are all 20, so calls decide c first, then id: b before d.
    expect(ranked.map((entry) => entry.model)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('does not mutate its input', () => {
    const rows = [row({ model: 'b' }), row({ model: 'a', promptTokens: 99 })];
    rankByTokens(rows);
    expect(rows.map((entry) => entry.model)).toEqual(['b', 'a']);
  });
});

describe('topModels', () => {
  it('caps the series at the limit and keeps the heaviest models', () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      row({ model: `m${index}`, promptTokens: (index + 1) * 100, completionTokens: 0 }),
    );

    const top = topModels(rows);

    expect(top).toHaveLength(4);
    expect(top).toEqual(['m5', 'm4', 'm3', 'm2']);
  });
});

describe('buildDailySeries', () => {
  const dates = ['2026-11-13', '2026-11-14', '2026-11-15'];

  function point(overrides: Partial<DailyModelUsage>): DailyModelUsage {
    return {
      date: '2026-11-14',
      model: 'glm-5.3-flash',
      promptTokens: 10,
      completionTokens: 5,
      ...overrides,
    };
  }

  it('draws a zero for a day with no calls instead of interpolating', () => {
    const rows = buildDailySeries([point({})], ['glm-5.3-flash'], dates);

    expect(rows.map((entry) => entry['glm-5.3-flash'])).toEqual([0, 15, 0]);
    expect(rows.map((entry) => entry.date)).toEqual(dates);
  });

  it('sums input and output into one series value', () => {
    const rows = buildDailySeries(
      [point({}), point({ promptTokens: 1, completionTokens: 2 })],
      ['glm-5.3-flash'],
      dates,
    );

    expect(rows[1]?.['glm-5.3-flash']).toBe(18);
  });

  it('folds models outside the series into 其他模型', () => {
    const rows = buildDailySeries(
      [point({}), point({ model: 'grok-4.7', promptTokens: 100, completionTokens: 0 })],
      ['glm-5.3-flash'],
      dates,
    );

    expect(rows[1]?.[OTHER_MODELS_LABEL]).toBe(100);
  });

  it('omits 其他模型 entirely when every model has its own series', () => {
    const rows = buildDailySeries([point({})], ['glm-5.3-flash'], dates);

    expect(rows[0]).not.toHaveProperty(OTHER_MODELS_LABEL);
  });

  it('keeps the bar chart limit below the table so the chart stays readable', () => {
    expect(BAR_CHART_LIMIT).toBeGreaterThan(0);
    expect(BAR_CHART_LIMIT).toBeLessThanOrEqual(12);
  });
});

describe('estimatedUsd', () => {
  it('prices both directions per million tokens', () => {
    // 2M input at $0.15/Mtok + 1M output at $0.60/Mtok.
    expect(
      estimatedUsd({
        promptTokens: 2_000_000,
        completionTokens: 1_000_000,
        inputUsdPerMtok: 0.15,
        outputUsdPerMtok: 0.6,
      }),
    ).toBeCloseTo(0.9, 10);
  });

  it('reports unknown when the provider published no price', () => {
    expect(
      estimatedUsd({
        promptTokens: 1_000,
        completionTokens: 1_000,
        inputUsdPerMtok: null,
        outputUsdPerMtok: null,
      }),
    ).toBeNull();
    // One direction missing is also unknown: half a price cannot price a call.
    expect(
      estimatedUsd({
        promptTokens: 1_000,
        completionTokens: 1_000,
        inputUsdPerMtok: 1,
        outputUsdPerMtok: null,
      }),
    ).toBeNull();
  });

  it('costs a published free tier at zero, not unknown', () => {
    expect(
      estimatedUsd({
        promptTokens: 5_000_000,
        completionTokens: 5_000_000,
        inputUsdPerMtok: 0,
        outputUsdPerMtok: 0,
      }),
    ).toBe(0);
  });
});

describe('estimateTotal', () => {
  it('sums the priced rows and reports what it could not price', () => {
    const rows = [
      row({ model: 'priced', promptTokens: 1_000_000, completionTokens: 0 }),
      row({
        model: 'unpriced',
        promptTokens: 4_000,
        completionTokens: 1_000,
        inputUsdPerMtok: null,
        outputUsdPerMtok: null,
      }),
      row({ model: 'free', promptTokens: 10, completionTokens: 10, inputUsdPerMtok: 0, outputUsdPerMtok: 0 }),
    ];

    const estimate = estimateTotal(rows);

    expect(estimate.usd).toBeCloseTo(0.15, 10);
    expect(estimate.pricedModels).toBe(2);
    expect(estimate.unpricedModels).toBe(1);
    expect(estimate.unpricedTokens).toBe(5_000);
  });
});

describe('parseUsageRange', () => {
  it('accepts the four tabs', () => {
    expect(parseUsageRange('all')).toBe('all');
    expect(parseUsageRange('today')).toBe('today');
    expect(parseUsageRange('week')).toBe('week');
    expect(parseUsageRange('month')).toBe('month');
  });

  it('falls back to the month for anything else', () => {
    expect(parseUsageRange(undefined)).toBe('month');
    expect(parseUsageRange('')).toBe('month');
    expect(parseUsageRange('year')).toBe('month');
    expect(parseUsageRange('ALL')).toBe('month');
  });
});

describe('rangeStart', () => {
  // Local Nov 15 2026 is a Sunday, so the ISO week began on Monday Nov 9.
  const now = new Date(2026, 10, 15, 14, 30, 0);

  it('starts today at local midnight', () => {
    expect(rangeStart('today', now)).toEqual(new Date(2026, 10, 15, 0, 0, 0, 0));
  });

  it('starts the week on Monday, not on the current day', () => {
    expect(rangeStart('week', now)).toEqual(new Date(2026, 10, 9, 0, 0, 0, 0));
  });

  it('starts the month on the first day', () => {
    expect(rangeStart('month', now)).toEqual(new Date(2026, 10, 1, 0, 0, 0, 0));
  });

  it('has no lower bound for 全部', () => {
    expect(rangeStart('all', now)).toBeNull();
  });
});

describe('rangeBucket', () => {
  it('buckets 今日 by hour, because one day has a single daily point', () => {
    expect(rangeBucket('today')).toBe('hour');
  });

  it('buckets the wider ranges by day', () => {
    expect(rangeBucket('week')).toBe('day');
    expect(rangeBucket('month')).toBe('day');
    expect(rangeBucket('all')).toBe('day');
  });
});

describe('bucketKeys', () => {
  const now = new Date(2026, 10, 15, 14, 30, 0);

  it('lists every hour of today, in order, with no gaps', () => {
    const keys = bucketKeys('today', now);

    expect(keys).toHaveLength(24);
    expect(keys[0]).toBe('2026-11-15 00:00');
    expect(keys.at(-1)).toBe('2026-11-15 23:00');
    expect(new Set(keys).size).toBe(24);
  });

  it('lists the seven days of this week from Monday', () => {
    const keys = bucketKeys('week', now);

    expect(keys).toEqual([
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-14',
      '2026-11-15',
    ]);
  });

  it('lists this month up to today, not the whole month', () => {
    const keys = bucketKeys('month', now);

    expect(keys).toHaveLength(15);
    expect(keys[0]).toBe('2026-11-01');
    expect(keys.at(-1)).toBe('2026-11-15');
  });

  it('starts 全部 at the earliest stored day and ends today', () => {
    const keys = bucketKeys('all', now, '2026-11-12');

    expect(keys).toEqual(['2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']);
  });

  it('returns nothing for 全部 when there is no stored day', () => {
    expect(bucketKeys('all', now)).toEqual([]);
  });
});

describe('bucketLabel', () => {
  it('shows the hour for an hourly bucket', () => {
    expect(bucketLabel('today', '2026-11-15 09:00')).toBe('09:00');
  });

  it('shows month-day for a daily bucket', () => {
    expect(bucketLabel('month', '2026-11-05')).toBe('11-05');
  });
});
