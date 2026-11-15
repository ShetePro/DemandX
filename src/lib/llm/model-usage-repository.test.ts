import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Dynamic imports are required here: the db client reads DATABASE_URL when the
// module is first evaluated, and the suite must install the test URL first.
import type * as ClientModule from '@/lib/db/client';
import type * as RepositoryModule from './model-usage-repository';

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

const NOW = new Date('2026-11-15T12:00:00Z');

async function seedCall(input: {
  providerId: number | null;
  model: string | null;
  prompt: number;
  completion: number;
  at: Date;
}): Promise<void> {
  await client.sql`
    insert into api_calls (provider_id, model, kind, prompt_tokens, completion_tokens, created_at)
    values (${input.providerId}, ${input.model}, 'openai-compatible',
            ${input.prompt}, ${input.completion}, ${input.at.toISOString()})
  `;
}

suite('readModelUsage', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    repo = await import('./model-usage-repository');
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

  it('aggregates calls and tokens per provider and model', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedCall({ providerId, model: 'glm-5.3-flash', prompt: 100, completion: 20, at: NOW });
    await seedCall({ providerId, model: 'glm-5.3-flash', prompt: 50, completion: 10, at: NOW });
    await seedCall({ providerId, model: 'grok-4.7', prompt: 300, completion: 90, at: NOW });

    const result = await repo.readModelUsage('all', NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.models.map((row) => row.model)).toEqual(['grok-4.7', 'glm-5.3-flash']);
    expect(result.value.models[1]).toMatchObject({
      providerId,
      providerName: 'OpenCode Go',
      calls: 2,
      promptTokens: 150,
      completionTokens: 30,
    });
    expect(result.value.models[1]?.lastCallAt?.toISOString()).toBe(NOW.toISOString());
  });

  it('keeps the same model id on two providers as two rows', async () => {
    const first = await seedProvider('Provider A');
    const second = await seedProvider('Provider B');
    await seedCall({ providerId: first, model: 'shared-model', prompt: 10, completion: 1, at: NOW });
    await seedCall({ providerId: second, model: 'shared-model', prompt: 20, completion: 2, at: NOW });

    const result = await repo.readModelUsage('all', NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const shared = result.value.models.filter((row) => row.model === 'shared-model');
    expect(shared).toHaveLength(2);
    expect(shared.map((row) => row.providerName).sort()).toEqual(['Provider A', 'Provider B']);
  });

  it('is bounded by the selected range, not by a fixed day count', async () => {
    const providerId = await seedProvider('OpenCode Go');
    const older = new Date(NOW.getTime() - 40 * 24 * 60 * 60 * 1000);
    await seedCall({ providerId, model: 'older-model', prompt: 999, completion: 999, at: older });
    await seedCall({ providerId, model: 'new-model', prompt: 1, completion: 1, at: NOW });

    const month = await repo.readModelUsage('month', NOW);

    expect(month.ok).toBe(true);
    if (!month.ok) return;
    expect(month.value.models.map((row) => row.model)).toEqual(['new-model']);

    // 全部 has no lower bound, so the older call comes back.
    const all = await repo.readModelUsage('all', NOW);

    expect(all.ok).toBe(true);
    if (!all.ok) return;
    expect(all.value.models.map((row) => row.model).sort()).toEqual([
      'new-model',
      'older-model',
    ]);
    expect(all.value.oldest).toBe('2026-10-06');
  });

  it('buckets 今日 by hour so a single day still has an axis', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedCall({ providerId, model: 'glm-5.3-flash', prompt: 7, completion: 3, at: NOW });

    const result = await repo.readModelUsage('today', NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The bucket is the *local* hour: 12:00Z is 20:00 in the host zone this
    // suite runs in (Asia/Shanghai), and the page labels local hours.
    expect(result.value.daily).toEqual([
      {
        date: expect.stringMatching(/^2026-11-15 \d{2}:00$/),
        model: 'glm-5.3-flash',
        promptTokens: 7,
        completionTokens: 3,
      },
    ]);
  });

  it('labels a row whose provider was deleted instead of dropping it', async () => {
    await seedCall({ providerId: null, model: 'orphan-model', prompt: 5, completion: 5, at: NOW });

    const result = await repo.readModelUsage('all', NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.models[0]).toMatchObject({
      providerId: null,
      providerName: null,
      model: 'orphan-model',
      calls: 1,
    });
  });

  it('keeps a day with no calls out of the daily rows rather than inventing one', async () => {
    const providerId = await seedProvider('OpenCode Go');
    await seedCall({ providerId, model: 'glm-5.3-flash', prompt: 7, completion: 3, at: NOW });

    const result = await repo.readModelUsage('all', NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.daily).toEqual([
      { date: '2026-11-15', model: 'glm-5.3-flash', promptTokens: 7, completionTokens: 3 },
    ]);
  });
});
