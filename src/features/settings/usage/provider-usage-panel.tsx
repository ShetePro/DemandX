import { Progress } from '@/components/ui/progress';
import { formatCompactNumber, formatUsdAmount } from '@/lib/utils/format';
import type { ProviderRow, ProviderUsageSummary } from '@/lib/llm/types';

export type UsagePanelProps = {
  provider: ProviderRow;
  usage: ProviderUsageSummary;
};

/**
 * Rolling counters for one provider. Only the month has a real quota — the
 * operator-declared USD allowance — so only the month gets a bar. 5h/week are
 * plain counts, and without an allowance every row is just a count: a progress
 * bar against an invented total would be a lie.
 *
 * The month figure is an *estimate* from the per-call ledger at the published
 * list price. When some calls could not be priced the bar and the amount are
 * marked as a lower bound, and when none could be priced the month reads 未知
 * with no bar — never `$0.00`, which would claim the month was free.
 */
export function ProviderUsagePanel({ provider, usage }: UsagePanelProps) {
  // Several providers render side by side on the usage page, so the heading id
  // cannot be a constant; `aria-labelledby` must point at this panel's own title.
  const headingId = `provider-usage-${provider.id}`;
  const allowance = provider.monthlyAllowanceUsd;
  const hasAllowance = allowance !== null && allowance > 0;
  const estimate = usage.monthlyEstimatedUsd;
  const isLowerBound = estimate !== null && usage.monthlyUnpricedCalls > 0;
  const showBar = hasAllowance && estimate !== null;
  // The estimate is useful without an allowance too: it answers "what did this
  // month cost", which does not need an operator-declared budget to be true.
  const showEstimate = estimate !== null;
  const monthlyPercent = showBar ? Math.min(100, Math.round((estimate / allowance) * 100)) : 0;

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4 shadow-sm"
    >
      <div>
        <h2 id={headingId} className="text-sm font-semibold text-fg">
          {provider.name}
        </h2>
        <p className="mt-0.5 text-[11px] text-faint">
          最近窗口的调用与 token，由本机记录（对话、研究、测试连接）
        </p>
        {hasAllowance ? (
          <p className="mt-0.5 text-[11px] text-faint">5 小时 / 本周为计数，相对最忙窗口，非配额</p>
        ) : null}
      </div>

      <dl className="flex flex-col gap-2.5">
        <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
          <dt className="text-[11px] text-muted">5 小时</dt>
          <dd className="text-[11px] text-fg">{usage.fiveHourRequests} 次</dd>
        </div>
        <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
          <dt className="text-[11px] text-muted">本周</dt>
          <dd className="text-[11px] text-fg">{usage.weeklyRequests} 次</dd>
        </div>
        <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2">
          <dt className="text-[11px] text-muted">本月</dt>
          {showBar ? (
            <dd className="grid grid-cols-[minmax(0,1fr)_104px] items-center gap-2">
              <Progress
                value={monthlyPercent}
                tone={monthlyPercent >= 90 ? 'warning' : 'success'}
                aria-label={`${provider.name} 本月额度用量`}
              />
              <span className="text-right text-[11px] font-semibold text-fg">
                {isLowerBound ? '≥' : ''}
                {formatUsdAmount(estimate)} / {formatUsdAmount(allowance)}
              </span>
            </dd>
          ) : hasAllowance && estimate === null && usage.monthlyRequests > 0 ? (
            <dd className="text-[11px] text-fg">
              未知 / {formatUsdAmount(allowance)}
            </dd>
          ) : showEstimate ? (
            <dd className="grid grid-cols-[minmax(0,1fr)_104px] items-center gap-2">
              <span className="text-[11px] text-muted">{usage.monthlyRequests} 次</span>
              <span className="text-right text-[11px] font-semibold text-fg">
                {isLowerBound ? '≥' : ''}
                {formatUsdAmount(estimate)}
              </span>
            </dd>
          ) : (
            <dd className="text-[11px] text-fg">{usage.monthlyRequests} 次</dd>
          )}
        </div>
        {showEstimate ? (
          <p className="text-[11px] text-faint">本月支出按公布单价估算</p>
        ) : null}
        {usage.monthlyUnpricedCalls > 0 ? (
          <p className="text-[11px] text-warning">
            {usage.monthlyUnpricedCalls} 次调用没有公布价格，未计入估算
          </p>
        ) : null}
        <div className="flex flex-col gap-0.5 border-t border-border pt-2">
          <dt className="text-[11px] text-muted">本月 tokens</dt>
          <dd className="text-[11px] text-fg tabular-nums">
            入 {formatCompactNumber(usage.monthlyPromptTokens)} · 出{' '}
            {formatCompactNumber(usage.monthlyCompletionTokens)}
          </dd>
        </div>
      </dl>
    </section>
  );
}
