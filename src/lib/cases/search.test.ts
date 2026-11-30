import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type * as ClientModule from '@/lib/db/client';
import type * as SearchModule from './search';

/**
 * The library is shared precedent, so its retrieval rules matter more than its
 * parsers: a case that matches a keyword must be findable by the *direct*
 * words a user would type, and a revenue filter must not let a row with an
 * unstated figure look like "$0".
 */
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
    `拒绝在非 _test 数据库上运行集成测试：${databaseName(TEST_DATABASE_URL) || '(无法解析数据库名)'}`,
  );
}

const suite = TEST_DATABASE_URL ? describe : describe.skip;

let search!: typeof SearchModule;
let client!: typeof ClientModule;
const previousDatabaseUrl = process.env.DATABASE_URL;

suite('case library search', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    search = await import('./search');
    client = await import('@/lib/db/client');
  });

  afterAll(async () => {
    await client.closeDb();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  });

  beforeEach(async () => {
    await client.sql.unsafe('TRUNCATE case_studies RESTART IDENTITY CASCADE');
  });

  async function seed(row: {
    source: string;
    slug: string;
    title: string;
    summary: string | null;
    category: string | null;
    businessModel: string | null;
    revenueMonth: number | null;
    customers: number | null;
  }): Promise<void> {
    await client.sql`
      INSERT INTO case_studies (url, source, slug, title, source_kind, summary, category,
        business_model, revenue_month, customers, snapshot_hash, fetched_at)
      VALUES (${`https://example.com/${row.source}/${row.slug}`}, ${row.source}, ${row.slug},
        ${row.title}, 'story', ${row.summary}, ${row.category}, ${row.businessModel},
        ${row.revenueMonth === null ? null : row.revenueMonth.toFixed(2)}, ${row.customers},
        'hash', now())
    `;
  }

  it('finds a case by the words a user would type', async () => {
    await seed({
      source: 'starterstory',
      slug: 'invoice-helper',
      title: 'Invoicing for freelancers',
      summary: 'A tool that chases unpaid invoices automatically',
      category: 'SaaS',
      businessModel: 'Subscription',
      revenueMonth: 12_000,
      customers: 300,
    });

    const found = await search.searchCases({ q: 'invoice' });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.value).toHaveLength(1);
    expect(found.value[0]?.title).toBe('Invoicing for freelancers');
    // The headline is what the chat quotes, so it must carry the money facts.
    expect(found.value[0]?.headline).toContain('$12,000/mo');
    expect(found.value[0]?.headline).toContain('300 customers');
  });

  it('ranks a closer match above a weaker one instead of demanding every word', async () => {
    await seed({
      source: 'starterstory',
      slug: 'a',
      title: 'Invoicing for freelancers',
      summary: null,
      category: null,
      businessModel: null,
      revenueMonth: 1000,
      customers: null,
    });
    await seed({
      source: 'starterstory',
      slug: 'b',
      title: 'Inventory sync for Shopify',
      summary: null,
      category: null,
      businessModel: null,
      revenueMonth: 2000,
      customers: null,
    });

    // Both words hit the first row; the second matches none of them.
    const found = await search.searchCases({ q: 'invoice freelancer' });
    if (!found.ok) throw new Error(found.message);
    expect(found.value.map((hit) => hit.title)).toEqual(['Invoicing for freelancers']);

    // A question-shaped query (what the model actually sends) still finds the
    // closest precedent rather than returning nothing.
    const question = await search.searchCases({ q: 'invoicing for freelance designers' });
    if (!question.ok) throw new Error(question.message);
    expect(question.value[0]?.title).toBe('Invoicing for freelancers');
  });

  it('does not let one loose stem carry a two-word query', async () => {
    // 「invoice accounting」 matched an email-template story because `accounting`
    // stems to `account` and the prose said "account interface". Two-word
    // queries now need both words.
    await seed({
      source: 'starterstory',
      slug: 'email',
      title: 'Email template SaaS',
      summary: 'We redesigned the account interface for enterprises',
      category: null,
      businessModel: null,
      revenueMonth: 500_000,
      customers: null,
    });

    const found = await search.searchCases({ q: 'invoice accounting' });
    if (!found.ok) throw new Error(found.message);
    expect(found.value).toEqual([]);
  });

  it('filters by minimum revenue without treating an unstated figure as zero', async () => {
    await seed({
      source: 'indiehackers',
      slug: 'rich',
      title: 'Rich tool',
      summary: null,
      category: null,
      businessModel: 'Subscription',
      revenueMonth: 90_000,
      customers: null,
    });
    await seed({
      source: 'indiehackers',
      slug: 'unstated',
      title: 'Unknown revenue tool',
      summary: null,
      category: null,
      businessModel: null,
      revenueMonth: null,
      customers: null,
    });

    const found = await search.searchCases({ minRevenue: 10_000 });
    if (!found.ok) throw new Error(found.message);
    expect(found.value.map((hit) => hit.title)).toEqual(['Rich tool']);
  });

  it('orders by revenue so a proven business comes first', async () => {
    await seed({
      source: 'baremetrics',
      slug: 'small',
      title: 'Small saas',
      summary: null,
      category: null,
      businessModel: 'Subscription',
      revenueMonth: 500,
      customers: 5,
    });
    await seed({
      source: 'baremetrics',
      slug: 'big',
      title: 'Big saas',
      summary: null,
      category: null,
      businessModel: 'Subscription',
      revenueMonth: 80_000,
      customers: 900,
    });

    const found = await search.searchCases({});
    if (!found.ok) throw new Error(found.message);
    expect(found.value.map((hit) => hit.title)).toEqual(['Big saas', 'Small saas']);
  });

  it('reports coverage per source for the empty-state copy', async () => {
    await seed({
      source: 'starterstory',
      slug: 'one',
      title: 'With revenue',
      summary: null,
      category: null,
      businessModel: null,
      revenueMonth: 1000,
      customers: null,
    });
    await seed({
      source: 'indiehackers',
      slug: 'two',
      title: 'Without revenue',
      summary: null,
      category: null,
      businessModel: null,
      revenueMonth: null,
      customers: null,
    });

    const stats = await search.caseLibraryStats();
    if (!stats.ok) throw new Error(stats.message);
    expect(stats.value).toMatchObject({
      total: 2,
      withRevenue: 1,
      bySource: { starterstory: 1, indiehackers: 1 },
    });
  });
});
