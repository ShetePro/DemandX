import { render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CitationSheet } from './citation-sheet';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: ComponentProps<'a'> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

const mocks = vi.hoisted(() => ({ loadCitationAction: vi.fn() }));
vi.mock('./actions', () => ({ loadCitationAction: mocks.loadCitationAction }));

const ITEM = {
  id: 12,
  runId: 7,
  platform: 'xiaohongshu',
  signal: 'problem',
  firstHand: true,
  publishedAt: '2026-02-18T00:00:00.000Z',
  createdAt: '2026-02-18T00:00:00.000Z',
  quote: '三个平台改库存改到凌晨，每次都怕超卖。',
  highlight: {
    before: '昨晚又加班，',
    quote: '三个平台改库存改到凌晨，每次都怕超卖。',
    after: '有没有靠谱的工具？',
  },
  supports: '卖家确实每天手工同步库存',
  doesNotProve: '不能证明愿意为工具付费',
  rejectedReason: null,
  priceMentioned: null,
  contentHash: 'a'.repeat(64),
  sourceUrl: 'https://www.xiaohongshu.com/explore/1',
};

beforeEach(() => {
  mocks.loadCitationAction.mockReset();
});

describe('CitationSheet', () => {
  it('renders the evidence itself instead of sending the reader to another page', async () => {
    // The drawer used to show only 「在证据库中查看」: a citation the reader has
    // to leave the conversation to check is not a citation.
    mocks.loadCitationAction.mockResolvedValue({ ok: true, value: ITEM });

    render(<CitationSheet citationId="e12" evidenceHref="/runs/7/evidence" onClose={vi.fn()} />);

    expect(await screen.findByText('支持什么')).toBeVisible();
    expect(mocks.loadCitationAction).toHaveBeenCalledWith(12);

    // The quote appears inside its snapshot context, with the quote marked.
    const quote = screen.getByRole('blockquote');
    expect(quote).toHaveTextContent('三个平台改库存改到凌晨');
    expect(quote.querySelector('mark')?.textContent).toBe('三个平台改库存改到凌晨，每次都怕超卖。');

    expect(screen.getByText('卖家确实每天手工同步库存')).toBeVisible();
    expect(screen.getByText('不能证明愿意为工具付费')).toBeVisible();
    expect(screen.getByText('有效')).toBeVisible();
    expect(screen.getByRole('link', { name: '打开原文链接' })).toHaveAttribute(
      'href',
      ITEM.sourceUrl,
    );
    // The evidence page stays as a secondary action, not the only content.
    expect(screen.getByRole('link', { name: /在证据库中定位/ })).toHaveAttribute(
      'href',
      '/runs/7/evidence',
    );
  });

  it('shows a rejected row with its reason and no highlight', async () => {
    mocks.loadCitationAction.mockResolvedValue({
      ok: true,
      value: { ...ITEM, highlight: null, rejectedReason: 'manual' },
    });

    render(<CitationSheet citationId="e12" evidenceHref={null} onClose={vi.fn()} />);

    expect(await screen.findByText(/已驳回 · manual/)).toBeVisible();
    expect(screen.getByText('已驳回的证据不做快照高亮。')).toBeVisible();
    expect(screen.queryByRole('blockquote')?.querySelector('mark')).toBeNull();
  });

  it('says the row is gone instead of rendering an empty drawer', async () => {
    mocks.loadCitationAction.mockResolvedValue({ ok: true, value: null });

    render(<CitationSheet citationId="e99" evidenceHref={null} onClose={vi.fn()} />);

    expect(await screen.findByText(/证据 e99 不存在/)).toBeVisible();
  });

  it('reports the load failure', async () => {
    mocks.loadCitationAction.mockResolvedValue({
      ok: false,
      code: 'STORAGE_FAILED',
      message: '读取证据失败 (SQLSTATE 08006)',
    });

    render(<CitationSheet citationId="e12" evidenceHref={null} onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/读取证据失败/)).toBeVisible());
  });
});
