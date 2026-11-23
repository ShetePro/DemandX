import { describe, expect, it } from 'vitest';

/**
 * `human-queue.ts` builds the database handle at import time, so the module
 * needs a URL even though this suite only exercises the pure deduplication.
 * Nothing connects: postgres.js opens a socket on the first query.
 */
process.env.DATABASE_URL ??= 'postgres://demandx:demandx@127.0.0.1:5433/demandx';
const { dedupeByUrl } = await import('./human-queue');

function row(url: string, eventId: number, runId = 7) {
  return {
    eventId,
    runId,
    payload: { url, platform: 'web', reason: 'captcha' },
    createdAt: new Date('2026-11-01T00:00:00Z'),
    runStatus: 'finished',
    runStage: 'S1',
  };
}

describe('dedupeByUrl', () => {
  it('keeps one row per page, newest first', () => {
    // Observed live: the queue listed zidian.18dao.net/danzi/跨 twice and
    // helloward.com/archives/3601 twice, so eleven rows were eight pages.
    const items = dedupeByUrl(
      [
        row('https://helloward.com/archives/3601', 11),
        row('https://zidian.18dao.net/danzi/%E8%B7%A8', 10),
        row('https://helloward.com/archives/3601', 9, 5),
        row('https://example.com/a', 8),
      ],
      10,
    );

    expect(items.map((item) => item.eventId)).toEqual([11, 10, 8]);
  });

  it('applies the limit after deduplication, not before', () => {
    const items = dedupeByUrl(
      [
        row('https://a.example/1', 6),
        row('https://a.example/1', 5),
        row('https://a.example/1', 4),
        row('https://a.example/2', 3),
        row('https://a.example/3', 2),
      ],
      2,
    );

    expect(items.map((item) => item.url)).toEqual(['https://a.example/1', 'https://a.example/2']);
  });

  it('keeps rows without a URL rather than collapsing them together', () => {
    const items = dedupeByUrl(
      [
        { ...row('', 3), payload: { reason: 'login' } },
        { ...row('', 2), payload: { reason: 'captcha' } },
      ],
      10,
    );

    expect(items).toHaveLength(2);
    expect(items.every((item) => item.url === null)).toBe(true);
  });
});
