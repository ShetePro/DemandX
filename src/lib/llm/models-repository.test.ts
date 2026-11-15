import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Type-only namespace imports are erased; the runtime modules are imported
// dynamically below because the db client reads DATABASE_URL at load time.
import type * as ClientModule from '@/lib/db/client';
import type * as ModelsRepositoryModule from './models-repository';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

/** Database name from a postgres URL, or '' when it cannot be parsed. */
function databaseName(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
}

// Integration tests TRUNCATE tables. Refuse to run against anything that is not
// an explicitly named `*_test` database, even if a bad URL is passed in.
if (TEST_DATABASE_URL && !databaseName(TEST_DATABASE_URL).endsWith('_test')) {
  throw new Error(
    `拒绝在非 _test 数据库上运行集成测试：${
      databaseName(TEST_DATABASE_URL) || '(无法解析数据库名)'
    }。TEST_DATABASE_URL 的库名必须以 _test 结尾。`,
  );
}

/**
 * The pure endpoint tests still need the module, and the module's db client
 * connects lazily: a placeholder URL is enough as long as no query runs. The
 * integration suite below installs the real test database first.
 */
const suite = TEST_DATABASE_URL ? describe : describe.skip;

let repo!: typeof ModelsRepositoryModule;
let client!: typeof ClientModule;

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  process.env.DATABASE_URL =
    TEST_DATABASE_URL || 'postgres://placeholder:placeholder@127.0.0.1:1/placeholder';
  repo = await import('./models-repository');
  client = await import('@/lib/db/client');
});

afterAll(async () => {
  await client.closeDb();

  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('modelsEndpointFor', () => {
  it('asks OpenCode Go for the shared inference catalogue', () => {
    expect(repo.modelsEndpointFor('openai-compatible', 'https://opencode.ai/inference/go')).toBe(
      'https://opencode.ai/inference/v1/models',
    );
  });

  it('drops the chat path a configured OpenCode base URL may carry', () => {
    expect(
      repo.modelsEndpointFor('openai-compatible', 'https://opencode.ai/inference/go/openai/v1'),
    ).toBe('https://opencode.ai/inference/v1/models');
  });

  it('finds the catalogue on the metered OpenCode endpoint too', () => {
    expect(repo.modelsEndpointFor('openai-compatible', 'https://opencode.ai/inference')).toBe(
      'https://opencode.ai/inference/v1/models',
    );
    expect(repo.modelsEndpointFor('openai-compatible', 'https://opencode.ai/inference/')).toBe(
      'https://opencode.ai/inference/v1/models',
    );
  });

  it('appends /models to an ordinary OpenAI-compatible base without doubling slashes', () => {
    expect(repo.modelsEndpointFor('openai-compatible', 'https://api.example.com/v1/')).toBe(
      'https://api.example.com/v1/models',
    );
    expect(repo.modelsEndpointFor('openai-compatible', 'https://opencode.ai/api')).toBe(
      'https://opencode.ai/api/models',
    );
  });

  it('uses Ollama’s native tags endpoint at the daemon root', () => {
    expect(repo.modelsEndpointFor('ollama', 'http://127.0.0.1:11434')).toBe(
      'http://127.0.0.1:11434/api/tags',
    );
    expect(repo.modelsEndpointFor('ollama', 'http://127.0.0.1:11434/v1/')).toBe(
      'http://127.0.0.1:11434/api/tags',
    );
  });
});

suite('refreshModels', () => {
  beforeEach(async () => {
    await client.sql.unsafe('TRUNCATE providers, provider_models RESTART IDENTITY CASCADE');
  });

  async function seedProvider(name: string, baseUrl: string): Promise<number> {
    const rows = await client.sql<{ id: number }[]>`
      insert into providers (name, kind, base_url, enabled)
      values (${name}, 'openai-compatible', ${baseUrl}, true)
      returning id
    `;
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('insert returned no id');
    return id;
  }

  it('requests /inference/v1/models for an OpenCode Go base URL', async () => {
    const providerId = await seedProvider(
      'OpenCode Go',
      'https://opencode.ai/inference/go/openai/v1',
    );
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'big-pickle' }, { id: 'glm-5.3-flash-free' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.map((model) => [model.modelId, model.availableExternally])).toEqual([
        ['big-pickle', true],
        ['glm-5.3-flash-free', false],
      ]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://opencode.ai/inference/v1/models');
    expect(init).toMatchObject({ headers: expect.any(Object) });
  });

  it('stores the published unit price so spend can be estimated later', async () => {
    const providerId = await seedProvider('OpenCode Go', 'https://opencode.ai/inference/go');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'grok-4.7', cost: { text: { input: { price: 2 }, output: { price: 6 } } } },
            { id: 'beam-free', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
            { id: 'kb-unknown' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      result.value.map((model) => [model.modelId, model.inputUsdPerMtok, model.outputUsdPerMtok]),
    ).toEqual([
      ['beam-free', 0, 0],
      ['grok-4.7', 2, 6],
      ['kb-unknown', null, null],
    ]);
  });

  it('records the published price of each discovered model', async () => {
    const providerId = await seedProvider('OpenCode Go', 'https://opencode.ai/inference/go');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            // Paid: a price the provider published.
            { id: 'grok-4.7', cost: { text: { input: { price: 2 }, output: { price: 6 } } } },
            // Free tier: a published zero price.
            { id: 'beam-free', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
            // No price field at all: unknown, not free.
            { id: 'kb-unknown' },
            // No price, but the vendor's own naming says free.
            { id: 'poolside/laguna-s-2.1-free' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(
        result.value.map((model) => [model.modelId, model.free]),
      ).toEqual([
        ['beam-free', true],
        ['grok-4.7', false],
        ['kb-unknown', null],
        ['poolside/laguna-s-2.1-free', true],
      ]);
    }
  });

  it('keeps a known price when a later listing omits it', async () => {
    const providerId = await seedProvider('OpenCode Go', 'https://opencode.ai/inference/go');
    await client.sql`
      insert into provider_models (provider_id, model_id, available_externally, source, free)
      values (${providerId}, 'beam-free', true, 'openai-compatible', true)
    `;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'beam-free' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value[0]?.free).toBe(true);
  });

  it('never re-enables a model the operator marked console-only', async () => {
    const providerId = await seedProvider('OpenCode Go', 'https://opencode.ai/inference/go');
    await client.sql`
      insert into provider_models (provider_id, model_id, available_externally, source)
      values (${providerId}, 'manually-disabled', false, 'manual')
    `;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'manually-disabled' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value[0]?.availableExternally).toBe(false);
  });

  it('drops discovered models the listing no longer returns but keeps manual ones', async () => {
    const providerId = await seedProvider('OpenCode Go', 'https://opencode.ai/inference/go');
    await client.sql`
      insert into provider_models (provider_id, model_id, available_externally, source)
      values (${providerId}, 'stale-model', true, 'openai-compatible'),
             (${providerId}, 'manual-only', true, 'manual')
    `;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'fresh-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await repo.refreshModels(providerId);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.map((model) => model.modelId)).toEqual(['fresh-model', 'manual-only']);
    }
  });

  it('keeps the OpenAI-compatible suffix for an ordinary endpoint', async () => {
    const providerId = await seedProvider('Stub', 'http://127.0.0.1:4010/v1');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'stub-model-a' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await repo.refreshModels(providerId);

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:4010/v1/models');
  });
});
