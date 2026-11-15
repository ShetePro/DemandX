import { describe, expect, it } from 'vitest';

import { EXCERPT_BUDGET, selectExcerpt } from './excerpt';

/** Boilerplate that appears once per page section, with no signal cue. */
const chrome = (index: number) => `导航区域 ${index} · 版权说明 · 隐私政策`;
const SIGNAL = '三个平台改库存每天手动同步，太麻烦了，想找个工具替代。';

/** A page whose body is `count` distinct boilerplate lines. */
function boilerplatePage(count: number): string {
  return Array.from({ length: count }, (_, index) => chrome(index)).join('\n');
}

describe('selectExcerpt', () => {
  it('returns a page at or under the budget unchanged', () => {
    const text = `${chrome(1)}\n${SIGNAL}`;
    expect(text.length).toBeLessThanOrEqual(EXCERPT_BUDGET);
    expect(selectExcerpt(text)).toBe(text);
  });

  it('keeps a signal block from deep inside a long page', () => {
    const text = `${boilerplatePage(400)}\n${SIGNAL}\n${boilerplatePage(400)}`;

    const excerpt = selectExcerpt(text);

    expect(excerpt.length).toBeLessThanOrEqual(EXCERPT_BUDGET);
    expect(excerpt).toContain(SIGNAL);
  });

  it('keeps the excerpt far below the source length', () => {
    const text = `${boilerplatePage(600)}\n${SIGNAL}\n${boilerplatePage(600)}`;

    const excerpt = selectExcerpt(text);

    expect(excerpt.length).toBeLessThanOrEqual(EXCERPT_BUDGET);
    expect(excerpt.length).toBeLessThan(text.length / 2);
  });

  it('keeps the document opening even when it holds no cue', () => {
    const opening = '《跨境库存同步工具调研》作者：某人\n';
    const text = `${opening}${boilerplatePage(400)}\n${SIGNAL}`;

    expect(selectExcerpt(text).startsWith(opening)).toBe(true);
  });

  it('falls back to the opening when a page has no signal at all', () => {
    // One line repeated until it fills far more than the budget: dedupe would
    // otherwise return a handful of characters and hide the whole page.
    const text = `${chrome(1)}\n`.repeat(600);

    const excerpt = selectExcerpt(text);

    expect(excerpt.length).toBeLessThanOrEqual(EXCERPT_BUDGET);
    expect(text.startsWith(excerpt)).toBe(true);
  });

  it('is deterministic, so a rerun sends the same prompt', () => {
    const text = `${boilerplatePage(300)}${SIGNAL}${boilerplatePage(300)}`;
    expect(selectExcerpt(text)).toBe(selectExcerpt(text));
  });

  it('never repeats a block it already included', () => {
    const text = `${boilerplatePage(300)}\n${SIGNAL}\n${SIGNAL}\n${boilerplatePage(300)}`;

    const occurrences = selectExcerpt(text).split(SIGNAL).length - 1;

    expect(occurrences).toBe(1);
  });
});
