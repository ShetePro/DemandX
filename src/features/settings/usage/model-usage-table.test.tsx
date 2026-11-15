import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { ModelUsageRow } from '@/lib/llm/model-usage';

import { ModelUsageTable } from './model-usage-table';

const NOW = new Date('2026-11-15T12:00:00Z');

const ROWS: ModelUsageRow[] = [
  {
    providerId: 111,
    providerName: 'OpenCode Go',
    model: 'grok-4.7',
    calls: 10,
    promptTokens: 4000,
    completionTokens: 1000,
    lastCallAt: new Date('2026-11-15T10:00:00Z'),
    inputUsdPerMtok: 2,
    outputUsdPerMtok: 6,
  },
  {
    providerId: 170,
    providerName: 'CommandCode',
    model: 'glm-5.3-flash',
    calls: 30,
    promptTokens: 3000,
    completionTokens: 1000,
    lastCallAt: new Date('2026-11-15T11:00:00Z'),
    inputUsdPerMtok: 0.15,
    outputUsdPerMtok: 0.6,
  },
];

function rowOf(model: string): HTMLElement {
  const cell = screen.getByText(model);
  const row = cell.closest('tr');
  if (row === null) throw new Error(`row not found for ${model}`);
  return row;
}

describe('ModelUsageTable', () => {
  it('shows calls, both token directions and the share of the window', () => {
    render(<ModelUsageTable rows={ROWS} now={NOW} />);

    const grok = rowOf('grok-4.7');
    expect(within(grok).getByText('OpenCode Go')).toBeInTheDocument();
    expect(within(grok).getByText('10')).toBeInTheDocument();
    expect(within(grok).getByText('4.0k')).toBeInTheDocument();
    expect(within(grok).getByText('1.0k')).toBeInTheDocument();
    expect(within(grok).getByText('5.0k')).toBeInTheDocument();
    expect(within(grok).getByText('56%')).toBeInTheDocument();
    expect(within(grok).getByText('2 小时前')).toBeInTheDocument();

    expect(within(rowOf('glm-5.3-flash')).getByText('44%')).toBeInTheDocument();
  });

  it('shows the published unit price and prices the tokens with it', () => {
    render(<ModelUsageTable rows={ROWS} now={NOW} />);

    // grok: 4.0k input @ $2/Mtok + 1.0k output @ $6/Mtok = $0.014 -> a cent-level cost
    const grok = rowOf('grok-4.7');
    expect(within(grok).getByText('$2.00 / $6.00')).toBeInTheDocument();
    expect(within(grok).getByText('$0.01')).toBeInTheDocument();

    // glm: 3.0k @ $0.15 + 1.0k @ $0.60 = $0.00105, below a cent but not zero.
    expect(within(rowOf('glm-5.3-flash')).getByText('$0.15 / $0.60')).toBeInTheDocument();
    expect(within(rowOf('glm-5.3-flash')).getByText('<$0.01')).toBeInTheDocument();
  });

  it('says 未知 for a model with no published price instead of $0.00', () => {
    render(
      <ModelUsageTable
        rows={[
          {
            ...ROWS[0]!,
            model: 'unpriced',
            inputUsdPerMtok: null,
            outputUsdPerMtok: null,
          },
        ]}
        now={NOW}
      />,
    );

    const row = rowOf('unpriced');
    // Price and cost both read 未知; neither may show $0.00 or 0%.
    expect(within(row).getAllByText('未知')).toHaveLength(2);
    expect(within(row).queryByText('$0.00')).not.toBeInTheDocument();
    expect(within(row).queryByText('<$0.01')).not.toBeInTheDocument();
  });

  it('labels a row whose provider was deleted instead of leaving it blank', () => {
    render(
      <ModelUsageTable
        rows={[{ ...ROWS[0]!, providerId: null, providerName: null, model: 'orphan' }]}
        now={NOW}
      />,
    );

    expect(within(rowOf('orphan')).getByText('（provider 已删除）')).toBeInTheDocument();
    expect(within(rowOf('orphan')).getByText('100%')).toBeInTheDocument();
  });

  it('explains an empty window instead of rendering an empty table', () => {
    render(<ModelUsageTable rows={[]} now={NOW} />);

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText(/这段时间还没有模型调用/)).toBeInTheDocument();
  });
});
