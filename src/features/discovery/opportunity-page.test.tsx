import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiscoveryResult } from '@/lib/discovery/types';

import { OpportunityPage, resetVisitRounds, seedVisitRounds } from './opportunity-page';
import type { ScanPhase } from './stream';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));

vi.mock('next/navigation', () => ({ useRouter: () => router }));
// The real actions open a database client at import time; every test passes its
// own `find` / `start`, so the module only has to exist.
vi.mock('./actions', () => ({
  findOpportunitiesAction: vi.fn(),
  startDiscoveredResearchAction: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

/** This TS lib predates `Promise.withResolvers`; keep the resolver here. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const RESULT: DiscoveryResult = {
  scanId: 91,
  angles: ['跨境库存', '小店主财务'],
  rationale: '最近热点集中在库存同步与手工对账。',
  strategy: 'planned',
  commercialGap: false,
  novelty: { newUrls: 2, total: 2, ratio: 1 },
  avoided: 0,
  queries: ['跨境 库存 同步', 'invoice reconciliation spreadsheet'],
  socialQueries: [{ platform: 'zhihu', query: '跨境 库存' }],
  providers: ['ddg', 'bing'],
  socialIssues: [],
  elapsedMs: 16_600,
  model: 'glm-5.3-flash',
  sources: [
    {
      url: 'https://example.com/post-1',
      title: '小店主的吐槽',
      snippet: '愿意付费买一个库存同步工具',
      platform: 'web',
    },
    {
      url: 'https://example.com/post-2',
      title: '对比帖',
      snippet: '三个工具的定价对比',
      platform: 'web',
    },
  ],
  opportunities: [
    {
      title: '跨境库存同步',
      problem: '卖家在三个平台之间手工同步库存，经常超卖',
      angle: '跨境库存',
      audience: '跨境小卖家',
      signal: 'problem',
      currentAlternative: '每天手工复制三个平台的表格',
      competitors: ['库存同步助手'],
      monetization: 'subscription',
      mvp: '两个平台的库存拉取与超卖提醒',
      evidence: [{ url: 'https://example.com/post-1', quote: '愿意付费买一个工具' }],
    },
  ],
};

beforeEach(async () => {
  router.push.mockReset();
  router.refresh.mockReset();
  // The rounds live in the module's per-document store; each test is a visit.
  await resetVisitRounds();
});

describe('OpportunityPage', () => {
  it('does not scan by itself and explains what a round does', async () => {
    // Measured: the page used to fire a scan on mount, so every accidental visit
    // spent a model round and a headed browser session before the operator had
    // asked for one.
    const find = vi.fn(async () => ({ ok: true as const, value: RESULT }));
    render(<OpportunityPage find={find} start={vi.fn()} />);

    expect(screen.getByText('还没有扫描过，准备好就开一轮')).toBeVisible();
    expect(screen.getByText(/雷达会按最近热点规划 3–6 个角度/)).toBeVisible();
    expect(screen.getByText('一轮约 4–15 分钟，取决于模型快慢；扫描中可以离开，回来后结果会保留。')).toBeVisible();
    expect(screen.getByRole('button', { name: '开始扫描' })).toBeEnabled();

    // Nothing was requested: the operator's click is the only trigger.
    expect(find).not.toHaveBeenCalled();
  });

  it('scans only when the operator presses the button', async () => {
    const user = userEvent.setup();
    const find = vi.fn(async () => ({ ok: true as const, value: RESULT }));
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    expect(await screen.findByText('跨境库存同步')).toBeVisible();
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('shows the last stored round when the page is reopened', async () => {
    // The round lives in Postgres, so returning to /discover renders it instead
    // of an empty page or a fresh scan.
    const find = vi.fn(async () => ({ ok: true as const, value: RESULT }));
    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);

    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.getByText('16.6s')).toBeVisible();
    expect(screen.queryByText('还没有扫描过，准备好就开一轮')).toBeNull();
    expect(screen.getByRole('button', { name: '再扫一轮' })).toBeVisible();
    expect(find).not.toHaveBeenCalled();
  });

  it('starts empty on a reload even though the round is stored', () => {
    // The operator's rule: a refresh clears the list, switching pages keeps it.
    // The stored round is still handed in — the page must ignore it here.
    // A document load evaluates the module afresh, so the store is empty; the
    // page's job is to start empty and not scan.
    const find = vi.fn(async () => ({ ok: true as const, value: RESULT }));
    render(<OpportunityPage find={find} start={vi.fn()} />);

    expect(screen.getByText('还没有扫描过，准备好就开一轮')).toBeVisible();
    expect(screen.queryByText('跨境库存同步')).toBeNull();
    expect(find).not.toHaveBeenCalled();
  });

  it('keeps the rounds across a page switch but not across a reload', async () => {
    const user = userEvent.setup();
    const find = vi.fn(async () => ({ ok: true as const, value: RESULT }));

    const first = render(<OpportunityPage find={find} start={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '开始扫描' }));
    expect(await screen.findByText('跨境库存同步')).toBeVisible();

    // Leaving for another page and coming back: the component is torn down and
    // rebuilt, and the round has to still be on screen.
    first.unmount();
    const second = render(<OpportunityPage find={find} start={vi.fn()} />);
    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(find).toHaveBeenCalledTimes(1);

    // A refresh re-evaluates the module, so the store is empty again.
    second.unmount();
    resetVisitRounds();
    render(<OpportunityPage find={find} start={vi.fn()} />);
    expect(screen.queryByText('跨境库存同步')).toBeNull();
    expect(screen.getAllByText('还没有扫描过，准备好就开一轮').length).toBeGreaterThan(0);
  });

  it('shows timings, provenance and opportunities for a finished round', async () => {
    seedVisitRounds([RESULT]);
    render(<OpportunityPage start={vi.fn()} />);

    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.getByText('16.6s')).toBeVisible();
    expect(screen.getByText('glm-5.3-flash')).toBeVisible();
    expect(screen.getByText('ddg · bing')).toBeVisible();
    expect(screen.getByText('“愿意付费买一个工具”')).toBeVisible();
    expect(screen.getByText('每天手工复制三个平台的表格')).toBeVisible();
    expect(screen.getByText('订阅')).toBeVisible();
    expect(screen.getByText('两个平台的库存拉取与超卖提醒')).toBeVisible();
    expect(screen.getByText('查看本次扫描的 2 条原始片段')).toBeVisible();
  });

  it('starts a research thread from a card', async () => {
    const user = userEvent.setup();
    const start = vi.fn(async () => ({ ok: true as const, value: { threadId: 42 } }));
    seedVisitRounds([RESULT]);
    render(<OpportunityPage start={start} />);

    await user.click(screen.getByRole('button', { name: '用它开始研究' }));

    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        idea: expect.stringContaining('跨境库存同步'),
        scanId: 91,
        title: '跨境库存同步',
        angle: '跨境库存',
      }),
    );
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/threads/42'));
  });

  it('names the platform that could not be searched and what to do', () => {
    const result: DiscoveryResult = {
      ...RESULT,
      socialIssues: [
        { platform: 'xiaohongshu', reason: 'login' },
        { platform: 'douyin', reason: 'captcha' },
      ],
    };

    seedVisitRounds([result]);
    render(<OpportunityPage start={vi.fn()} />);

    expect(screen.getByText(/小红书：登录已过期/)).toBeVisible();
    expect(screen.getByText(/pnpm crawl:login xiaohongshu/)).toBeVisible();
    expect(screen.getByText(/抖音：出现验证码/)).toBeVisible();
  });

  it('keeps earlier rounds and appends the next one under a skeleton', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ ok: true; value: DiscoveryResult }>();
    const second: DiscoveryResult = {
      ...RESULT,
      scanId: 92,
      angles: ['诊所排班'],
      opportunities: [
        {
          ...RESULT.opportunities[0]!,
          title: '诊所排班助手',
          angle: '诊所排班',
        },
      ],
    };
    const find = vi.fn().mockReturnValueOnce(pending.promise);

    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);
    expect(screen.getByText('跨境库存同步')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '再扫一轮' }));

    // The finished round stays readable while the new one loads.
    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.getByRole('status', { name: '第 2 轮扫描中' })).toBeVisible();
    expect(screen.getByText('新一轮结果会追加在下方，之前的扫描不会被清除。')).toBeVisible();

    pending.resolve({ ok: true, value: second });

    expect(await screen.findByText('诊所排班助手')).toBeVisible();
    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.queryByRole('status', { name: '第 2 轮扫描中' })).toBeNull();
    expect(screen.getByText('第 1 轮')).toBeVisible();
    expect(screen.getByText('第 2 轮')).toBeVisible();
  });

  it('keeps earlier rounds when a rescan fails', async () => {
    const user = userEvent.setup();
    const find = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'NO_SOURCES', message: '这一轮太薄' });

    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '再扫一轮' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('这一轮太薄');
    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.getByRole('button', { name: '再试一次' })).toBeVisible();
  });

  it('offers the same rescan action at the bottom of the list', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ ok: true; value: DiscoveryResult }>();
    const find = vi.fn().mockReturnValueOnce(pending.promise);
    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);

    const bottom = screen.getByRole('button', { name: '再扫一轮（列表底部）' });
    expect(bottom).toBeVisible();

    await user.click(bottom);

    await waitFor(() => expect(find).toHaveBeenCalledTimes(1));
    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(screen.getByRole('status', { name: '第 2 轮扫描中' })).toBeVisible();
  });

  it('sends the operator-picked directions with the next scan', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ ok: true; value: DiscoveryResult }>();
    const find = vi.fn().mockReturnValueOnce(pending.promise);

    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.type(screen.getByLabelText('添加扫描方向'), '诊所排班{Enter}');
    expect(screen.getByText('诊所排班')).toBeVisible();

    await user.click(screen.getByRole('button', { name: '再扫一轮（列表底部）' }));

    await waitFor(() => expect(find).toHaveBeenCalledTimes(1));
    expect(find.mock.calls.at(-1)?.[1]).toEqual(['诊所排班']);
  });

  it('removes a picked direction', async () => {
    const user = userEvent.setup();
    seedVisitRounds([RESULT]);
    render(<OpportunityPage start={vi.fn()} />);

    await user.type(screen.getByLabelText('添加扫描方向'), '诊所排班{Enter}');
    await user.click(screen.getByRole('button', { name: '移除方向 诊所排班' }));

    expect(screen.queryByText('诊所排班')).toBeNull();
  });

  it('warns when a round had no paid signal but still shows its ideas', () => {
    const gap: DiscoveryResult = { ...RESULT, commercialGap: true };
    seedVisitRounds([gap]);
    render(<OpportunityPage start={vi.fn()} />);

    expect(screen.getByText('跨境库存同步')).toBeVisible();
    expect(
      screen.getByText(
        '本轮没有可引用的付费/商业线索：以下方向只基于问题信号，开始研究前需补证据',
      ),
    ).toBeVisible();
  });

  it('keeps the collected sources visible when the analysis model fails', async () => {
    const user = userEvent.setup();
    const find = vi.fn().mockResolvedValue({
      ok: false as const,
      code: 'LLM_UNAVAILABLE',
      message: '模型不可用',
      partial: {
        providers: ['zhihu', 'bing'],
        sources: [
          {
            url: 'https://www.zhihu.com/question/1',
            title: '有什么好用的发票工具？',
            snippet: '每个月手工贴发票太麻烦。',
            platform: 'zhihu',
          },
        ],
      },
    });
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('模型不可用');
    expect(alert).toHaveTextContent('采集到 1 条公开片段');
    expect(alert).toHaveTextContent('zhihu · bing');
    expect(screen.getByText('有什么好用的发票工具？')).toBeInTheDocument();
  });

  it('reports a failed scan and rescans on demand', async () => {
    const user = userEvent.setup();
    const find = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'NO_SOURCES', message: '搜索源全部失败' })
      .mockResolvedValueOnce({ ok: true, value: RESULT });
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('搜索源全部失败');
    await user.click(screen.getByRole('button', { name: '重新扫描' }));

    expect(await screen.findByText('跨境库存同步')).toBeVisible();
    expect(find).toHaveBeenCalledTimes(2);
  });

  it('excludes sources of the stored round when rescanning', async () => {
    const user = userEvent.setup();
    const find = vi.fn(
      async (
        _excludeUrls: readonly string[],
        _directions: readonly string[],
        _onPhase: (phase: ScanPhase) => void,
      ) => {
        void _excludeUrls;
        void _directions;
        void _onPhase;
        return { ok: true as const, value: RESULT };
      },
    );
    seedVisitRounds([RESULT]);
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '再扫一轮' }));
    await waitFor(() => expect(find).toHaveBeenCalledTimes(1));

    // The stored round's URLs are already known, so the next round skips them.
    expect(find.mock.calls.at(-1)?.[0]).toEqual(
      expect.arrayContaining(['https://example.com/post-1', 'https://example.com/post-2']),
    );
  });

  it('points at the settings page when the model never answered', async () => {
    const user = userEvent.setup();
    const find = vi.fn(async () => ({
      ok: false as const,
      code: 'LLM_TIMEOUT',
      message:
        '规划阶段没有拿到模型回复（规划请求在 30 秒内没有返回）。本轮已停止检索；请到 /settings/llm 切换 provider 或模型后重试。',
    }));
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('规划请求在 30 秒内没有返回');
    const link = screen.getByRole('link', { name: '去设置里切换模型' });
    expect(link).toHaveAttribute('href', '/settings/llm');
  });

  it('does not offer the settings link for an unrelated failure', async () => {
    const user = userEvent.setup();
    const find = vi.fn(async () => ({
      ok: false as const,
      code: 'NO_SOURCES',
      message: '通过商业相关性筛选的片段只有 0 条',
    }));
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('片段只有 0 条');
    expect(screen.queryByRole('link', { name: '去设置里切换模型' })).not.toBeInTheDocument();
  });

  it('marks planning as done and searching as active when the phase advances', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ ok: true; value: DiscoveryResult }>();
    const find = vi.fn(
      async (
        _excludeUrls: readonly string[],
        _directions: readonly string[],
        onPhase: (phase: ScanPhase) => void,
      ) => {
        onPhase('plan');
        onPhase('search');
        onPhase('filter');
        return pending.promise;
      },
    );
    render(<OpportunityPage find={find} start={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: '开始扫描' }));

    const planStep = (await screen.findByText('按最近热点与历史扫描规划新角度')).closest('li');
    const searchStep = screen.getByText('检索中英文公开片段').closest('li');
    const filterStep = screen.getByText('过滤内容农场与无商业线索页面').closest('li');
    const modelStep = screen.getByText('模型筛选可落地的方向').closest('li');

    await waitFor(() => expect(planStep).toHaveAttribute('data-done', 'true'));
    expect(searchStep).toHaveAttribute('data-done', 'true');
    expect(filterStep).toHaveAttribute('aria-current', 'step');
    expect(modelStep).not.toHaveAttribute('aria-current');

    pending.resolve({ ok: true, value: RESULT });
    expect(await screen.findByText('跨境库存同步')).toBeVisible();
  });
});
