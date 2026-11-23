import type { RunModelUsage } from '@/lib/llm/run-usage';

export interface RunModelUsageLineProps {
  rows: readonly RunModelUsage[];
  /** True when the run predates run-attributed ledger rows. */
  legacy: boolean;
}

/**
 * Which models actually answered for this run. The failure list names every
 * provider that did not; without this line the only provider name on the page
 * is a dead one, which reads as "it is using that account" — the question the
 * operator actually asked.
 */
export function RunModelUsageLine({ rows, legacy }: RunModelUsageLineProps) {
  if (rows.length === 0) {
    return (
      <p className="text-[11.5px] text-muted">
        {legacy
          ? '本轮运行于用量归属上线前，无法从账本反查实际调用的模型；失败信息里的 provider 是当时的链。'
          : '本轮还没有产生可计费的模型调用。'}
      </p>
    );
  }

  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted">
      <span className="text-faint">本轮实际调用</span>
      {rows.map((row) => (
        <span key={`${row.providerName ?? 'unknown'}-${row.model}`} className="text-fg">
          {row.providerName ?? '未知 provider'} / {row.model}
          <span className="text-faint">（{row.calls} 次）</span>
        </span>
      ))}
    </p>
  );
}
