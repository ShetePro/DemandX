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

  it('calls an S2 failure extraction, not collection', () => {
    // Live: run 246 failed at S2 with LLM_UNAVAILABLE and the list said
    // 「采集失败 LLM_UNAVAILABLE」 — the crawler was fine, the model was not.
    render(
      <FailuresPanel
        summary={{ ...SUMMARY, needsHuman: 0, failed: 1 }}
        items={[item({ type: 'source.failed', reason: 'LLM_UNAVAILABLE', stage: 'S2' })]}
      />,
    );

    expect(screen.getByText('抽取失败')).toBeTruthy();
    expect(screen.getByText('模型不可用')).toBeTruthy();
    expect(screen.queryByText('采集失败')).toBeNull();
  });

  it('tells the operator how to finish a captcha instead of offering a login', () => {
    render(<FailuresPanel summary={SUMMARY} items={[item({ reason: 'captcha' })]} />);

    expect(screen.queryByText(/pnpm crawl:login/)).toBeNull();
    expect(screen.getByText(/CRAWL_CHALLENGE_WAIT_MS/)).toBeTruthy();
  });
});
