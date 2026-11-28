import { describe, expect, it, vi } from 'vitest';

import type { LlmPort } from '@/lib/llm/port';
import type { SearchHit, SearchPort } from '@/lib/search/port';

import { createScanBudget, type ScanBudget } from './budget';
import { ANALYSIS_PHASE_CEILING_MS, findOpportunities, MAX_SOURCES } from './find';
import { fingerprintToText, opportunityFingerprint } from './novelty';

function hit(n: number): SearchHit {
  return {
    url: `https://example.com/post-${n}`,
    title: `帖子 ${n}`,
    snippet: `案例 ${n}：卖家 ${'甲乙丙丁戊己庚辛'[n % 8]} 每天手工同步库存太麻烦，愿意付费买工具，预算 ${n}00 元。`,
    platform: 'web',
  };
}

function port(id: string, hits: SearchHit[]): SearchPort {
  return {
    id,
    platform: 'web',
    async search() {
      return hits;
    },
  };
}

function brokenPort(id: string): SearchPort {
  return {
    id,
    platform: 'web',
    async search() {
      throw new Error('HTTP 429');
    },
  };
}

const STUB_USED = {
  providerId: 1,
  providerName: 'stub',
  kind: 'openai-compatible',
  baseUrl: 'http://stub',
  modelId: 'stub',
  headers: {},
} as const;

function llmReturning(data: unknown): LlmPort {
  return {
    async structured() {
      return {
        ok: true,
        value: { data, used: STUB_USED, usage: { in: 1, out: 1 } },
      } as never;
    },
    async text() {
      return {
        ok: true,
        value: { text: JSON.stringify(data), used: STUB_USED, usage: { in: 1, out: 1 } },
      } as never;
    },
  };
}

const OPPORTUNITY = {
  title: '跨境库存同步',
  problem: '卖家在三个平台之间手工同步库存，经常超卖',
  audience: '跨境小卖家',
  angle: '库存同步',
  signal: 'problem' as const,
  currentAlternative: '每天手工复制表格',
  competitors: ['同步工具 A'],
  monetization: 'subscription' as const,
  mvp: '先做两个平台的库存拉取与超卖提醒',
  evidence: [{ url: 'https://example.com/post-1', quote: '愿意付费买工具' }],
};

describe('findOpportunities', () => {
  it('collects snippets from every port, then asks the model once', async () => {
    const text = vi.fn(llmReturning({ opportunities: [OPPORTUNITY] }).text);
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)]), port('bing', [hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: { structured: vi.fn(), text } as unknown as LlmPort,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sources).toHaveLength(5);
    expect(result.value.providers).toEqual(['ddg', 'bing']);
    expect(result.value.opportunities).toEqual([OPPORTUNITY]);

    const prompt = text.mock.calls[0]?.[0] as { user: string };
    expect(prompt.user).toContain('https://example.com/post-1');
  });

  it('searches one keyword at a time instead of firing the whole round', async () => {
    // Observed intent: broad software keywords are cheap on their own, but a
    // round that fires them together spends every port's budget at once and
    // makes the hits unattributable.
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const slowPort: SearchPort = {
      id: 'slow',
      platform: 'web',
      async search(query) {
        active += 1;
        peak = Math.max(peak, active);
        order.push(query);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        // Each query's hits must be on-topic for that query, or the relevance
        // gate drops them before the ordering assertion means anything.
        const n = order.length;
        return [
          {
            url: `https://example.com/${n}/a`,
            title: `${query} 讨论 ${n}`,
            snippet: `${query}：一个人做工具太累，愿意付费买现成的，预算 ${n}00 元。`,
            platform: 'hn' as const,
          },
        ];
      },
    };

    await findOpportunities({
      searchPorts: [slowPort],
      queries: ['独立开发', 'side project', '软件开发'],
      llm: llmReturning({ opportunities: [] }),
    });

    // Concurrency, not the idea count: the point is that the round never has
    // two keyword searches in flight.
    expect(peak).toBe(1);
    expect(order).toEqual(['独立开发', 'side project', '软件开发']);
  });

  it('dedupes URLs across ports and stops at the source cap', async () => {
    const many = Array.from({ length: 30 }, (_, index) => hit(index));
    const result = await findOpportunities({
      searchPorts: [port('a', many), port('b', many)],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.sources.length).toBeLessThanOrEqual(MAX_SOURCES);
  });

  it('survives a blocked engine as long as another port answers', async () => {
    const result = await findOpportunities({
      searchPorts: [brokenPort('ddg'), port('bing', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.providers).toEqual(['bing']);
  });

  it('drops an idea whose quote is not first-person demand when a demand source exists', async () => {
    const demandSource: SearchHit = {
      url: 'https://example.com/demand',
      title: '库存同步',
      snippet: '我愿意付费买一个自动同步多平台库存的工具。',
      platform: 'web',
    };
    const vendorSource: SearchHit = {
      url: 'https://example.com/vendor',
      title: '库存同步工具价格',
      snippet: '该工具每月 200 元，支持多平台库存同步。',
      platform: 'web',
    };
    const idea = {
      ...OPPORTUNITY,
      evidence: [{ url: 'https://example.com/vendor', quote: '每月 200 元' }],
    };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [demandSource, vendorSource])],
      queries: ['库存 同步'],
      llm: llmReturning({ opportunities: [idea] }),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('缺少需求原话 1');
  });

  it('fails with NO_SOURCES when nothing answers', async () => {
    const result = await findOpportunities({
      searchPorts: [brokenPort('ddg'), port('bing', [])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result).toEqual({
      ok: false,
      code: 'NO_SOURCES',
      message: expect.stringContaining('样本不足'),
    });
  });

  it('drops candidates whose evidence is not one of the supplied URLs', async () => {
    const invented = {
      ...OPPORTUNITY,
      evidence: [{ url: 'https://invented.example.com/x', quote: '编造的引文' }],
    };
    const mixed = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [invented, OPPORTUNITY] }),
    });

    expect(mixed.ok).toBe(true);
    if (mixed.ok) expect(mixed.value.opportunities).toEqual([OPPORTUNITY]);

    const onlyInvented = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [invented] }),
    });
    expect(onlyInvented.ok).toBe(false);
    if (!onlyInvented.ok) expect(onlyInvented.code).toBe('INVALID_OUTPUT');
  });

  it('surfaces a platform wall instead of reporting an empty scan', async () => {
    // Observed live: 小红书 answered with a login wall, so the scan showed three
    // ideas and no hint that one platform had contributed nothing.
    const walled: SearchPort = {
      id: 'xiaohongshu',
      platform: 'xiaohongshu',
      async search(_query, options) {
        options?.onIssue?.({
          provider: 'xiaohongshu',
          platform: 'xiaohongshu',
          reason: 'login',
        });
        return [];
      },
    };

    const result = await findOpportunities({
      searchPorts: [walled, port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // One row per platform+reason, not one per query.
    expect(result.value.socialIssues).toEqual([{ platform: 'xiaohongshu', reason: 'login' }]);
  });

  it('reports the model failure as LLM_UNAVAILABLE', async () => {
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: {
        async structured() {
          throw new Error('unused');
        },
        async text() {
          return { ok: false, code: 'NO_PROVIDER', message: '没有可用模型' } as never;
        },
      } as unknown as LlmPort,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('LLM_UNAVAILABLE');
      expect(result.message).toContain('没有可用模型');
    }
  });

  it('finishes inside the scan budget even when every model call hangs', async () => {
    // The regression this guards: plan + search + two angles + a corrective
    // retry each had their own ceiling, so a stuck provider could hold the
    // dialog for twenty minutes. The budget must bound the wall clock instead.
    const started = Date.now();
    const budget = createScanBudget(250, started);
    const hanging = {
      structured: () => new Promise(() => undefined),
      // The adapter honours the passed signal; this fake does too.
      text: (_prompt: unknown, options: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(null), { once: true });
        }),
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: hanging,
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
      budget,
    });

    expect(result.ok).toBe(false);
    // Well under a second, i.e. bounded by the 250 ms allowance — not by the
    // 260 s / 120 s per-call ceilings.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('names an unparseable answer instead of calling it a timeout', async () => {
    // A model that answers with prose is a model-fit problem, not a dead
    // provider: the two need different advice, and reporting both as 超时 sent
    // operators to swap a model that was in fact answering.
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
      llm: {
        structured: () => new Promise(() => undefined),
        text: async () => ({
          ok: true as const,
          value: { text: '抱歉，我无法完成', used: { modelId: 'm' }, usage: { in: 1, out: 1 } },
        }),
      } as unknown as LlmPort,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_UNAVAILABLE');
    expect(result.message).toContain('无法使用');
    expect(result.message).toContain('不是合法 JSON');
    expect(result.message).toContain('/settings/llm');
  });

  it('names the schema fields a valid-but-wrong JSON answer was missing', async () => {
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
      llm: {
        structured: () => new Promise(() => undefined),
        // Parseable JSON that ignores the contract: the model answered, so the
        // fix is a stronger model, and the message should say what was missing.
        text: async () => ({
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: [{ title: '只有标题' }] }),
            used: { modelId: 'm' },
            usage: { in: 1, out: 1 },
          },
        }),
      } as unknown as LlmPort,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('缺少必需字段');
    expect(result.message).toContain('problem');
  });

  it('treats an empty opportunities list as "no ideas", not a broken answer', async () => {
    // `{ "opportunities": [] }` is valid JSON and a legitimate answer: the model
    // read the snippets and found nothing worth shipping. The schema's `min(1)`
    // used to turn it into "缺少必需字段", which sent operators to swap a model
    // that had answered correctly.
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
      llm: {
        structured: () => new Promise(() => undefined),
        text: async () => ({
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: [] }),
            used: { modelId: 'm' },
            usage: { in: 1, out: 1 },
          },
        }),
      } as unknown as LlmPort,
    });

    // A result, not a failure: the deck renders an empty state with this line
    // and keeps the collected snippets, instead of a red provider error.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities).toEqual([]);
    expect(result.value.sources).toHaveLength(5);
    expect(result.value.noDirections).toContain('没有找到能通过校验的方向');
  });

  it('stops asking for model output once the scan budget is gone', async () => {
    // Search may still run, but no time is left to *start* a model call: the
    // scan must report that instead of beginning one it cannot finish.
    const llm = {
      structured: () => new Promise(() => undefined),
      text: vi.fn(() => new Promise(() => undefined)),
    } as unknown as LlmPort;
    const spent: ScanBudget = {
      deadlineAt: 1,
      expired: () => false,
      cancel: () => undefined,
      slice: () => 0,
    };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm,
      budget: spent,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('LLM_UNAVAILABLE');
    // No request was made at all: starting one it cannot finish only delays
    // the error the operator eventually sees.
    expect((llm as unknown as { text: ReturnType<typeof vi.fn> }).text).not.toHaveBeenCalled();
  });

  it('skips the remaining search ports once the deadline passed', async () => {
    const slow = port('zhihu', [hit(1)]);
    const laterPorts = ['xiaohongshu', 'douyin', 'twitter'].map((id) => {
      const search = vi.fn(async () => []);
      return { ...port(id, []), search };
    });

    // The budget expires while the first port runs.
    let calls = 0;
    const budget = {
      deadlineAt: 0,
      slice: () => 0,
      expired: () => calls++ > 0,
      cancel: () => undefined,
    };

    await findOpportunities({
      searchPorts: [slow, ...laterPorts],
      queries: ['库存 同步'],
      llm: { structured: () => new Promise(() => undefined), text: () => new Promise(() => undefined) } as unknown as LlmPort,
      budget,
    });

    for (const entry of laterPorts) {
      expect(entry.search).not.toHaveBeenCalled();
    }
  });

  it('gives up when the model never answers', async () => {
    vi.useFakeTimers();
    try {
      const pending = findOpportunities({
        searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
        queries: ['库存 同步', '库存 卖家', '库存 超卖'],
        llm: {
          structured: () => new Promise(() => undefined),
          text: () => new Promise(() => undefined),
        } as unknown as LlmPort,
      });

      // The analysis phase now has its own ceiling (several angles plus
      // retries), so the abort fires later than one call's timeout.
      await vi.advanceTimersByTimeAsync(ANALYSIS_PHASE_CEILING_MS);
      const result = await pending;

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('LLM_UNAVAILABLE');
        expect(result.message).toContain('超时');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps one citation per URL inside an opportunity', async () => {
    const duplicated = {
      ...OPPORTUNITY,
      evidence: [
        { url: 'https://example.com/post-1', quote: '愿意付费买工具' },
        { url: 'https://example.com/post-1', quote: '每天手工同步库存太麻烦' },
      ],
    };
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步', '库存 卖家', '库存 超卖'],
      llm: llmReturning({ opportunities: [duplicated] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.opportunities[0]?.evidence).toHaveLength(1);
  });

  it('drops opportunities tagged with an angle this round did not plan', async () => {
    const plan = {
      angles: ['库存同步'],
      queries: [],
      strategy: 'planned' as const,
      rationale: '库存热点',
    };
    const stray = { ...OPPORTUNITY, angle: '别的角度' };
    const planned = { ...OPPORTUNITY, angle: '库存同步' };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      plan,
      llm: llmReturning({ opportunities: [stray, planned] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.opportunities).toEqual([planned]);
  });

  it('drops a paraphrase of a remembered direction and reports TOO_SIMILAR', async () => {
    const plan = {
      angles: ['库存同步'],
      queries: [],
      strategy: 'planned' as const,
      rationale: '库存热点',
    };
    const prior = [
      fingerprintToText(opportunityFingerprint(OPPORTUNITY.title, OPPORTUNITY.problem)),
    ];
    const paraphrase = { ...OPPORTUNITY, angle: '库存同步', title: '多平台库存同步助手' };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      plan,
      priorFingerprints: prior,
      llm: llmReturning({ opportunities: [paraphrase] }),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('TOO_SIMILAR');
  });

  it('ships a grounded idea without a paid signal, flagged as a commercial gap', async () => {
    const plainHit: SearchHit = {
      url: 'https://example.com/plain-1',
      title: '门店排班太麻烦',
      snippet: '店长每天用 Excel 排班，换班全靠群里吼，经常漏人。',
      platform: 'web',
    };
    const plainHit2: SearchHit = {
      url: 'https://example.com/plain-2',
      title: '排班表总对不上',
      snippet: '三个人手工维护排班表，换班一多就乱。',
      platform: 'web',
    };
    const idea = {
      ...OPPORTUNITY,
      title: '门店排班表同步',
      problem: '店长每天用 Excel 排班，换班全靠群里吼',
      audience: '门店店长',
      angle: '门店排班',
      evidence: [{ url: 'https://example.com/plain-1', quote: '每天用 Excel 排班' }],
    };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [plainHit, plainHit2])],
      queries: ['门店 排班', '排班 换班'],
      llm: llmReturning({ opportunities: [idea] }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.commercialGap).toBe(true);
    expect(result.value.opportunities).toHaveLength(1);
  });

  it('does not flag a commercial gap when an idea cites a paid source', async () => {
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.commercialGap).toBe(false);
  });

  it('drops an idea that repeats a remembered direction', async () => {
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      priorIdeas: [{ title: OPPORTUNITY.title, problem: OPPORTUNITY.problem }],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('TOO_SIMILAR');
  });

  it('keeps only one of two near-duplicate ideas in the same round', async () => {
    const twin = {
      ...OPPORTUNITY,
      title: '多平台库存同步助手',
      evidence: [{ url: 'https://example.com/post-2', quote: '愿意付费买工具' }],
    };
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      llm: llmReturning({ opportunities: [OPPORTUNITY, twin] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.opportunities).toHaveLength(1);
  });

  it('skips unsupported queries and caps a slow port', async () => {
    const calls: string[] = [];
    const slow: SearchPort = {
      id: 'slow',
      platform: 'web',
      maxQueries: 1,
      supportsQuery: (query) => query.startsWith('en'),
      async search(query) {
        calls.push(query);
        return [hit(1)];
      },
    };

    await findOpportunities({
      searchPorts: [slow, port('ddg', [hit(2), hit(3), hit(4), hit(5), hit(6)])],
      queries: ['中文 查询', 'en one', 'en two'],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
    });

    expect(calls).toEqual(['en one']);
  });

  it('tells the model which directions already exist', async () => {
    const text = vi.fn(llmReturning({ opportunities: [OPPORTUNITY] }).text);
    await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      queries: ['库存 同步'],
      priorIdeas: [{ title: '旧方向：库存同步', problem: '卖家手工同步库存' }],
      llm: { structured: vi.fn(), text } as unknown as LlmPort,
    });

    const prompt = text.mock.calls[0]?.[0] as { user: string };
    expect(prompt.user).toContain('旧方向：库存同步');
    expect(prompt.user).toContain('最近已产出的灵感（不要重复）');
  });

  it('drops a vendor-only idea when the pool has first-hand threads', async () => {
    const reddit: SearchHit = {
      url: 'https://www.reddit.com/r/smallbusiness/comments/x/invoice',
      title: 'How do you invoice clients?',
      snippet: 'We chase invoices by hand every month and would pay for a tool.',
      platform: 'reddit',
    };
    const vendor: SearchHit = {
      url: 'https://invoice-generator.com/',
      title: 'Free invoice generator',
      snippet: 'Create a free invoice online. Pricing starts at $9 per month.',
      platform: 'web',
    };
    const vendorIdea = {
      ...OPPORTUNITY,
      evidence: [{ url: 'https://invoice-generator.com/', quote: 'Create a free invoice online' }],
    };
    const grounded = {
      ...OPPORTUNITY,
      evidence: [
        { url: reddit.url, quote: 'We chase invoices by hand every month' },
      ],
    };

    const result = await findOpportunities({
      searchPorts: [port('ddg', [reddit, vendor])],
      queries: ['invoice spreadsheet'],
      llm: llmReturning({ opportunities: [vendorIdea, grounded] }),
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.opportunities).toEqual([grounded]);
  });

  it('reports search → filter → model phases in order', async () => {
    const phases: string[] = [];
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      llm: llmReturning({ opportunities: [OPPORTUNITY] }),
      queries: ['库存 同步'],
      onPhase: (phase) => phases.push(phase),
    });

    expect(result.ok).toBe(true);
    expect(phases[0]).toBe('search');
    expect(phases).toContain('filter');
    expect(phases).toContain('model');
    expect(phases.lastIndexOf('filter')).toBeLessThan(phases.indexOf('model'));
  });

  it('explains network and cooldown failures in actionable terms', async () => {
    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3), hit(4), hit(5)])],
      llm: {
        async structured() {
          throw new Error('unused');
        },
        async text() {
          return {
            ok: false,
            code: 'LLM_UNAVAILABLE',
            message:
              '所有 provider 均失败（bulk）：OpenCode Go#glm-5.3-flash: network\nOpenCode Go#big-pickle: cooldown',
          } as never;
        },
      } as unknown as LlmPort,
      queries: ['库存 同步'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('网络或代理');
    expect(result.message).toContain('切换链');
  });

  it('names the budget a timed-out analysis call was given', async () => {
    // "模型超时" alone sent the operator to swap a model that answers fine; the
    // real cause was a 78s slice for an answer that needs ~100s.
    const budget = createScanBudget(120_000);
    const llm = {
      async text(_prompt: unknown, options: { signal?: AbortSignal }) {
        return new Promise((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(null), { once: true });
        });
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      budget,
      // 3s of budget left: the slice is under MIN_MODEL_SLICE_MS, so the call
      // is never started and the branch is deterministic instead of racing a
      // real clock.
      now: () => budget.deadlineAt - 3_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/模型|预算/);
  });

  it('caps the output of an analysis call', async () => {
    // Measured: uncapped, the model wrote 8562 tokens for a 1–2 idea answer and
    // hit the 120s ceiling; capped at 2k the same call finished in 31s.
    const seen: (number | undefined)[] = [];
    const llm = {
      async text(_prompt: unknown, options: { maxOutputTokens?: number }) {
        seen.push(options.maxOutputTokens);
        return {
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: [OPPORTUNITY] }),
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((cap) => typeof cap === 'number' && cap > 0 && cap <= 12_000)).toBe(true);
  });

  it('doubles the cap when a capped answer comes back empty', async () => {
    // Provider `max_tokens` includes reasoning tokens: at 1.6k and 4k the model
    // spent the budget thinking and returned `content: ""`, which surfaced as
    // 「模型不可用」. A bigger budget fixes it; dropping the cap lets it ramble.
    const caps: (number | undefined)[] = [];
    const llm = {
      async text(_prompt: unknown, options: { maxOutputTokens?: number }) {
        caps.push(options.maxOutputTokens);
        // The first (smaller) cap is exhausted by reasoning; the doubled cap
        // answers. Keyed on the cap so the assertion can check it grew.
        if (options.maxOutputTokens !== undefined && options.maxOutputTokens <= 8_000) {
          return {
            ok: false as const,
            code: 'LLM_UNAVAILABLE',
            message: '所有 provider 均失败（bulk）：stub#m: empty',
          };
        }
        return {
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: [{ ...OPPORTUNITY, angle: '库存与订单' }] }),
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities[0]?.angle).toBe('库存与订单');
    // A doubled-cap retry must have happened at all (call order is not
    // deterministic now that two angles run concurrently).
    expect(caps.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...caps.map((cap) => cap ?? 0))).toBeGreaterThan(8_000);
  });

  it('retries a truncated answer with a bigger token budget', async () => {
    // What the page showed: 「模型输出不是合法 JSON」 while the real cause was
    // the 4k cap cutting the JSON in half — the model was following the format.
    const typed: { cap: number | undefined; text: string }[] = [];
    const good = JSON.stringify({ opportunities: [{ ...OPPORTUNITY, angle: '库存与订单' }] });
    const llm = {
      async text(_prompt: unknown, options: { maxOutputTokens?: number }) {
        typed.push({ cap: options.maxOutputTokens, text: 'x' });
        // Keyed on the cap, not the call count: two angles now run at once, so
        // call order is not deterministic. The small cap answers with half a
        // JSON object, the doubled cap answers fully.
        const truncated = (options.maxOutputTokens ?? 0) <= 8_000;
        return {
          ok: true as const,
          value: {
            text: truncated ? good.slice(0, Math.floor(good.length / 2)) : good,
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单', '对账与收款'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities[0]?.angle).toBe('库存与订单');
    // A doubled-cap retry must have happened at all.
    expect(typed.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...typed.map((entry) => entry.cap ?? 0))).toBeGreaterThan(8_000);
  });

  it('retries an angle instead of failing the round on one flaky call', async () => {
    // Measured live: 3 calls, 1 answered, and the whole round still failed. A
    // provider that returns `empty` once must not end the scan.
    let calls = 0;
    const llm = {
      async text() {
        calls += 1;
        if (calls === 1) {
          return {
            ok: false as const,
            code: 'LLM_UNAVAILABLE',
            message: '所有 provider 均失败（bulk）：stub#m: empty',
          };
        }
        return {
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: [{ ...OPPORTUNITY, angle: '库存与订单' }] }),
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities).toHaveLength(1);
  });

  it('retries an angle that answered with zero ideas, then accepts the verdict', async () => {
    // Measured: one round returned 0 ideas twice before the third call produced
    // two, so a single empty answer is a coin flip, not a verdict.
    let calls = 0;
    const llm = {
      async text() {
        calls += 1;
        const ideas = calls < 3 ? [] : [{ ...OPPORTUNITY, angle: '库存与订单' }];
        return {
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: ideas }),
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities).toHaveLength(1);
    // Two empty answers were retried before the third produced an idea.
    expect(calls).toBe(3);
  });

  it('returns every qualifying idea, not one per angle', async () => {
    // The regression behind 「每次扫描都是 2 个结果」: a `usedAngles` set dropped
    // every idea after the first for its angle, so a round was capped at the
    // number of angles it planned.
    // Deliberately different workflows: the novelty gate must not be what this
    // test exercises, only the removed per-angle cap.
    const ideas = [
      {
        ...OPPORTUNITY,
        title: '跨境库存同步',
        problem: '卖家在三个平台之间手工同步库存，经常超卖',
        angle: '库存与订单',
        evidence: [{ url: 'https://example.com/post-1', quote: '愿意付费买工具' }],
      },
      {
        ...OPPORTUNITY,
        title: '诊所排班换班',
        problem: '前台用 Excel 排班，换班全靠群里吼，护士长每周熬两个晚上',
        angle: '库存与订单',
        audience: '牙科诊所',
        evidence: [{ url: 'https://example.com/post-2', quote: '愿意付费买工具' }],
      },
      {
        ...OPPORTUNITY,
        title: '报关单据套打',
        problem: '外贸单证员每票货手写报关单，错一个字段就要重跑一次窗口',
        angle: '库存与订单',
        audience: '外贸单证员',
        evidence: [{ url: 'https://example.com/post-3', quote: '愿意付费买工具' }],
      },
    ];
    const llm = {
      async text() {
        return {
          ok: true as const,
          value: {
            text: JSON.stringify({ opportunities: ideas }),
            used: STUB_USED,
            usage: { in: 1, out: 1 },
          },
        };
      },
      async structured() {
        throw new Error('unused');
      },
    } as unknown as LlmPort;

    const result = await findOpportunities({
      searchPorts: [port('ddg', [hit(1), hit(2), hit(3)])],
      queries: ['库存 同步'],
      llm,
      plan: {
        angles: ['库存与订单'],
        queries: [{ query: '库存 同步', angle: '库存与订单', language: 'zh' }],
        rationale: 'test',
        strategy: 'planned',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.opportunities).toHaveLength(3);
  });
});
