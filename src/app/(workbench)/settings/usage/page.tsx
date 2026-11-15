import { PageHeader } from '@/components/common/page-header';
import { SettingsTabs } from '@/components/shell/settings-tabs';
import { ModelUsageTable } from '@/features/settings/usage/model-usage-table';
import { ProviderUsagePanel } from '@/features/settings/usage/provider-usage-panel';
import { UsageBarChart, UsageLineChart } from '@/features/settings/usage/usage-charts';
import { UsageRangeTabs } from '@/features/settings/usage/usage-range-tabs';
import {
  BAR_CHART_LIMIT,
  USAGE_RANGE_LABELS,
  bucketKeys,
  bucketLabel,
  buildDailySeries,
  estimateTotal,
  parseUsageRange,
  rangeBucket,
  rankByTokens,
  topModels,
} from '@/lib/llm/model-usage';
import { readModelUsage } from '@/lib/llm/model-usage-repository';
import { getProviderUsage } from '@/lib/llm/usage-repository';
import { listProviders } from '@/lib/llm/repository';
import type { ProviderUsageSummary, Result } from '@/lib/llm/types';
import { formatCompactNumber, formatUsdAmount } from '@/lib/utils/format';

export const dynamic = 'force-dynamic';

type SearchParams = Promise<{ range?: string | string[] | undefined }>;

/**
 * What each range covers, in the words the header uses. Kept next to the tabs so
 * the description and the filter cannot drift apart.
 */
const RANGE_COPY: Readonly<Record<string, string>> = {
  all: '全部已记录调用',
  today: '今日 00:00 起（按小时分桶）',
  week: '本周一 00:00 起',
  month: '本月 1 日起',
};

const EMPTY_USAGE: ProviderUsageSummary = {
  providerId: 0,
  fiveHourRequests: 0,
  weeklyRequests: 0,
  monthlyRequests: 0,
  monthlyPromptTokens: 0,
  monthlyCompletionTokens: 0,
  monthlyEstimatedUsd: null,
  monthlyUnpricedCalls: 0,
};

function errorMessage(result: Result<unknown>): string | null {
  return result.ok ? null : result.message;
}

/**
 * Token accounting per model. The ledger (`api_calls`) is the only source: the
 * rolling provider windows answer "how close is the quota", while this page
 * answers "which model is eating the budget" — a question the window counters
 * cannot answer, because they aggregate every model into one provider.
 */
export default async function UsageSettingsPage({ searchParams }: { searchParams: SearchParams }) {
  const range = parseUsageRange((await searchParams).range);
  const bucket = rangeBucket(range);

  const [providersResult, providerUsageResult, modelUsageResult] = await Promise.all([
    listProviders(),
    getProviderUsage(),
    readModelUsage(range),
  ]);

  const errors = [
    errorMessage(providersResult),
    errorMessage(providerUsageResult),
    errorMessage(modelUsageResult),
  ].filter((message): message is string => message !== null);

  const providers = providersResult.ok ? providersResult.value : [];
  const providerUsage = providerUsageResult.ok ? providerUsageResult.value : [];
  const report = modelUsageResult.ok ? modelUsageResult.value : null;

  const models = report === null ? [] : rankByTokens(report.models);
  const calls = models.reduce((sum, row) => sum + row.calls, 0);
  const promptTokens = models.reduce((sum, row) => sum + row.promptTokens, 0);
  const completionTokens = models.reduce((sum, row) => sum + row.completionTokens, 0);
  const total = promptTokens + completionTokens;
  const estimate = estimateTotal(models);

  const series = topModels(models);
  const dates =
    report === null ? [] : bucketKeys(range, new Date(), report.oldest ?? undefined);
  const dailyRows = report === null ? [] : buildDailySeries(report.daily, series, dates);
  const axisLabels = new Map(dates.map((key) => [key, bucketLabel(range, key)]));
  const hasOther = models.length > series.length;
  const chartSeries = hasOther ? [...series, '其他模型'] : series;
  const barRows = models.slice(0, BAR_CHART_LIMIT).map((row) => ({
    model: row.model,
    promptTokens: row.promptTokens,
    completionTokens: row.completionTokens,
  }));

  return (
    <div className="mx-auto max-w-[1200px] p-6">
      <PageHeader
        title="用量"
        description={`按模型统计调用与 token（${RANGE_COPY[range] ?? range}）；数据来自本机 api_calls 明细`}
      />
      <SettingsTabs />
      <UsageRangeTabs current={range} />

      {errors.length > 0 ? (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-1 rounded-xl border border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger"
        >
          {errors.map((message) => (
            <p key={message}>{message}</p>
          ))}
        </div>
      ) : null}

      <dl className="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-sm">
          <dt className="text-[11px] text-faint">调用次数</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">{calls}</dd>
        </div>
        <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-sm">
          <dt className="text-[11px] text-faint">输入 token</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {formatCompactNumber(promptTokens)}
          </dd>
        </div>
        <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-sm">
          <dt className="text-[11px] text-faint">输出 token</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {formatCompactNumber(completionTokens)}
          </dd>
        </div>
        <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-sm">
          <dt className="text-[11px] text-faint">覆盖模型</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">{models.length}</dd>
        </div>
        <div className="rounded-xl border border-border bg-surface px-4 py-3 shadow-sm">
          <dt className="text-[11px] text-faint">
            估算成本
            <span className="ml-1 text-[10px] text-faint">按公布单价</span>
          </dt>
          <dd className="mt-1 flex items-baseline gap-1">
            <span className="text-lg font-semibold tabular-nums text-fg">
              {estimate.pricedModels === 0 ? '未知' : formatUsdAmount(estimate.usd)}
            </span>
            {estimate.unpricedModels > 0 ? (
              <span className="text-[11px] text-warning">
                （{estimate.unpricedModels} 个模型无价格，覆盖{' '}
                {formatCompactNumber(estimate.unpricedTokens)} token 未计入）
              </span>
            ) : null}
          </dd>
        </div>
      </dl>

      {total === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs text-muted">
          {USAGE_RANGE_LABELS[range]}没有模型调用记录。换一个区间，或发起一次对话 / 研究后，
          这里会出现折线图、柱状图和逐模型明细。
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <section
            aria-labelledby="usage-trend-heading"
            className="rounded-xl border border-border bg-surface p-4 shadow-sm"
          >
            <div>
              <h2 id="usage-trend-heading" className="text-sm font-semibold text-fg">
                每日 token 用量
              </h2>
              <p className="mt-0.5 text-[11px] text-muted">
                {RANGE_COPY[range] ?? range}
                {bucket === 'hour' ? '，每小时一个点' : '，每天一个点'}；
                按 token 取前 {series.length} 个模型
                {hasOther ? '，其余归入「其他模型」' : ''}。没有调用的时段画 0，不做插值。
              </p>
            </div>
            <UsageLineChart rows={dailyRows} series={chartSeries} labels={axisLabels} />
          </section>

          <section
            aria-labelledby="usage-by-model-heading"
            className="rounded-xl border border-border bg-surface p-4 shadow-sm"
          >
            <div>
              <h2 id="usage-by-model-heading" className="text-sm font-semibold text-fg">
                各模型 token 用量
              </h2>
              <p className="mt-0.5 text-[11px] text-muted">
                输入与输出分段堆叠，取{USAGE_RANGE_LABELS[range]} token 最多的{' '}
                {barRows.length} 个模型{models.length > barRows.length ? '；其余见下表' : ''}。
              </p>
            </div>
            <UsageBarChart rows={barRows} />
          </section>

          <section aria-labelledby="usage-table-heading" className="flex flex-col gap-3">
            <div>
              <h2 id="usage-table-heading" className="text-sm font-semibold text-fg">
                逐模型明细
              </h2>
              <p className="mt-0.5 text-[11px] text-muted">
                同一模型 id 由不同 provider 提供时分开统计：价格不同，合并会隐藏这件事。
                单价取 provider 最近一次拉取模型时公布的价格（USD / 百万 token）；
                没有公布价格的模型标「未知」，不按 0 计。估算成本用当前单价乘本窗口的
                token，未计缓存折扣与阶梯价，不等于账单。
              </p>
            </div>
            <ModelUsageTable rows={models} />
          </section>
        </div>
      )}

      {providers.length > 0 ? (
        <section aria-labelledby="provider-window-heading" className="mt-6 flex flex-col gap-3">
          <div>
            <h2 id="provider-window-heading" className="text-sm font-semibold text-fg">
              Provider 配额窗口
            </h2>
            <p className="mt-0.5 text-[11px] text-muted">
              滚动窗口计数，由配额守卫读取；只有声明了月度额度的 provider 才画进度条。
            </p>
          </div>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {providers.map((provider) => (
              <ProviderUsagePanel
                key={provider.id}
                provider={provider}
                usage={
                  providerUsage.find((entry) => entry.providerId === provider.id) ?? {
                    ...EMPTY_USAGE,
                    providerId: provider.id,
                  }
                }
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
