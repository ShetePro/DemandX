import { formatCompactNumber, formatRelativeTime, formatUsdAmount, formatUsdPerMtok } from '@/lib/utils/format';
import type { ModelUsageRow } from '@/lib/llm/model-usage';
import { estimatedUsd, totalTokens } from '@/lib/llm/model-usage';

export interface ModelUsageTableProps {
  rows: readonly ModelUsageRow[];
  now?: Date;
}

function modelKey(row: ModelUsageRow): string {
  return `${row.providerId ?? 'none'}:${row.model}`;
}

/**
 * Per-model ledger: calls, tokens and share of the window. One row per
 * (provider, model) because the same model id served by two providers can cost
 * very differently, and merging them would hide that.
 *
 * Numbers are exact here; the charts next to it are abbreviated. A table that
 * rounded would make two nearly-equal models look identical when the point of
 * the page is choosing between them.
 *
 * The price columns are the provider's published list price and an estimate
 * computed from it, not an invoice: a model with no published price reads 未知
 * rather than $0.00, because "we did not find a price" is not "it was free".
 */
export function ModelUsageTable({ rows, now = new Date() }: ModelUsageTableProps) {
  if (rows.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted">
        这段时间还没有模型调用。发起一次对话或研究后，这里会按模型统计次数与 token。
      </p>
    );
  }

  const grandTotal = rows.reduce((sum, row) => sum + totalTokens(row), 0);

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full min-w-[860px] text-left text-xs">
        <thead className="bg-surface-2 text-[11px] text-faint">
          <tr>
            <th scope="col" className="px-3 py-2 font-medium">
              模型
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Provider
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              调用次数
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              输入 token
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              输出 token
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              合计
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              占比
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              单价（入 / 出）
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              估算成本
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              最近调用
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const total = totalTokens(row);
            const share = grandTotal === 0 ? 0 : Math.round((total / grandTotal) * 100);
            const cost = estimatedUsd(row);
            const priced =
              row.inputUsdPerMtok !== null && row.outputUsdPerMtok !== null;
            return (
              <tr key={modelKey(row)} className="border-t border-border">
                <td className="px-3 py-2 font-mono text-[11px] text-fg">{row.model}</td>
                <td className="px-3 py-2 text-muted">
                  {row.providerName ?? (row.providerId === null ? '（provider 已删除）' : `#${row.providerId}`)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-fg">{row.calls}</td>
                <td className="px-3 py-2 text-right tabular-nums text-muted">
                  {formatCompactNumber(row.promptTokens)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-muted">
                  {formatCompactNumber(row.completionTokens)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-medium text-fg">
                  {formatCompactNumber(total)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-muted">{share}%</td>
                <td
                  className="px-3 py-2 text-right tabular-nums text-muted"
                  title="provider 公布的价格，USD / 百万 token"
                >
                  {priced
                    ? `${formatUsdPerMtok(row.inputUsdPerMtok!)} / ${formatUsdPerMtok(row.outputUsdPerMtok!)}`
                    : '未知'}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-medium text-fg">
                  {cost === null ? '未知' : formatUsdAmount(cost)}
                </td>
                <td className="px-3 py-2 text-muted">
                  {row.lastCallAt === null ? '未知' : formatRelativeTime(row.lastCallAt, now)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
