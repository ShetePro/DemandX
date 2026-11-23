import { sql } from 'drizzle-orm';

import { db } from '@/lib/db/client';
import { fail, ok, type Result } from '@/lib/quota/types';

/** One model that answered for a run, with what it cost. */
export interface RunModelUsage {
  providerName: string | null;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

/**
 * Which models actually answered for this run. The failure message names every
 * provider that *did not* work; this is the other half, so "为什么说是
 * OpenCode" is answerable from the page instead of from the database.
 *
 * Only rows attributed to the run are counted; an empty list means either the
 * run made no model calls or (before 2026-11-23) the ledger did not record a
 * run id at all. The caller says which.
 */
export async function readRunModelUsage(runId: number): Promise<Result<RunModelUsage[]>> {
  if (!Number.isInteger(runId) || runId <= 0) return ok([]);

  try {
    const rows = await db.execute<{
      provider_name: string | null;
      model: string;
      calls: number;
      prompt_tokens: string;
      completion_tokens: string;
    }>(sql`
      select p.name as provider_name,
             coalesce(c.model, '未知模型') as model,
             count(*)::int as calls,
             coalesce(sum(c.prompt_tokens), 0)::bigint as prompt_tokens,
             coalesce(sum(c.completion_tokens), 0)::bigint as completion_tokens
      from api_calls c
      left join providers p on p.id = c.provider_id
      where c.run_id = ${runId}
      group by p.name, coalesce(c.model, '未知模型')
      order by count(*) desc, coalesce(c.model, '未知模型') asc
    `);

    return ok(
      rows.map((row) => ({
        providerName: row.provider_name,
        model: row.model,
        calls: row.calls,
        promptTokens: Number(row.prompt_tokens),
        completionTokens: Number(row.completion_tokens),
      })),
    );
  } catch (error) {
    const state = (error as { code?: unknown } | null)?.code;
    const detail = typeof state === 'string' ? ` (SQLSTATE ${state})` : '';
    return fail('STORAGE_FAILED', `读取本轮模型用量失败${detail}`);
  }
}
