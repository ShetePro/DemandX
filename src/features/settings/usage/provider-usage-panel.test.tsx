import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ProviderRow, ProviderUsageSummary } from '@/lib/llm/types';

import { ProviderUsagePanel } from './provider-usage-panel';

const USAGE: ProviderUsageSummary = {
  providerId: 1,
  fiveHourRequests: 12,
  weeklyRequests: 31,
  monthlyRequests: 40,
  monthlyPromptTokens: 12_345,
  monthlyCompletionTokens: 678,
  monthlyEstimatedUsd: 9.6,
  monthlyUnpricedCalls: 0,
};

function provider(overrides: Partial<ProviderRow> = {}): ProviderRow {
  return {
    id: 1,
    name: '本地 Ollama',
    kind: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    keyMask: null,
    headers: {},
    enabled: true,
    monthlyAllowanceUsd: null,
    ...overrides,
  };
}

describe('ProviderUsagePanel', () => {
  it('renders counts only when the provider has no declared allowance', () => {
    render(<ProviderUsagePanel provider={provider()} usage={USAGE} />);

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '本地 Ollama' })).toBeInTheDocument();
    expect(screen.getByText('12 次')).toBeInTheDocument();
    expect(screen.getByText('31 次')).toBeInTheDocument();
    expect(screen.getByText('40 次')).toBeInTheDocument();
    expect(screen.getByText('入 12.3k · 出 678')).toBeInTheDocument();
  });

  it('draws only the monthly bar against the declared allowance', () => {
    render(<ProviderUsagePanel provider={provider({ monthlyAllowanceUsd: 80 })} usage={USAGE} />);

    const bars = screen.getAllByRole('progressbar');
    expect(bars).toHaveLength(1);
    expect(bars[0]).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByText('$9.60 / $80.00')).toBeInTheDocument();
    expect(screen.getByText('5 小时 / 本周为计数，相对最忙窗口，非配额')).toBeInTheDocument();
    expect(screen.getByText('本月支出按公布单价估算')).toBeInTheDocument();
  });

  it('marks the estimate as a lower bound when some calls have no price', () => {
    render(
      <ProviderUsagePanel
        provider={provider({ monthlyAllowanceUsd: 80 })}
        usage={{ ...USAGE, monthlyUnpricedCalls: 3 }}
      />,
    );

    expect(screen.getByText('≥$9.60 / $80.00')).toBeInTheDocument();
    expect(screen.getByText('3 次调用没有公布价格，未计入估算')).toBeInTheDocument();
  });

  it('shows the month estimate even without a declared allowance', () => {
    render(<ProviderUsagePanel provider={provider()} usage={USAGE} />);

    // No bar (no budget to draw against) but the estimate is still the answer
    // to "what did this month cost".
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('$9.60')).toBeInTheDocument();
    expect(screen.getByText('本月支出按公布单价估算')).toBeInTheDocument();
  });

  it('shows 未知 when no call in the month could be priced', () => {
    render(
      <ProviderUsagePanel
        provider={provider({ monthlyAllowanceUsd: 80 })}
        usage={{ ...USAGE, monthlyEstimatedUsd: null, monthlyUnpricedCalls: 5 }}
      />,
    );

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('未知 / $80.00')).toBeInTheDocument();
  });
});
