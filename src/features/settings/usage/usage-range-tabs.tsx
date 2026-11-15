import Link from 'next/link';

import { cn } from '@/lib/utils/cn';

import { USAGE_RANGES, USAGE_RANGE_LABELS, type UsageRange } from '@/lib/llm/model-usage';

export interface UsageRangeTabsProps {
  current: UsageRange;
}

/**
 * Time filter for the usage page: 全部 / 今日 / 本周 / 本月.
 *
 * Links rather than client state: the range decides which rows are read and
 * bucketed on the server, so `?range=` is the source of truth and a reload or a
 * shared URL lands on the same numbers. Each tab is a real `<a>` for the same
 * reason — no JavaScript is needed to switch it.
 */
export function UsageRangeTabs({ current }: UsageRangeTabsProps) {
  return (
    <nav aria-label="统计区间" className="mb-4 flex flex-wrap items-center gap-1.5">
      {USAGE_RANGES.map((range) => {
        const active = range === current;
        return (
          <Link
            key={range}
            href={`/settings/usage?range=${range}`}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'rounded-full border px-3 py-1 text-xs transition-colors',
              active
                ? 'border-accent bg-accent-soft font-semibold text-accent'
                : 'border-border bg-surface text-muted hover:border-accent/60 hover:text-fg',
            )}
          >
            {USAGE_RANGE_LABELS[range]}
          </Link>
        );
      })}
    </nav>
  );
}
