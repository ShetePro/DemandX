import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { UsageRangeTabs } from './usage-range-tabs';

vi.mock('next/navigation', () => ({ usePathname: () => '/settings/usage' }));

describe('UsageRangeTabs', () => {
  it('renders the four ranges in the requested order', () => {
    render(<UsageRangeTabs current="month" />);

    const links = screen.getByRole('navigation', { name: '统计区间' }).querySelectorAll('a');
    expect([...links].map((link) => link.textContent)).toEqual([
      '全部',
      '今日',
      '本周',
      '本月',
    ]);
    expect([...links].map((link) => link.getAttribute('href'))).toEqual([
      '/settings/usage?range=all',
      '/settings/usage?range=today',
      '/settings/usage?range=week',
      '/settings/usage?range=month',
    ]);
  });

  it('marks the current range and leaves the others plain', () => {
    render(<UsageRangeTabs current="week" />);

    expect(screen.getByRole('link', { name: '本周' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: '本月' })).not.toHaveAttribute('aria-current');
  });
});
