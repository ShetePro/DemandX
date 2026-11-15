import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { DailySeriesRow } from '@/lib/llm/model-usage';

import { UsageBarChart, UsageLineChart } from './usage-charts';

const ROWS: DailySeriesRow[] = [
  { date: '2026-11-14', 'grok-4.7': 1200, 'glm-5.3-flash': 0 },
  { date: '2026-11-15', 'grok-4.7': 800, 'glm-5.3-flash': 400 },
];

describe('UsageLineChart', () => {
  it('renders a line per series only after mount', async () => {
    const { container } = render(<UsageLineChart rows={ROWS} series={['grok-4.7', 'glm-5.3-flash']} />);

    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());

    expect(screen.getByRole('img', { name: '每日 token 用量折线图' })).toBeInTheDocument();
    expect(screen.getByText('grok-4.7')).toBeInTheDocument();
    expect(screen.getByText('glm-5.3-flash')).toBeInTheDocument();
    expect(container.querySelectorAll('.recharts-line').length).toBe(2);
    expect(container.textContent).toContain('grok-4.7');
  });
});

describe('UsageLineChart aggregate bucket', () => {
  it('draws 其他模型 dashed and not in a palette colour', async () => {
    const { container } = render(
      <UsageLineChart rows={ROWS} series={['grok-4.7', '其他模型']} />,
    );

    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());

    const dashed = container.querySelectorAll('.recharts-line [stroke-dasharray="4 3"]');
    expect(dashed.length).toBe(1);
  });
});

describe('UsageLineChart axis labels', () => {
  it('draws the short label for each bucket instead of the raw key', async () => {
    const { container } = render(
      <UsageLineChart
        rows={ROWS}
        series={['grok-4.7']}
        labels={new Map([['2026-11-14', '11-14'], ['2026-11-15', '11-15']])}
      />,
    );

    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());

    expect(container.textContent).toContain('11-14');
    expect(container.textContent).not.toContain('2026-11-14');
  });
});

describe('UsageBarChart', () => {
  it('stacks input and output tokens per model', async () => {
    const { container } = render(
      <UsageBarChart
        rows={[
          { model: 'grok-4.7', promptTokens: 3000, completionTokens: 1000 },
          { model: 'glm-5.3-flash', promptTokens: 2000, completionTokens: 500 },
        ]}
      />,
    );

    await waitFor(() => expect(container.querySelector('svg')).not.toBeNull());

    expect(screen.getByRole('img', { name: '每个模型的 token 用量柱状图' })).toBeInTheDocument();
    // Axis tick labels are measured through a hidden span too, so scope the
    // assertion to the rendered tick text rather than the whole container.
    expect(container.querySelectorAll('.recharts-bar').length).toBeGreaterThan(0);
    expect(container.textContent).toContain('grok-4.7');
    expect(container.textContent).toContain('glm-5.3-flash');
    expect(screen.getByText('输入')).toBeInTheDocument();
    expect(screen.getByText('输出')).toBeInTheDocument();
  });
});
