import { describe, expect, it } from 'vitest';

import {
  BAR_CHART_LIMIT,
  OTHER_MODELS_LABEL,
  buildDailySeries,
  estimateTotal,
  estimatedUsd,
  rankByTokens,
  recentDates,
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

describe('recentDates', () => {
  it('lists the window oldest first, ending today, with no gaps', () => {
    const dates = recentDates(3, new Date('2026-11-15T12:00:00Z'));

    expect(dates).toHaveLength(3);
    expect(dates.at(-1)).toBe('2026-11-15');
    expect(new Set(dates).size).toBe(3);
    expect(dates[0]! < dates[1]!).toBe(true);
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
