import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/lib/db/client';
import { runEvents, runs } from '@/lib/db/schema';
import { fail, ok, type Result } from '@/lib/quota/types';

/** At most this many rows are rendered; the queue is a work list, not an archive. */
export const NEEDS_HUMAN_LIMIT = 50;

/** Payload of one `source.needs_human` event; older rows may lack fields. */
const needsHumanPayloadSchema = z.object({
  url: z.string().optional(),
  platform: z.string().optional(),
  reason: z.string().optional(),
});

export interface NeedsHumanItem {
  eventId: number;
  runId: number;
  url: string | null;
  platform: string | null;
  reason: string | null;
  createdAt: Date;
  runStatus: string;
  runStage: string | null;
}

/**
 * One row per distinct URL, newest first. A retried run re-queues the same wall
 * and a single run can reach one URL through two queries; either way the
 * operator has one page to clear, not three. Pure so it can be tested without
 * a database.
 */
export function dedupeByUrl(
  rows: readonly {
    eventId: number;
    runId: number;
    payload: unknown;
    createdAt: Date;
    runStatus: string;
    runStage: string | null;
  }[],
  limit: number,
): NeedsHumanItem[] {
  const seenUrls = new Set<string>();
  const items: NeedsHumanItem[] = [];
  for (const row of rows) {
    const payload = needsHumanPayloadSchema.safeParse(row.payload);
    const fields = payload.success ? payload.data : {};
    const url = fields.url ?? null;
    if (url !== null) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
    }
    items.push({
      eventId: row.eventId,
      runId: row.runId,
      url,
      platform: fields.platform ?? null,
      reason: fields.reason ?? null,
      createdAt: row.createdAt,
      runStatus: row.runStatus,
      runStage: row.runStage,
    });
    if (items.length >= limit) break;
  }
  return items;
}

/** SQLSTATE only: postgres.js errors also carry query text and parameters. */
function storageFailure<T>(action: string, error: unknown): Result<T> {
  const state = (error as { code?: unknown } | null)?.code;
  const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
  return fail('STORAGE_FAILED', `${action}失败${detail}`);
}

/**
 * Newest first across all runs, one row per distinct URL. Two pages from the
 * same run are two tasks; the same page queued twice (a retried run, or two
 * queries hitting it) is one.
 */
export async function listNeedsHuman(limit = NEEDS_HUMAN_LIMIT): Promise<Result<NeedsHumanItem[]>> {
  const capped =
    Number.isInteger(limit) && limit > 0 ? Math.min(limit, NEEDS_HUMAN_LIMIT) : NEEDS_HUMAN_LIMIT;

  try {
    const rows = await db
      .select({
        eventId: runEvents.id,
        runId: runEvents.runId,
        payload: runEvents.payload,
        createdAt: runEvents.createdAt,
        runStatus: runs.status,
        runStage: runs.stage,
      })
      .from(runEvents)
      .innerJoin(runs, eq(runEvents.runId, runs.id))
      .where(eq(runEvents.type, 'source.needs_human'))
      .orderBy(desc(runEvents.id))
      // Retried runs re-queue the same wall, and one run can hit the same URL
      // twice through two queries; without the over-fetch the list would be
      // mostly duplicates of one page.
      .limit(capped * 4);

    return ok(dedupeByUrl(rows, capped));
  } catch (error) {
    return storageFailure('读取待人工队列', error);
  }
}
