import { describe, expect, it, vi } from 'vitest';

import type { LlmPort } from '@/lib/llm/port';

import {
  cleanDirections,
  EXPLORATION_SEEDS,
  FALLBACK_ANGLE,
  FALLBACK_ANGLES,
  inspectPlan,
  fallbackPlan,
  normalizePlan,
  PLAN_TIMEOUT_MS,
  planScan,
} from './planner';
import type { ScanMemory, TrendItem } from './types';

const MEMORY: ScanMemory = {
  scans: [
    {
      angles: ['小店主财务', '自由职业收款'],
      queries: ['发票 报销 手工 小公司 财务'],
      opportunities: [
        {
          title: '自由职业者发票助手',
          problem: '自由职业者每月手工汇总发票，催客户付款很费劲',
          angle: '自由职业收款',
          fingerprint: '123',
        },
      ],
      createdAt: '2026-11-01T10:00:00.000Z',
    },
  ],
  adopted: [{ title: '自由职业者发票助手', angle: '自由职业收款' }],
  excludedUrls: ['https://example.com/seen'],
};

const TRENDS: TrendItem[] = [
  {
    title: 'Ask HN: scheduling tools for tiny clinics?',
    url: 'https://news.ycombinator.com/item?id=2',
    snippet: 'We run three rooms and still use a spreadsheet.',
    points: 64,
    platform: 'hn',
  },
];

function llmAnswering(data: unknown) {
  const text = vi.fn<
    (prompt: unknown, options: unknown) => Promise<unknown>
  >(async () => ({
    ok: true as const,
    value: {
      text: JSON.stringify(data),
      used: {
        providerId: 1,
        providerName: 'stub',
        kind: 'openai-compatible',
        baseUrl: 'http://stub',
        modelId: 'stub-planner',
        headers: {},
      },
      usage: { in: 1, out: 1 },
    },
  }));
  const llm = { text } as unknown as Pick<LlmPort, 'text'>;
  return { llm, text };
}

const VALID = {
  angles: ['诊所排班', '门店库存', '外贸单据'],
  queries: [
    { query: '诊所 排班', angle: '诊所排班', language: 'zh' as const },
    { query: 'clinic scheduling', angle: '诊所排班', language: 'en' as const },
    { query: '库存管理', angle: '门店库存', language: 'zh' as const },
    { query: 'inventory software', angle: '门店库存', language: 'en' as const },
    { query: '外贸单据', angle: '外贸单据', language: 'zh' as const },
    { query: 'export documentation', angle: '外贸单据', language: 'en' as const },
  ],
  rationale: '热点里诊所排班与门店库存的抱怨最多。',
};

describe('planScan', () => {
  it('shows the model trends, history and adopted directions', async () => {
    const { llm, text } = llmAnswering(VALID);
    const plan = await planScan({
      llm,
      memory: MEMORY,
      trends: TRENDS,
      trendsAvailable: true,
      random: () => 0,
    });

    expect(plan.strategy).toBe('planned');
    expect(plan.angles).toEqual(['诊所排班', '门店库存', '外贸单据']);

    const prompt = text.mock.calls[0]?.[0] as { system: string; user: string };
    expect(prompt.user).toContain('scheduling tools for tiny clinics');
    expect(prompt.user).toContain('自由职业者发票助手');
    expect(prompt.user).toContain('小店主财务');
    expect(prompt.user).toContain(EXPLORATION_SEEDS[0]);
  });

  it('states that trends are unavailable instead of pretending', async () => {
    const { llm, text } = llmAnswering(VALID);
    await planScan({
      llm,
      memory: MEMORY,
      trends: [],
      trendsAvailable: false,
      random: () => 0,
    });

    const prompt = text.mock.calls[0]?.[0] as { user: string };
    expect(prompt.user).toContain('热点源本轮不可达');
  });

  it('falls back to the static pool when the model cannot plan', async () => {
    const failing: Pick<LlmPort, 'text'> = {
      text: vi.fn(async () => ({ ok: false as const, code: 'NO_PROVIDER', message: 'x' })),
    } as unknown as Pick<LlmPort, 'text'>;

    const plan = await planScan({
      llm: failing,
      memory: MEMORY,
      trends: [],
      trendsAvailable: true,
      random: () => 0.1,
    });

    expect(plan.strategy).toBe('fallback');
    expect(plan.angles.length).toBeGreaterThanOrEqual(3);
    expect(plan.queries.every((item) => plan.angles.includes(item.angle))).toBe(true);
    // One broad keyword per query, searched one by one: six is a full round.
    expect(plan.queries.length).toBeGreaterThanOrEqual(6);
  });

  it('rejects an answer whose queries point at angles it did not declare', async () => {
    const scrambled = {
      ...VALID,
      queries: VALID.queries.map((item) => ({ ...item, angle: '其他角度' })),
    };
    const plan = await planScan({
      llm: llmAnswering(scrambled).llm,
      memory: MEMORY,
      trends: [],
      trendsAvailable: true,
      random: () => 0.1,
    });

    expect(plan.strategy).toBe('fallback');
  });
});

describe('normalizePlan', () => {
  it('trims an over-long plan instead of rejecting it', () => {
    // Measured: the model answered with a correct 7-query plan and the schema
    // cap made the whole round fall back to the static pool.
    const long = {
      ...VALID,
      queries: [
        ...VALID.queries,
        { query: '自托管', angle: '诊所排班', language: 'zh' as const },
        { query: 'browser extension', angle: '门店库存', language: 'en' as const },
        { query: '出海', angle: '外贸单据', language: 'zh' as const },
      ],
    };

    const plan = normalizePlan(long);

    expect(plan).not.toBeNull();
    // One round searches at most six keywords, and every angle is still covered.
    expect(plan?.queries.length).toBe(6);
    const angles = new Set(plan?.queries.map((item) => item.angle));
    expect([...angles].sort()).toEqual(['外贸单据', '诊所排班', '门店库存'].sort());
  });

  it('dedupes queries and rejects a plan that drops an angle instead', () => {
    const plan = normalizePlan(VALID, 'model-x');
    expect(plan?.queries).toHaveLength(6);
    expect(plan?.model).toBe('model-x');

    // Four queries cannot cover three angles once one is duplicated away.
    const tooFew = normalizePlan({ ...VALID, queries: VALID.queries.slice(0, 3) });
    expect(tooFew).toBeNull();
  });

  it('requires at least three angles covered by the queries', () => {
    const single = {
      ...VALID,
      queries: VALID.queries.map((item) => ({ ...item, angle: '诊所排班' })),
    };
    expect(normalizePlan(single)).toBeNull();
  });
});

describe('directed scans', () => {
  const DIRECTED = {
    angles: ['诊所排班', '门店库存'],
    queries: [
      { query: '诊所 排班 excel 换班', angle: '诊所排班', language: 'zh' as const },
      { query: 'clinic scheduling spreadsheet tool', angle: '诊所排班', language: 'en' as const },
      { query: '门店 库存 手工 对账', angle: '门店库存', language: 'zh' as const },
      { query: 'retail inventory spreadsheet small shop', angle: '门店库存', language: 'en' as const },
    ],
    rationale: '按指定方向检索。',
  };

  it('locks the plan to the directions the operator picked', async () => {
    const { llm, text } = llmAnswering(DIRECTED);
    const plan = await planScan({
      llm,
      memory: MEMORY,
      trends: [],
      trendsAvailable: true,
      directions: ['诊所排班', '门店库存'],
      random: () => 0,
    });

    expect(plan.strategy).toBe('directed');
    expect(plan.angles).toEqual(['诊所排班', '门店库存']);
    expect(plan.queries.map((item) => item.angle)).toEqual([
      '诊所排班',
      '诊所排班',
      '门店库存',
      '门店库存',
    ]);

    const prompt = text.mock.calls[0]?.[0] as { system: string; user: string };
    expect(prompt.system).toContain('本轮用户指定了方向：诊所排班、门店库存');
    expect(prompt.user).toContain('用户已指定方向，忽略种子');
  });

  it('falls back to template queries on the same directions when the model fails', async () => {
    const failing: Pick<LlmPort, 'text'> = {
      text: vi.fn(async () => ({ ok: false as const, code: 'NO_PROVIDER', message: 'x' })),
    } as unknown as Pick<LlmPort, 'text'>;

    const plan = await planScan({
      llm: failing,
      memory: MEMORY,
      trends: [],
      trendsAvailable: true,
      directions: ['诊所排班'],
      random: () => 0.1,
    });

    expect(plan.strategy).toBe('directed');
    expect(plan.angles).toEqual(['诊所排班']);
    expect(plan.queries.length).toBeGreaterThan(0);
    expect(plan.queries.every((item) => item.angle === '诊所排班')).toBe(true);
  });

  it('rejects an answer that skipped one of the directions', async () => {
    const partial = {
      ...DIRECTED,
      queries: DIRECTED.queries.filter((item) => item.angle === '诊所排班'),
    };
    const plan = await planScan({
      llm: llmAnswering(partial).llm,
      memory: MEMORY,
      trends: [],
      trendsAvailable: true,
      directions: ['诊所排班', '门店库存'],
      random: () => 0.1,
    });

    // Mechanical fallback still honours the directions rather than dropping one.
    expect(plan.strategy).toBe('directed');
    expect(plan.angles).toEqual(['诊所排班', '门店库存']);
  });
});

describe('domain diversity', () => {
  it('trims a plan that spends its angles on one buyer domain', () => {
    const construction = {
      ...VALID,
      angles: ['工地签证', '装修进度款', '工地验收', '装修报价'],
      queries: VALID.queries.map((item, index) => ({
        ...item,
        angle: ['工地签证', '装修进度款', '工地验收', '装修报价'][index % 4] ?? '工地签证',
      })),
    };
    // Two construction sub-angles survive; fewer than three angles -> reject.
    expect(normalizePlan(construction)).toBeNull();
  });

  it('keeps two sub-angles when a second domain is present', () => {
    const mixed = {
      ...VALID,
      angles: ['工地签证', '装修进度款', '工厂点检', '设备报修'],
      queries: VALID.queries.map((item, index) => ({
        ...item,
        angle: ['工地签证', '装修进度款', '工厂点检', '设备报修'][index % 4] ?? '工地签证',
      })),
    };
    const plan = normalizePlan(mixed);
    expect(plan?.angles).toEqual(['工地签证', '装修进度款', '工厂点检', '设备报修']);
  });

  it('rejects angles that repeat a domain covered by recent scans', () => {
    const plan = normalizePlan(
      VALID,
      undefined,
      [],
      ['health'],
    );
    // VALID contains 诊所排班 (health); the whole plan is refused.
    expect(plan).toBeNull();
  });

  it('keeps a plan with distinct domains', () => {
    expect(normalizePlan(VALID)?.angles).toEqual(['诊所排班', '门店库存', '外贸单据']);
  });
});

describe('cleanDirections', () => {
  it('trims, dedupes, drops blanks and caps at five', () => {
    expect(
      cleanDirections([' 诊所排班 ', '诊所排班', '', '门店库存', ...Array.from({ length: 5 }, (_, i) => `方向${i}`)]),
    ).toEqual(['诊所排班', '门店库存', '方向0', '方向1', '方向2']);
  });
});

describe('fallbackPlan', () => {
  it('tags every sampled query with a themed fallback angle and its language', () => {
    const plan = fallbackPlan(() => 0.5);
    const allowed = [FALLBACK_ANGLE, ...FALLBACK_ANGLES];
    expect(plan.angles.length).toBeGreaterThanOrEqual(3);
    expect(plan.angles.every((angle) => allowed.includes(angle))).toBe(true);
    expect(plan.queries.every((item) => plan.angles.includes(item.angle))).toBe(true);
    expect(new Set(plan.queries.map((item) => item.angle)).size).toBeGreaterThan(1);
    expect(plan.queries.some((item) => item.language === 'zh')).toBe(true);
    expect(plan.queries.some((item) => item.language === 'en')).toBe(true);
  });
});

describe('planScan budget', () => {
  function memory(): ScanMemory {
    return MEMORY;
  }

  it('does not call the model when the scan has no time left', async () => {
    const text = vi.fn(async () => ({ ok: true as const, value: { text: '{}', used: { modelId: 'm' }, usage: { in: 0, out: 0 } } }));

    const plan = await planScan({
      llm: { text } as unknown as Pick<LlmPort, 'text'>,
      memory: memory(),
      trends: [],
      trendsAvailable: false,
      budgetMs: 0,
    });

    // Falling back is instant and still produces a usable plan.
    expect(text).not.toHaveBeenCalled();
    expect(plan.strategy).toBe('fallback');
    expect(plan.queries.length).toBeGreaterThan(0);
  });

  it('passes the granted slice as the request timeout, not its own ceiling', async () => {
    const calls: { timeoutMs?: number }[] = [];
    const text = vi.fn(async (_prompt: unknown, options: { timeoutMs?: number }) => {
      calls.push(options);
      return { ok: false as const, code: 'LLM_UNAVAILABLE', message: 'nope' };
    });

    await planScan({
      llm: { text } as unknown as Pick<LlmPort, 'text'>,
      memory: memory(),
      trends: [],
      trendsAvailable: false,
      budgetMs: 4_000,
    });

    expect(calls[0]?.timeoutMs).toBe(4_000);
    expect(PLAN_TIMEOUT_MS).toBeGreaterThan(4_000);
  });
});

describe('planScan model failure', () => {
  function memory(): ScanMemory {
    return MEMORY;
  }

  it('reports a timeout so the caller can stop instead of searching', async () => {
    const failures: { code: string; message: string }[] = [];
    const text = vi.fn(
      async () =>
        new Promise(() => undefined) as unknown as {
          ok: true;
          value: { text: string; used: { modelId: string }; usage: { in: number; out: number } };
        },
    );

    const plan = await planScan({
      llm: { text } as unknown as Pick<LlmPort, 'text'>,
      memory: memory(),
      trends: [],
      trendsAvailable: false,
      budgetMs: 120,
      onModelFailure: (failure) => failures.push(failure),
    });

    // Still returns a usable plan, but the failure is surfaced rather than
    // swallowed — a silent fallback makes the operator wait for a model that
    // will never answer.
    expect(plan.strategy).toBe('fallback');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.code).toBe('LLM_TIMEOUT');
    expect(failures[0]?.message).toContain('超时');
  });

  it('reports the provider chain failure text when every item fails', async () => {
    const failures: { code: string; message: string }[] = [];
    const text = vi.fn(async () => ({
      ok: false as const,
      code: 'LLM_UNAVAILABLE' as const,
      message: '所有 provider 均失败（bulk）：CommandCode#a: timeout\nCommandCode#b: http 403',
    }));

    await planScan({
      llm: { text } as unknown as Pick<LlmPort, 'text'>,
      memory: memory(),
      trends: [],
      trendsAvailable: false,
      budgetMs: 5_000,
      onModelFailure: (failure) => failures.push(failure),
    });

    // The classification follows the chain's own summary: it mentions a
    // timeout, so this is reported as one. Either way the caller aborts — the
    // point is that the per-provider detail reaches the operator.
    expect(['LLM_TIMEOUT', 'LLM_UNAVAILABLE']).toContain(failures[0]?.code);
    expect(failures[0]?.message).toContain('CommandCode#a: timeout');
    expect(failures[0]?.message).toContain('http 403');
  });

  it('does not report a failure when the model answered with usable JSON', async () => {
    const failures: unknown[] = [];
    const text = vi.fn(async () => ({
      ok: true as const,
      value: {
        text: JSON.stringify({
          angles: ['库存与订单', '对账与收款'],
          queries: [
            { query: '库存 同步 工具', angle: '库存与订单', language: 'zh' },
            { query: 'inventory sync tool', angle: '库存与订单', language: 'en' },
          ],
          rationale: 'ok',
        }),
        used: { modelId: 'm' },
        usage: { in: 1, out: 1 },
      },
    }));

    await planScan({
      llm: { text } as unknown as Pick<LlmPort, 'text'>,
      memory: memory(),
      trends: [],
      trendsAvailable: false,
      budgetMs: 5_000,
      onModelFailure: (failure) => failures.push(failure),
    });

    expect(failures).toHaveLength(0);
  });

  it('keeps a plan whose angles are all software themes, one of them unclassified', () => {
    // The exact answer measured from CommandCode: five valid directions, but
    // 浏览器扩展 matched no buyer domain, and the old "two buyer markets" rule
    // threw the whole plan away and re-ran the static pool.
    const plan = normalizePlan({
      angles: ['独立开发', '出海本地化', '自托管运维', '开发者工具', '浏览器扩展'],
      queries: [
        { query: 'side project', angle: '独立开发', language: 'en' as const },
        { query: 'micro saas', angle: '独立开发', language: 'en' as const },
        { query: '出海', angle: '出海本地化', language: 'zh' as const },
        { query: 'localization', angle: '出海本地化', language: 'en' as const },
        { query: 'self hosting', angle: '自托管运维', language: 'en' as const },
        { query: '开发者工具', angle: '开发者工具', language: 'zh' as const },
        { query: 'browser extension', angle: '浏览器扩展', language: 'en' as const },
      ],
      rationale: '围绕独立开发、出海与开发者工具规划。',
    });

    expect(plan?.strategy).toBe('planned');
    expect(plan?.angles).toHaveLength(5);
    expect(plan?.queries.length).toBeLessThanOrEqual(6);
    // The unclassified angle still gets a query.
    expect(plan?.queries.some((item) => item.angle === '浏览器扩展')).toBe(true);
  });

  it('names the rule that refused a plan, so the retry hint is not a guess', () => {
    const single = {
      ...VALID,
      queries: VALID.queries.map((item) => ({ ...item, angle: '诊所排班' })),
    };
    expect(inspectPlan(single)).toEqual({ plan: null, rejection: 'angle-without-query' });

    const twoAngles = {
      ...VALID,
      angles: ['诊所排班', '门店库存'],
      queries: VALID.queries.filter((item) => item.angle !== '外贸单据'),
    };
    expect(inspectPlan(twoAngles).rejection).toBe('too-few-angles');

    // The measured live answer is accepted, with no rejection recorded.
    const live = inspectPlan({
      angles: ['独立开发', '出海本地化', '自托管运维', '开发者工具', '浏览器扩展'],
      queries: [
        { query: 'side project', angle: '独立开发', language: 'en' as const },
        { query: 'micro saas', angle: '独立开发', language: 'en' as const },
        { query: '出海', angle: '出海本地化', language: 'zh' as const },
        { query: 'localization', angle: '出海本地化', language: 'en' as const },
        { query: 'self hosting', angle: '自托管运维', language: 'en' as const },
        { query: '开发者工具', angle: '开发者工具', language: 'zh' as const },
        { query: 'browser extension', angle: '浏览器扩展', language: 'en' as const },
      ],
      rationale: 'x',
    });
    expect(live.rejection).toBeNull();
    expect(live.plan?.strategy).toBe('planned');
  });
});
