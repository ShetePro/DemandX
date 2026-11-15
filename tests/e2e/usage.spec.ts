import { expect, test } from '@playwright/test';

import { closeDb, purgeApiCallsByModel, seedApiCalls } from './helpers/db';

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
    await closeDb();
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
