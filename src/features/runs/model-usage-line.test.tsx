import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { RunModelUsageLine } from './model-usage-line';

describe('RunModelUsageLine', () => {
  it('names the provider and model that actually answered', () => {
    render(
      <RunModelUsageLine
        legacy={false}
        rows={[
          {
            providerName: 'CommandCode',
            model: 'minimax/minimax-m3.1-flash',
            calls: 12,
            promptTokens: 100,
            completionTokens: 20,
          },
        ]}
      />,
    );

    expect(screen.getByText(/CommandCode \/ minimax\/minimax-m3\.1-flash/)).toBeTruthy();
    expect(screen.getByText('（12 次）')).toBeTruthy();
  });

  it('says a legacy run cannot be read back instead of implying no calls', () => {
    render(<RunModelUsageLine rows={[]} legacy />);

    expect(screen.getByText(/无法从账本反查实际调用的模型/)).toBeTruthy();
  });

  it('distinguishes an idle run from a legacy one', () => {
    render(<RunModelUsageLine rows={[]} legacy={false} />);

    expect(screen.getByText('本轮还没有产生可计费的模型调用。')).toBeTruthy();
  });
});
