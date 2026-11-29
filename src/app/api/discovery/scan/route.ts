import { z } from 'zod';

import { createScanBudget, remainingMs } from '@/lib/discovery/budget';
import { findOpportunities } from '@/lib/discovery/find';
import { loadScanMemory, priorFingerprints, recordScan } from '@/lib/discovery/memory';
import { PLAN_TIMEOUT_MS, planScan, type PlanModelFailure } from '@/lib/discovery/planner';
import { pickDiscoveryQueries } from '@/lib/discovery/queries';
import { createDiscoveryRuntime } from '@/lib/discovery/runtime';
import { fetchTrends } from '@/lib/discovery/trends';
import {
  SOCIAL_QUERY_OFFSETS,
  socialQueryFor,
  socialSupportsQuery,
} from '@/lib/search/social';
import { platformProfileDir } from '@/lib/crawl/session-status';
import { existsSync } from 'node:fs';
import type { DiscoveryPlan, DiscoveryResult, ScanMemory } from '@/lib/discovery/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 600;

/** Sort key: English-only queries before mixed/Chinese ones. */
function englishFirst(query: string): number {
  return /[a-z]{4}/i.test(query) && !/[\u4e00-\u9fff]/.test(query) ? 0 : 1;
}

const inputSchema = z
  .object({
    excludeUrls: z.array(z.string().trim().max(2000)).max(300).optional(),
    /** Operator-chosen angles; absent or empty means the model plans them. */
    directions: z.array(z.string().trim().min(1).max(40)).max(5).optional(),
  })
  .strict();

type Phase = 'plan' | 'search' | 'filter' | 'model';

/**
 * Total wall clock one scan may spend. This is an invariant, not a sum: every
 * phase takes a slice of what is left, so no combination of a slow planner, a
 * slow search port and a slow model can stretch the round past it.
 *
 * Sized from measurements, not guesses: on a reasoning model the plan takes
 * 36–71s (1.7k–3.4k output tokens), search ~25s, and the model phase 60–80s.
 * A 180s round could not fit a plan that actually answered — which is exactly
 * how a working model came to be reported as "timeout" while 测试连接 passed.
 *
 * The ceiling exists for the stuck case, not the healthy one: with the chain
 * splitting the deadline across providers, a dead provider is reported at this
 * point instead of hanging.
 */
/**
 * One scan's wall clock. Sized from measurements on this machine, not a guess:
 *
 *   plan 20–70s (a race of 4 chain items) + retrieval ≈15s per keyword
 *   (9–11 keywords ≈ 40–150s, four of them headed browsers) + analysis ≈60s
 *   per angle × 3–5 angles.
 *
 * 600s covered that only when every model call answered first try. Measured
 * with a flaky provider: 5 angles needed retries and the analysis phase ran out
 * after one angle, so a round that qualified for five directions showed two.
 * A budget that is too small does not save time, it spends all of it and then
 * shows less than the evidence supported.
 */
const SCAN_BUDGET_MS = 900_000;

/**
 * Share of what is left that a planning attempt may take. Planning is the phase
 * that needs the most room; search and the model phase are bounded by their own
 * smaller shares of the remainder.
 */
const PLAN_SHARE = 0.45;

/** One replan is enough, and only for a cause a new round can actually fix. */
const MAX_ATTEMPTS = 2;

/** One scan at a time: two tabs must not fight over the same browser profiles. */
let scanInFlight = false;

/**
 * Broad software keywords appended to every plan. The planner supplies the
 * novelty; these guarantee the round still looks at the software/indie
 * vocabulary when a planned angle is too narrow for the engines.
 */
const FALLBACK_PROBES = 2;

/**
 * One demand-shaped search runs every round: the planner invents novelty, but
 * this guarantees the pool contains a first-person "I need / 求推荐" post
 * instead of only vendor pages and third-person complaints. One, not two: the
 * round must stay short enough to search every keyword.
 */
const DEMAND_PROBES = ['求推荐 工具'] as const;

/**
 * NDJSON instead of a server action: the dialog must show which phase is
 * running, and a single JSON response cannot update the UI until the last one
 * finishes. Each scan is planned from persisted history and recent trends, then
 * written back so the next round can be different.
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = inputSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: 'VALIDATION_FAILED' }, { status: 400 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>): void => {
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };

      if (scanInFlight) {
        send({ type: 'error', code: 'SCAN_BUSY', message: '已有一轮扫描在进行中，请等它结束再扫。' });
        controller.close();
        return;
      }
      scanInFlight = true;
      const budget = createScanBudget(SCAN_BUDGET_MS);
      // Safety net: the flag must not stay stuck forever if a provider call
      // ignores an abort. The normal path clears it in `finally`.
      const watchdog = setTimeout(() => {
        scanInFlight = false;
      }, SCAN_BUDGET_MS + 60_000);

      // Leaving `/discover` closes the NDJSON stream. The round used to keep
      // crawling for its full budget while holding the one-scan lock, so the
      // next visit was told 「已有一轮扫描在进行中」 and could neither see those
      // results nor start a new round. Cancelling the budget stops the phases
      // that have not started and frees the lock when `finally` runs.
      const onAbort = (): void => budget.cancel();
      request.signal.addEventListener('abort', onAbort);

      try {
        const runtime = await createDiscoveryRuntime();

        const memory = await loadScanMemory();
        if (!memory.ok) {
          send({ type: 'error', code: 'STORAGE_FAILED', message: memory.message });
          return;
        }

        const trends = await fetchTrends();
        const trendItems = trends.ok ? trends.value : [];
        const trendTitles = trendItems.map((trend) => trend.title);

        const baseMemory: ScanMemory = {
          ...memory.value,
          excludedUrls: [
            ...new Set([...(parsed.data.excludeUrls ?? []), ...memory.value.excludedUrls]),
          ].slice(0, 300),
        };

        let lastError: {
          code: string;
          message: string;
          partial?: { sources: { url: string; title: string; snippet: string; platform: string }[]; providers: string[] };
        } | null = null;
        let attemptMemory = baseMemory;

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
          // A replan is only worth starting while the shared deadline has room
          // for the search and model phases that must follow it.
          if (attempt > 0 && remainingMs(budget) < SCAN_BUDGET_MS / 3) break;

          send({ type: 'phase', phase: 'plan' satisfies Phase, detail: attempt });
          // A box, not a `let`: TypeScript narrows a `let` assigned inside a
          // callback to `null` and would reject the read below.
          const failureBox: { current: PlanModelFailure | null } = { current: null };
          const plan: DiscoveryPlan = await planScan({
            llm: runtime.llm,
            memory: attemptMemory,
            trends: trendItems,
            trendsAvailable: trends.ok,
            directions: parsed.data.directions ?? [],
            budgetMs: budget.slice(Date.now(), { share: PLAN_SHARE, ceilingMs: PLAN_TIMEOUT_MS }),
            onModelFailure: (failure) => {
              failureBox.current = failure;
            },
          });

          // The model did not answer at all. Searching next would spend the
          // remaining budget on snippets that nothing can analyse, and a second
          // attempt would hit the same provider — stop and name the problem.
          // (A model that *answered* with an unusable plan still falls back:
          // the template round is a real result, not a cover-up.)
          const planFailure = failureBox.current;
          if (planFailure !== null) {
            send({
              type: 'error',
              code: planFailure.code,
              message: `规划阶段没有拿到模型回复：${planFailure.message}。本轮已停止检索，没有继续消耗检索配额；请到 /settings/llm 切换 provider 或模型后重试。`,
            });
            return;
          }

          // English queries first: the capped community ports (Reddit, GitHub)
          // only see the first few, and their corpus is English.
          const executed = [
            ...new Set([
              ...plan.queries.map((item) => item.query),
              ...pickDiscoveryQueries(FALLBACK_PROBES),
              ...DEMAND_PROBES,
            ]),
          ].sort((left, right) => englishFirst(left) - englishFirst(right));

          const result = await findOpportunities({
            ...runtime,
            plan,
            queries: executed,
            excludeUrls: attemptMemory.excludedUrls,
            priorFingerprints: priorFingerprints(attemptMemory),
            priorIdeas: attemptMemory.scans
              .flatMap((scan) => scan.opportunities)
              .map((item) => ({ title: item.title, problem: item.problem })),
            budget,
            onPhase: (phase: 'search' | 'filter' | 'model', detail?: number) =>
              send({ type: 'phase', phase, detail }),
          });

          if (result.ok) {
            const excluded = new Set(attemptMemory.excludedUrls);
            const newUrls = result.value.sources.filter((source) => !excluded.has(source.url)).length;
            const total = result.value.sources.length;

            const socialQueries = (
              ['zhihu', 'xiaohongshu', 'douyin', 'twitter'] as const
            ).flatMap((platform) => {
              if (!existsSync(platformProfileDir(platform))) return [];
              const supported = executed.filter((item) => socialSupportsQuery(platform, item));
              const query = supported[SOCIAL_QUERY_OFFSETS[platform]];
              return query === undefined ? [] : [{ platform, query: socialQueryFor(platform, query) }];
            });

            // Built before the insert so the row stores exactly what the page
            // renders: reopening `/discover` replays this instead of scanning.
            const draft: DiscoveryResult = {
              scanId: null,
              ...result.value,
              queries: executed,
              socialQueries,
              angles: plan.angles,
              rationale: plan.rationale,
              strategy: plan.strategy,
              novelty: { newUrls, total, ratio: total === 0 ? 0 : newUrls / total },
              avoided: attemptMemory.excludedUrls.length,
              providers: result.value.providers,
            };
            const stored = await recordScan({
              plan,
              queries: executed,
              result: draft,
              trendTitles,
            });
            const value: DiscoveryResult = {
              ...draft,
              scanId: stored.ok ? stored.value : null,
            };
            send({ type: 'result', value });
            return;
          }

          lastError = {
            code: result.code,
            message: result.message,
            ...(result.partial === undefined ? {} : { partial: result.partial }),
          };

          // A duplicate-heavy, empty or ungrounded round is worth exactly one
          // replan; a model/provider failure is not, because the next attempt
          // would hit the same provider state.
          // Only a different angle/query set can fix these; re-running the
          // model on a slow provider after an evidence rejection only doubles
          // the wait (`find` already does one corrective retry internally).
          if (result.code !== 'TOO_SIMILAR' && result.code !== 'NO_SOURCES') {
            break;
          }

          attemptMemory = {
            ...attemptMemory,
            scans: [
              {
                angles: plan.angles,
                queries: plan.queries.map((item) => item.query),
                opportunities: [],
                createdAt: new Date().toISOString(),
              },
              ...attemptMemory.scans,
            ],
          };
        }

        send({
          type: 'error',
          code: lastError?.code ?? 'SCAN_FAILED',
          message:
            lastError?.code === 'TOO_SIMILAR'
              ? '连续两轮结果都与最近扫描过于相似，稍后再扫或检查搜索配置。'
              : (lastError?.message ?? '扫描失败：服务端错误'),
          ...(lastError?.partial === undefined ? {} : { partial: lastError.partial }),
        });
      } catch {
        send({ type: 'error', code: 'SCAN_FAILED', message: '扫描失败：服务端错误' });
      } finally {
        clearTimeout(watchdog);
        request.signal.removeEventListener('abort', onAbort);
        scanInFlight = false;
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
