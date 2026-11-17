import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { profileDirFor } from './platform-profile';

import {
  createPlaywrightCrawler,
  type BrowserContext,
  type BrowserPage,
  type LaunchPersistent,
} from './playwright';

const article = readFileSync(
  new URL('../../../tests/fixtures/crawl/article.html', import.meta.url),
  'utf8',
);

const PAGE_URL = 'https://www.xiaohongshu.com/explore/1';

function harness(
  html: string,
  status = 200,
): {
  launch: LaunchPersistent;
  page: BrowserPage;
  context: BrowserContext;
} {
  const page: BrowserPage = {
    goto: vi.fn(async () => ({ status: () => status })),
    waitForSelector: vi.fn(async () => ({})),
    content: vi.fn(async () => html),
    close: vi.fn(async () => undefined),
  };
  const context: BrowserContext = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => undefined),
  };
  const launch = vi.fn(async () => context);
  return { launch, page, context };
}

/** A launcher that hands out one distinct context per profile directory. */
function multiProfileHarness(html: string) {
  const page: BrowserPage = {
    goto: vi.fn(async () => ({ status: () => 200 })),
    waitForSelector: vi.fn(async () => ({})),
    content: vi.fn(async () => html),
    close: vi.fn(async () => undefined),
  };
  const contexts: BrowserContext[] = [];
  const launch = vi.fn<LaunchPersistent>(async () => {
    const context: BrowserContext = {
      newPage: vi.fn(async () => page),
      close: vi.fn(async () => undefined),
    };
    contexts.push(context);
    return context;
  });
  return { launch, contexts };
}

describe('createPlaywrightCrawler', () => {
  it('opens the persistent profile and waits for DOM content only', async () => {
    const { launch, page } = harness(article);
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    const result = await crawler.crawl(PAGE_URL);

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.url).toBe(PAGE_URL);
    expect(result.snapshot.title).toContain('小红书笔记采集工具为什么总被封');
    expect(result.snapshot.text).toContain('我用 Node 写了一个小红书笔记采集脚本');
    expect(launch).toHaveBeenCalledWith('/tmp/demandx/profile', { headless: false });
    expect(page.goto).toHaveBeenCalledWith(PAGE_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
  });

  it('waits for the hydration marker before reading content', async () => {
    const { launch, page } = harness(article);
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    const result = await crawler.crawl(PAGE_URL);

    expect(page.waitForSelector).toHaveBeenCalledWith('main, article, [role="main"]', {
      timeout: 8_000,
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.settled).toBe(true);
  });

  it('honours a custom selector and settle budget', async () => {
    const { launch, page } = harness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      waitForSelector: '#note-content',
      settleTimeoutMs: 1_500,
    });

    await crawler.crawl(PAGE_URL);

    expect(page.waitForSelector).toHaveBeenCalledWith('#note-content', { timeout: 1_500 });
  });

  it('reports an unsettled page that rendered nothing instead of a snapshot', async () => {
    // The regression: a CSR social page that never hydrated was returned as
    // `ok` with 100 characters of nav/footer text. S1 stored it as a source and
    // moved to the next platform, so a run looked like it had been collected
    // when nothing had.
    // Shape taken from the live douyin shell: a nav-label list long enough for
    // Readability to keep (193 chars measured), with no sentence punctuation.
    const labels =
      '精选 推荐 AI抖音 关注 朋友 我的 直播 放映厅 短剧 下载抖音精选 客户端 壁纸 通知 消息 投稿 精选 推荐 关注 朋友 我的 直播 放映厅 短剧 下载 客户端 壁纸 通知 消息 投稿';
    const shell = `<!doctype html><html><head><title>抖音搜索</title></head><body>
      <div id="root"><p>${labels}</p><p>${labels}</p></div></body></html>`;
    const { launch, page } = harness(shell);
    (page.waitForSelector as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('page.waitForSelector: Timeout 8000ms exceeded.'), {
        name: 'TimeoutError',
      }),
    );
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    const result = await crawler.crawl('https://www.douyin.com/video/7412345678901234567');

    expect(result.status).toBe('error');
    if (result.status !== 'error') return;
    expect(result.code).toBe('TIMEOUT');
  });

  it('still returns a snapshot when the page never settles', async () => {
    const { launch, page } = harness(article);
    (page.waitForSelector as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('page.waitForSelector: Timeout 8000ms exceeded.'), {
        name: 'TimeoutError',
      }),
    );
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    const result = await crawler.crawl(PAGE_URL);

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.settled).toBe(false);
    expect(result.snapshot.text).toContain('我用 Node 写了一个小红书笔记采集脚本');
  });

  it('passes an explicit headless setting through to the launcher', async () => {
    const { launch } = harness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      headless: true,
      launch,
    });

    await crawler.crawl('https://example.com/post');

    expect(launch).toHaveBeenCalledWith('/tmp/demandx/profile', { headless: true });
  });

  it('forces a headed session for logged-in social profiles', async () => {
    const { launch } = harness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      headless: true,
      launch,
    });

    await crawler.crawl(PAGE_URL);

    expect(launch).toHaveBeenCalledWith('/tmp/demandx/profile', { headless: false });
  });

  it('reuses one context across crawls and closes a page per run', async () => {
    const { launch, page } = harness(article);
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    await crawler.crawl(PAGE_URL);
    await crawler.crawl(`${PAGE_URL}?second`);

    expect(launch).toHaveBeenCalledTimes(1);
    expect(page.close).toHaveBeenCalledTimes(2);
  });

  it('reports a challenge page instead of its content', async () => {
    const { launch } = harness('<html><body><p>请先登录，登录后查看完整内容</p></body></html>');
    // `challengeWaitMs: 0` is the no-wait path: a person is not expected to be
    // sitting in front of this window, so the wall is reported immediately.
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      challengeWaitMs: 0,
    });

    await expect(crawler.crawl(PAGE_URL)).resolves.toEqual({
      status: 'needs_human',
      reason: 'login',
      url: PAGE_URL,
    });
  });

  it('keeps the window open and resumes after the operator clears a captcha', async () => {
    // The page is a captcha on the first read and the article once a person has
    // solved it in the headed window. Nothing is clicked or filled by the
    // crawler — it only notices the wall is gone.
    const wall = '<html><body><p>请完成人机验证，拖动滑块</p></body></html>';
    const { launch, page } = harness(wall);
    let reads = 0;
    (page.content as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      reads += 1;
      return reads <= 2 ? wall : article;
    });
    const onChallenge = vi.fn();
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      challengeWaitMs: 5_000,
      challengePollMs: 5,
      onChallenge,
    });

    const result = await crawler.crawl(PAGE_URL);

    expect(onChallenge).toHaveBeenCalledWith({
      url: PAGE_URL,
      platform: 'xiaohongshu',
      reason: 'captcha',
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.text).toContain('我用 Node 写了一个小红书笔记采集脚本');
  });

  it('reads the page after a cleared challenge even though the wall served 403', async () => {
    const wall = '<html><body><p>请完成人机验证，拖动滑块</p></body></html>';
    const { launch, page } = harness(wall, 403);
    let reads = 0;
    (page.content as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? wall : article;
    });
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      challengeWaitMs: 5_000,
      challengePollMs: 5,
    });

    const result = await crawler.crawl(PAGE_URL);

    expect(result.status).toBe('ok');
  });

  it('reports the captcha when nobody clears it within the wait budget', async () => {
    const wall = '<html><body><p>请完成人机验证，拖动滑块</p></body></html>';
    const { launch } = harness(wall);
    const onChallenge = vi.fn();
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      challengeWaitMs: 30,
      challengePollMs: 5,
      onChallenge,
    });

    const result = await crawler.crawl(PAGE_URL);

    expect(onChallenge).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 'needs_human', reason: 'captcha', url: PAGE_URL });
  });

  it('never waits when the caller spent its human budget (deadline near)', async () => {
    const wall = '<html><body><p>请完成人机验证，拖动滑块</p></body></html>';
    const { launch } = harness(wall);
    const onChallenge = vi.fn();
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch,
      challengeWaitMs: 60_000,
      challengePollMs: 5,
      onChallenge,
    });

    const result = await crawler.crawl(PAGE_URL, { humanWaitMs: 0 });

    expect(onChallenge).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'needs_human', reason: 'captcha', url: PAGE_URL });
  });

  it('maps a timeout from goto to TIMEOUT', async () => {
    const page: BrowserPage = {
      goto: vi.fn(async () => {
        const error = new Error('page.goto: Timeout 30000ms exceeded.');
        error.name = 'TimeoutError';
        throw error;
      }),
      waitForSelector: vi.fn(async () => ({})),
      content: vi.fn(async () => article),
      close: vi.fn(async () => undefined),
    };
    const context: BrowserContext = {
      newPage: vi.fn(async () => page),
      close: vi.fn(async () => undefined),
    };
    const crawler = createPlaywrightCrawler({
      profileDir: '/tmp/demandx/profile',
      launch: vi.fn(async () => context),
    });

    await expect(crawler.crawl(PAGE_URL)).resolves.toEqual({
      status: 'error',
      code: 'TIMEOUT',
      url: PAGE_URL,
    });
    expect(page.close).toHaveBeenCalledTimes(1);
  });

  it('maps an HTTP error status to HTTP_ERROR after ruling out a challenge', async () => {
    const { launch } = harness('<html><body><h1>Not found</h1></body></html>', 404);
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    await expect(crawler.crawl(PAGE_URL)).resolves.toEqual({
      status: 'error',
      code: 'HTTP_ERROR',
      url: PAGE_URL,
    });
  });

  it('disposes the context and relaunches on the next crawl', async () => {
    const { launch, context } = harness(article);
    const crawler = createPlaywrightCrawler({ profileDir: '/tmp/demandx/profile', launch });

    await crawler.crawl(PAGE_URL);
    await crawler.dispose();

    expect(context.close).toHaveBeenCalledTimes(1);

    await crawler.crawl(PAGE_URL);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('launches one context per platform, even when two URLs crawl concurrently', async () => {
    const { launch } = multiProfileHarness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: (url) => profileDirFor(url, { baseDir: '/tmp/demandx-browser' }),
      launch,
    });

    await Promise.all([
      crawler.crawl('https://www.xiaohongshu.com/explore/1'),
      crawler.crawl('https://www.xiaohongshu.com/explore/2'),
    ]);

    // Concurrent URLs must share the in-flight launch, not race a second one.
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith('/tmp/demandx-browser/xiaohongshu', { headless: false });
  });

  it('uses a separate profile per platform and the fallback for other hosts', async () => {
    const { launch } = multiProfileHarness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: (url) =>
        profileDirFor(url, {
          baseDir: '/tmp/demandx-browser',
          fallback: '/tmp/demandx-browser/pipeline',
        }),
      launch,
    });

    await crawler.crawl('https://www.xiaohongshu.com/explore/1');
    await crawler.crawl('https://www.douyin.com/video/1');
    await crawler.crawl('https://zhuanlan.zhihu.com/p/1');
    await crawler.crawl('https://example.com/post');
    // A platform page seen again must not relaunch.
    await crawler.crawl('https://www.douyin.com/video/2');

    expect(launch).toHaveBeenCalledTimes(4);
    expect(launch.mock.calls.map(([dir]) => dir)).toEqual([
      '/tmp/demandx-browser/xiaohongshu',
      '/tmp/demandx-browser/douyin',
      '/tmp/demandx-browser/zhihu',
      '/tmp/demandx-browser/pipeline',
    ]);
  });

  it('disposes every launched profile context', async () => {
    const { launch, contexts } = multiProfileHarness(article);
    const crawler = createPlaywrightCrawler({
      profileDir: (url) => profileDirFor(url, { baseDir: '/tmp/demandx-browser' }),
      launch,
    });

    await crawler.crawl('https://www.xiaohongshu.com/explore/1');
    await crawler.crawl('https://www.douyin.com/video/1');
    expect(contexts).toHaveLength(2);

    await crawler.dispose();

    for (const context of contexts) {
      expect(context.close).toHaveBeenCalledTimes(1);
    }
  });
});
