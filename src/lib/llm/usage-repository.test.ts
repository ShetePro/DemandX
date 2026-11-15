import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Dynamic imports are required here: the db client reads DATABASE_URL when the
// module is first evaluated, and the suite must install the test URL first.
import type * as ClientModule from '@/lib/db/client';
import type * as RepositoryModule from './usage-repository';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

function databaseName(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
}

if (TEST_DATABASE_URL && !databaseName(TEST_DATABASE_URL).endsWith('_test')) {
  throw new Error(
    '拒绝在非 _test 数据库上运行集成测试：TEST_DATABASE_URL 的库名必须以 _test 结尾。',
  );
}

const suite = TEST_DATABASE_URL ? describe : describe.skip;

let repo!: typeof RepositoryModule;
let client!: typeof ClientModule;
const previous = process.env.DATABASE_URL;

/** Mid-month so "this month" has room on both sides. */
const NOW = new Date('2026-11-15T12:00:00Z');
const MONTH_START = new Date('2026-11-01T00:00:00.000Z');

suite('getProviderUsage spend estimate', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    repo = await import('./usage-repository');
    client = await import('@/lib/db/client');
  });

  afterAll(async () => {
    await client.closeDb();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });

  beforeEach(async () => {
    await client.sql.unsafe(
      'TRUNCATE api_calls, provider_usage, llm_chains, provider_models, providers RESTART IDENTITY CASCADE',
    );
  });

  async function seedProvider(name: string): Promise<number> {
    const rows = await client.sql<{ id: number }[]>`
      insert into providers (name, kind, base_url, enabled)
      values (${name}, 'openai-compatible', 'https://example.test/v1', true)
      returning id
    `;
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('provider insert returned no row');
    return id;
  }

  async function seedModel(
    providerId: number,
    modelId: string,
    price: { input: string | null; output: string | null },
  ): Promise<void> {
    await client.sql`
      insert into provider_models
        (provider_id, model_id, source, free, input_usd_per_mtok, output_usd_per_mtok)
      values (${providerId}, ${modelId}, 'openai-compatible', false,
              ${price.input}, ${price.output})
    `;
  }

  async function seedCall(
    providerId: number,
    model: string,
    prompt: number,
    completion: number,
    at: Date,
  ): Promise<void> {
    await client.sql`
      insert into api_calls (provider_id, model, kind, prompt_tokens, completion_tokens, created_at)
      values (${providerId}, ${model}, 'openai-compatible', ${prompt}, ${completion},
              ${at.toISOString()})
    `;
  }

  /**
   * A monthly `provider_usage` counter, deliberately *disagreeing* with the
   * ledger: the panel must read the month from `api_calls` alone, so a stale
   * counter cannot produce "0 次" beside a non-zero estimate.
   */
  async function seedMonthCounter(providerId: number, requests: number): Promise<void> {
    await client.sql`
      insert into provider_usage
        (provider_id, "window", window_start, requests, prompt_tokens, completion_tokens, allowance_usd)
      values (${providerId}, 'monthly', ${MONTH_START.toISOString()}, ${requests}, 0, 0, 0)
    `;
  }

  it('reads the month from the ledger, not from a stale window counter', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedModel(providerId, 'grok-4.7', { input: '2', output: '6' });
    // The counter claims 99 requests; the ledger holds exactly one call.
    await seedMonthCounter(providerId, 99);
    await seedCall(providerId, 'grok-4.7', 1_000_000, 0, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyRequests).toBe(1);
    expect(summary?.monthlyPromptTokens).toBe(1_000_000);
    expect(summary?.monthlyEstimatedUsd).toBeCloseTo(2, 6);
  });

  it('prices the month from the ledger at the published unit price', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedModel(providerId, 'grok-4.7', { input: '2', output: '6' });
    await seedMonthCounter(providerId, 2);
    // 1M input @ $2 + 1M output @ $6 = $8.
    await seedCall(providerId, 'grok-4.7', 1_000_000, 1_000_000, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBeCloseTo(8, 6);
    expect(summary?.monthlyUnpricedCalls).toBe(0);
  });

  it('counts unpriced calls separately instead of pricing them at zero', async () => {
    const providerId = await seedProvider('CommandCode');
    await seedModel(providerId, 'grok-4.7', { input: '2', output: '6' });
    await seedModel(providerId, 'no-price-model', { input: null, output: null });
    await seedMonthCounter(providerId, 2);
    await seedCall(providerId, 'grok-4.7', 1_000_000, 0, NOW);
    await seedCall(providerId, 'no-price-model', 500_000, 500_000, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBeCloseTo(2, 6);
    expect(summary?.monthlyUnpricedCalls).toBe(1);
  });

  it('reports unknown when no call in the month has a price', async () => {
    const providerId = await seedProvider('CommandCode');
    await seedModel(providerId, 'no-price-model', { input: null, output: null });
    await seedMonthCounter(providerId, 1);
    await seedCall(providerId, 'no-price-model', 10_000, 10_000, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBeNull();
    expect(summary?.monthlyUnpricedCalls).toBe(1);
  });

  it('costs a published free tier at exactly zero', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedModel(providerId, 'beam-free', { input: '0', output: '0' });
    await seedMonthCounter(providerId, 1);
    await seedCall(providerId, 'beam-free', 900_000, 100_000, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBe(0);
    expect(summary?.monthlyUnpricedCalls).toBe(0);
  });

  it('ignores calls from previous months', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedModel(providerId, 'grok-4.7', { input: '2', output: '6' });
    await seedMonthCounter(providerId, 1);
    const lastMonth = new Date('2026-10-31T23:00:00Z');
    await seedCall(providerId, 'grok-4.7', 5_000_000, 5_000_000, lastMonth);
    await seedCall(providerId, 'grok-4.7', 1_000_000, 0, NOW);

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBeCloseTo(2, 6);
  });

  it('returns null rather than zero for a provider with no calls this month', async () => {
    const providerId = await seedProvider('Idle');

    const result = await repo.getProviderUsage(NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const summary = result.value.find((entry) => entry.providerId === providerId);
    expect(summary?.monthlyEstimatedUsd).toBeNull();
    expect(summary?.monthlyUnpricedCalls).toBe(0);
  });
});
