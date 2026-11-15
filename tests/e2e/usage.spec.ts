import { expect, test } from '@playwright/test';

import {
  closeDb,
  purgeApiCallsByModel,
  purgeProvidersByPrefix,
  seedApiCalls,
  seedPricedProvider,
  seedProviderCall,
} from './helpers/db';

/**
 * `/settings/usage` reads the real `api_calls` ledger. The suite seeds its own
 * rows under a model prefix, asserts the numbers the page derives from them, and
 * deletes exactly those rows again — the shared database keeps its history, and
 * the assertion does not depend on other runs having happened.
 *
 * Seeded rows carry `provider_id = null` on purpose: that is also the shape a
 * real row takes after its provider is deleted, so the page must label it rather
 * than drop it.
 */

const MODEL_PREFIX = 'e2e-usage-';
const HEAVY = `${MODEL_PREFIX}heavy`;
const LIGHT = `${MODEL_PREFIX}light`;

/**
 * Priced rows need a real provider: the price is joined from `provider_models`,
 * so a `provider_id = null` call can never be priced. $2 / $6 per Mtok makes the
 * arithmetic checkable by hand (1M in + 1M out = $8).
 */
const PROVIDER_NAME = 'e2e-usage-priced';
const PRICED_MODEL = `${MODEL_PREFIX}priced`;

test.describe('用量页', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  test.beforeEach(async () => {
    await purgeApiCallsByModel(`${MODEL_PREFIX}%`);
    await seedApiCalls([
      { model: HEAVY, prompt: 300_000, completion: 100_000 },
      { model: HEAVY, prompt: 200_000, completion: 0 },
      { model: LIGHT, prompt: 1_000, completion: 500 },
    ]);
  });

  test.afterAll(async () => {
    await purgeApiCallsByModel(`${MODEL_PREFIX}%`);
    await purgeProvidersByPrefix(`${PROVIDER_NAME}%`);
    await closeDb();
  });

  test('按公布单价估算成本，未公布价格的模型不按 0 计', async ({ page }) => {
    await purgeProvidersByPrefix(`${PROVIDER_NAME}%`);
    const providerId = await seedPricedProvider({
      name: PROVIDER_NAME,
      modelId: PRICED_MODEL,
      inputUsdPerMtok: '2',
      outputUsdPerMtok: '6',
    });
    await seedProviderCall({
      providerId,
      model: PRICED_MODEL,
      prompt: 1_000_000,
      completion: 1_000_000,
    });

    await page.goto('/settings/usage');

    const priced = page.getByRole('row', { name: new RegExp(PRICED_MODEL) });
    await expect(priced).toContainText('$2.00 / $6.00');
    await expect(priced).toContainText('$8.00');

    // The seeded unpriced rows (provider_id = null) have no price to join, so
    // they must read 未知 rather than being priced at zero.
    const unpriced = page.getByRole('row', { name: new RegExp(HEAVY) });
    await expect(unpriced).toContainText('未知');

    // The page summary is a partial sum and says how much it omits.
    await expect(page.getByText(/个模型无价格/)).toBeVisible();

    // The provider panel carries the same estimate and its coverage warning.
    const panel = page.getByRole('region', { name: PROVIDER_NAME });
    await expect(panel).toContainText('本月支出按公布单价估算');
  });

  test('按模型汇总次数与 token', async ({ page }) => {
    await page.goto('/settings/usage');

    await expect(page.getByRole('heading', { name: '用量', level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '设置' }).getByRole('link', { name: '用量' })).toHaveAttribute('aria-current', 'page');

    const heavy = page.getByRole('row', { name: new RegExp(HEAVY) });
    // 300k+200k in, 100k+0 out; the table shows 次数 2 as well.
    await expect(heavy).toContainText('2');
    await expect(heavy).toContainText('500.0k');
    await expect(heavy).toContainText('100.0k');
    await expect(heavy).toContainText('600.0k');
    await expect(heavy).toContainText('（provider 已删除）');

    const light = page.getByRole('row', { name: new RegExp(LIGHT) });
    await expect(light).toContainText('1.5k');
    // 550k of 551.5k is 99.7%; the page rounds to whole percent.
    await expect(heavy).toContainText('100%');
  });

  test('图画的是同一批数据', async ({ page }) => {
    await page.goto('/settings/usage');

    await expect(page.getByRole('img', { name: '每日 token 用量折线图' })).toBeVisible();
    await expect(page.getByRole('img', { name: '每个模型的 token 用量柱状图' })).toBeVisible();

    // Both seeds are on the chart: at least two lines (real rows in the shared
    // database may add more) and one bar series per token direction.
    expect(await page.locator('.recharts-line').count()).toBeGreaterThanOrEqual(2);
    await expect(page.locator('.recharts-bar')).toHaveCount(2);
  });

  test('侧边栏进入用量页', async ({ page }) => {
    await page.goto('/settings/llm');
    await page.getByRole('link', { name: '用量' }).click();

    await expect(page).toHaveURL(/\/settings\/usage$/);
    await expect(page.getByText('按模型统计最近 30 天', { exact: false })).toBeVisible();
  });
});
