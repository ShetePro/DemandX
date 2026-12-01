'use client';

import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';

import { platformLabel } from '@/components/common/platform-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { formatCurrency, formatRelativeTime } from '@/lib/utils/format';

import { loadCitationAction, type CitationDetail } from './actions';

export type CitationSheetProps = {
  /** Anchor without brackets (`e12`), or `null` while closed. */
  citationId: string | null;
  /** Evidence page of the current run; `null` before a run exists. */
  evidenceHref: string | null;
  onClose: () => void;
};

/**
 * The loaded row, tagged with the anchor it belongs to. Tagging is what keeps
 * the effect free of a synchronous `setState('loading')`: a mismatched tag
 * simply renders as loading, so switching anchors never shows stale content.
 */
type LoadState =
  | { id: string | null; status: 'ready'; item: CitationDetail }
  | { id: string | null; status: 'missing' }
  | { id: string | null; status: 'error'; message: string };

/**
 * Evidence drawer for one `[eN]` anchor.
 *
 * It renders the record itself — quote with its snapshot context, the two claim
 * limits, the platform/date/first-hand facts and the operator's verdict. Sending
 * a reader to the evidence page to learn what a citation says defeats the point
 * of citing it; the link stays as a secondary action for the full table.
 */
export function CitationSheet({ citationId, evidenceHref, onClose }: CitationSheetProps) {
  const label = citationId ?? '';
  const numericId = Number.parseInt(label.replace(/^e/, ''), 10);
  const [loaded, setLoaded] = useState<LoadState | null>(null);

  useEffect(() => {
    if (citationId === null) return;
    let cancelled = false;

    void loadCitationAction(Number.isFinite(numericId) ? numericId : 0).then(
      (result) => {
        if (cancelled) return;
        if (!result.ok) {
          setLoaded({ id: citationId, status: 'error', message: result.message });
          return;
        }
        setLoaded(
          result.value === null
            ? { id: citationId, status: 'missing' }
            : { id: citationId, status: 'ready', item: result.value },
        );
      },
      () => {
        if (!cancelled) setLoaded({ id: citationId, status: 'error', message: '读取证据失败：网络错误' });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [citationId, numericId]);

  // A row from a previous anchor is not this anchor's row.
  const state: LoadState | { id: string; status: 'loading' } =
    loaded !== null && loaded.id === citationId
      ? loaded
      : { id: citationId ?? '', status: 'loading' };
  const item = state.status === 'ready' ? state.item : null;

  return (
    <Sheet
      open={citationId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>证据 {label}</SheetTitle>
          <SheetDescription>
            {item === null
              ? '引用详情与原文链接'
              : `${platformLabel(item.platform)} · ${formatRelativeTime(
                  item.publishedAt === null ? new Date(item.createdAt) : new Date(item.publishedAt),
                )}`}
          </SheetDescription>
        </SheetHeader>

        {state.status === 'loading' ? <p className="text-sm text-muted">读取中…</p> : null}

        {state.status === 'error' ? (
          <p className="text-sm text-danger">{state.message}</p>
        ) : null}

        {state.status === 'missing' ? (
          <p className="text-sm text-muted">证据 {label} 不存在，可能所属 run 已被删除。</p>
        ) : null}

        {item === null ? null : (
          <>
            <dl className="grid grid-cols-2 gap-2 text-xs">
              <div>
                <dt className="text-muted">平台</dt>
                <dd className="mt-0.5 text-fg">{platformLabel(item.platform)}</dd>
              </div>
              <div>
                <dt className="text-muted">时间</dt>
                <dd className="mt-0.5 text-fg">
                  {(item.publishedAt === null ? new Date(item.createdAt) : new Date(item.publishedAt)).toLocaleString(
                    'zh-CN',
                    { hour12: false },
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-muted">一手</dt>
                <dd className="mt-0.5 text-fg">{item.firstHand ? '一手' : '非一手'}</dd>
              </div>
              <div>
                <dt className="text-muted">价格</dt>
                <dd className="mt-0.5 text-fg">
                  {item.priceMentioned === null
                    ? '未提及'
                    : formatCurrency(item.priceMentioned.amount, item.priceMentioned.currency)}
                </dd>
              </div>
            </dl>

            <section aria-label="引文高亮" className="flex flex-col gap-1.5">
              <h3 className="text-xs font-semibold text-fg">原文引文</h3>
              <blockquote className="rounded-lg border border-border bg-surface-2 p-3 text-sm leading-6 text-fg">
                {item.highlight === null ? (
                  <span className="break-words whitespace-pre-wrap">{item.quote}</span>
                ) : (
                  <span className="break-words whitespace-pre-wrap">
                    {item.highlight.before}
                    <mark className="rounded-sm bg-warning-soft px-0.5 text-fg">
                      {item.highlight.quote}
                    </mark>
                    {item.highlight.after}
                  </span>
                )}
              </blockquote>
              {item.highlight === null ? (
                <p className="text-[11px] text-muted">
                  {item.rejectedReason === null
                    ? '快照缺失，无法高亮，仅显示已存引文。'
                    : '已驳回的证据不做快照高亮。'}
                </p>
              ) : null}
            </section>

            <section aria-label="支持与限制" className="flex flex-col gap-2 text-sm">
              <div>
                <h3 className="text-xs font-semibold text-fg">支持什么</h3>
                <p className="mt-0.5 text-muted">{item.supports ?? '提取时未填写'}</p>
              </div>
              <div>
                <h3 className="text-xs font-semibold text-fg">不能证明什么</h3>
                <p className="mt-0.5 text-muted">{item.doesNotProve ?? '提取时未填写'}</p>
              </div>
            </section>

            <div className="flex flex-wrap items-center gap-2">
              {item.rejectedReason === null ? (
                <Badge tone="success">有效</Badge>
              ) : (
                <Badge tone="danger">已驳回 · {item.rejectedReason}</Badge>
              )}
              <a
                href={item.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-accent underline-offset-2 hover:underline"
              >
                打开原文链接
                <ExternalLink className="size-3" aria-hidden />
              </a>
            </div>

            <SheetFooter className="items-start gap-2 sm:flex-col sm:items-start">
              {evidenceHref === null ? null : (
                <Button asChild variant="ghost">
                  <Link href={evidenceHref}>在证据库中定位（run #{item.runId}）</Link>
                </Button>
              )}
              <p className="text-[11px] text-muted">
                引文只在此展示已存储的原文与快照片段；驳回状态在证据库中修改。
              </p>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
