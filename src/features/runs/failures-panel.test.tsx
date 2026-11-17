import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { SourceEventSummary } from '@/lib/runs/sources-repository';

import { FailuresPanel, type FailureItem } from './failures-panel';

const SUMMARY: SourceEventSummary = {
  needsHuman: 1,
  failed: 0,
  skipped: 0,
  capped: false,
  cappedMaxPages: null,
  reasons: [],
};

function item(overrides: Partial<FailureItem>): FailureItem {
  return {
    key: 'seq-1',
    type: 'source.needs_human',
    url: 'https://www.xiaohongshu.com/search_result?keyword=x',
    platform: 'xiaohongshu',
    reason: 'login',
    createdAt: null,
    ...overrides,
  };
}

describe('FailuresPanel', () => {
  it('tells the operator how to recover from an expired session', () => {
    render(<FailuresPanel summary={SUMMARY} items={[item({})]} />);

    expect(screen.getByText(/pnpm crawl:login xiaohongshu/)).toBeTruthy();
  });

  it('tells the operator how to finish a captcha instead of offering a login', () => {
    render(<FailuresPanel summary={SUMMARY} items={[item({ reason: 'captcha' })]} />);

    expect(screen.queryByText(/pnpm crawl:login/)).toBeNull();
    expect(screen.getByText(/CRAWL_CHALLENGE_WAIT_MS/)).toBeTruthy();
  });
});
