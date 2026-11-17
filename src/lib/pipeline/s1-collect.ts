import { setTimeout as sleep } from 'node:timers/promises';

import type { CrawlPort } from '@/lib/crawl/port';
import { canonicalizeUrl } from '@/lib/evidence/canonical-url';
import { hammingDistance, simhash64 } from '@/lib/evidence/simhash';
import { writeSnapshot } from '@/lib/evidence/snapshot';
import { assertAlive } from '@/lib/quota/deadline';
import { ok, type Result } from '@/lib/quota/types';
import type { SearchHit, SearchPort } from '@/lib/search/port';
import type { InsertSourceInput, RecordQueryInput } from '@/lib/runs/sources-repository';

import { hasBusinessSignal, isBlockedSource, relevanceScore } from '@/lib/discovery/sources';

import { buildAngles, type AngleGroup } from './angles';
import type { RunContext } from './context';

/** Matches the build plan's "5 hits per query" cap. */
const SEARCH_LIMIT = 5;

/**
 * API-backed platforms already returned the content in the search hit (an HN
 * comment, a Reddit self-post, an issue body). Crawling them is often blocked
 * by robots or an anti-bot wall, so their snippet becomes the snapshot and the
 * quote gate still verifies against real text.
 */
const SNIPPET_PLATFORMS: Readonly<Record<string, true>> = {
  reddit: true,
  hn: true,
  github: true,
};
const SNIPPET_MIN_CHARS = 40;
/** Bound extraction cost: snippets bypass the crawl cap, not the run budget. */
const SNIPPET_SOURCE_CAP = 40;

/**
 * Ceiling on the window left open for a human inside one crawl. The browser
 * tier has its own default (two minutes); this keeps a single page from
 * consuming a whole run's deadline when the operator is away.
 */
const HUMAN_WAIT_CAP_MS = 120_000;

/** Two pages this close are the same content republished; keep the first. */
export const SIMHASH_DUPLICATE_THRESHOLD = 3;

export interface S1Summary {
  /** Rows newly inserted by this run. */
  sources: number;
  /** URLs that were never fetched (quota, robots) or failed. */
  skipped: number;
  /** Pages behind a login wall or captcha; queued for a person, never retried here. */
  needsHuman: number;
}

export interface CollectDeps {
  searchPorts: readonly SearchPort[];
  crawl: CrawlPort;
  /** One claim per search call; a refused claim skips that port, not the run. */
  quota: { claim(source: string): Promise<Result<unknown>> };
  repo: {
    insertSource(input: InsertSourceInput): Promise<Result<{ id: number; inserted: boolean }>>;
    listSourceUrls(runId: number): Promise<Result<string[]>>;
  };
  /** Optional audit log; its failure never fails the run. */
  recordQuery?: (input: RecordQueryInput) => Promise<Result<unknown>>;
  /** Defaults to `SNAPSHOT_DIR` (then `./data/snapshots`) via `writeSnapshot`. */
  snapshotDir?: string;
  /**
   * Politeness and volume caps from the operator's crawl settings. Absent means
   * "no extra delay, no page cap" — the pre-settings behaviour.
   */
  limits?: { delayMs: number; maxPages: number };
  /** LLM query planning; `null`/absent falls back to the template groups. */
  planQueries?: ((idea: string) => Promise<AngleGroup[] | null>) | undefined;
  onEvent?: (type: string, payload: Record<string, unknown>) => Promise<void>;
  now?: () => Date;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Collection telemetry must never abort collection: a run that already fetched
 * pages keeps them even if writing the event fails.
 */
async function emit(
  deps: Pick<CollectDeps, 'onEvent'>,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await deps.onEvent?.(type, payload);
  } catch {
    // Intentionally swallowed: the source insert is the durable record.
  }
}

/**
 * `ctx.angles` is S0's decision; S1 rebuilds the same groups from the idea with
 * templates, so the list only filters. An unknown set (older runs stored user
 * text) falls back to every group rather than silently collecting nothing.
 */
function selectGroups(ctx: RunContext): AngleGroup[] {
  const all = buildAngles(ctx.idea);
  if (ctx.angles.length === 0) return all;

  const wanted = new Set(ctx.angles);
  const selected = all.filter((group) => wanted.has(group.angle));
  return selected.length > 0 ? selected : all;
}

/**
 * S1: angles → queries → search → dedupe → crawl → snapshot → `sources`, one
 * event per outcome and a progress event after every query. No LLM, no
 * concurrency pool: the search adapters' limiter and the crawler already pace
 * the external calls, and serial execution keeps quota accounting honest.
 */
export async function collectS1(ctx: RunContext, deps: CollectDeps): Promise<Result<S1Summary>> {
  const now = deps.now ?? (() => new Date());

  // Stage entrance check, before any external call.
  const alive = assertAlive(ctx.deadlineAt, now());
  if (!alive.ok) return alive;

  const planned =
    deps.planQueries === undefined ? null : await deps.planQueries(ctx.idea).catch(() => null);
  const groups = planned !== null && planned.length > 0 ? planned : selectGroups(ctx);
  const total = groups.reduce((sum, group) => sum + group.queries.length, 0);
  if (total === 0) return ok({ sources: 0, skipped: 0, needsHuman: 0 });

  const seeded = await deps.repo.listSourceUrls(ctx.runId);
  if (!seeded.ok) return seeded;

  const seen = new Set(seeded.value);
  /** Fingerprints of snapshots stored by this run, for near-duplicate detection. */
  const fingerprints: bigint[] = [];

  const delayMs = deps.limits?.delayMs ?? 0;
  const maxPages = deps.limits?.maxPages ?? Number.POSITIVE_INFINITY;
  /** Pages actually fetched by this run; the cap counts attempts, not successes. */
  let fetched = 0;
  let capped = false;

  let sources = 0;
  let skipped = 0;
  let needsHuman = 0;
  let done = 0;
  /**
   * Platforms whose browser session already proved expired in this run.
   *
   * Without this, every hit from that platform opens the browser again, waits
   * out the settle budget, hits the same login wall and moves on — which is
   * exactly the "it jumps to the next site without collecting" behaviour. One
   * wall per platform is enough to queue the rest.
   */
  const walledPlatforms = new Set<string>();
  /** Slow ports (Reddit, GitHub) serve a bounded number of queries per run. */
  const portCalls = new Map<string, number>();
  let snippetSources = 0;

  /** One port sweep: records queries, crawls hits, and reports what happened. */
  async function collectFromPorts(
    query: string,
    angle: string,
    ports: readonly SearchPort[],
  ): Promise<{ ok: true; hits: number; capped: boolean } | { ok: false; failure: Result<never> }> {
    let hitsFound = 0;

    for (const port of ports) {
      // A port that cannot answer this language is skipped without spending
      // its query budget or a quota claim.
      if (port.supportsQuery !== undefined && !port.supportsQuery(query)) continue;
      const used = portCalls.get(port.id) ?? 0;
      if (port.maxQueries !== undefined && used >= port.maxQueries) continue;
      portCalls.set(port.id, used + 1);

      const claimed = await deps.quota.claim(port.id);
      if (!claimed.ok) {
        skipped += 1;
        continue;
      }

      let hits: SearchHit[];
      try {
        hits = await port.search(query, { limit: SEARCH_LIMIT });
      } catch (error) {
        skipped += 1;
        await emit(deps, 'query.failed', {
          stage: 'S1',
          angle,
          query,
          provider: port.id,
          message: messageOf(error),
        });
        continue;
      }
      hitsFound += hits.length;

      if (deps.recordQuery) {
        const recorded = await deps.recordQuery({
          runId: ctx.runId,
          angle,
          provider: port.id,
          text: query,
          resultCount: hits.length,
        });
        // The query table is an audit trail; losing an entry never loses a source.
        if (!recorded.ok) {
          await emit(deps, 'query.unrecorded', { provider: port.id, query });
        }
      }

      for (const hit of hits) {
        const canonical = canonicalizeUrl(hit.url);
        if (canonical === null) {
          skipped += 1;
          await emit(deps, 'source.skipped', {
            stage: 'S1',
            url: hit.url,
            reason: 'invalid_url',
          });
          continue;
        }
        // Already stored by this run (or a previous attempt of it): no re-fetch.
        if (seen.has(canonical)) continue;

        // Search engines happily return Wikipedia or an events listing for a
        // Stripe query. Drop pages that share no term with the query and carry
        // no commercial signal before they spend a crawl and a page slot.
        const hitText = `${hit.title}\n${hit.snippet}`;
        if (isBlockedSource(hit.url)) {
          skipped += 1;
          seen.add(canonical);
          await emit(deps, 'source.skipped', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: 'blocked_host',
          });
          continue;
        }
        if (relevanceScore(hit, query) === 0 && !hasBusinessSignal(hitText)) {
          skipped += 1;
          seen.add(canonical);
          await emit(deps, 'source.skipped', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: 'off_topic',
          });
          continue;
        }

        // First-hand API content: store its snippet instead of crawling a page
        // that robots/anti-bot rules will refuse anyway.
        if (
          SNIPPET_PLATFORMS[hit.platform] === true &&
          hit.snippet.trim().length >= SNIPPET_MIN_CHARS &&
          snippetSources < SNIPPET_SOURCE_CAP
        ) {
          const text = `${hit.title}\n${hit.snippet}`.trim();
          const fingerprint = simhash64(text);
          if (
            fingerprints.some(
              (stored) => hammingDistance(stored, fingerprint) <= SIMHASH_DUPLICATE_THRESHOLD,
            )
          ) {
            skipped += 1;
            seen.add(canonical);
            await emit(deps, 'source.skipped', {
              stage: 'S1',
              url: canonical,
              platform: hit.platform,
              reason: 'near_duplicate',
            });
            continue;
          }

          let writtenFromSnippet;
          try {
            writtenFromSnippet = await writeSnapshot({
              text,
              url: canonical,
              ...(deps.snapshotDir === undefined ? {} : { dir: deps.snapshotDir }),
            });
          } catch (error) {
            skipped += 1;
            await emit(deps, 'source.failed', {
              stage: 'S1',
              url: canonical,
              code: 'SNAPSHOT_FAILED',
              message: messageOf(error),
            });
            continue;
          }

          const insertedFromSnippet = await deps.repo.insertSource({
            runId: ctx.runId,
            canonicalUrl: canonical,
            platform: hit.platform,
            contentHash: writtenFromSnippet.hash,
            snapshotPath: writtenFromSnippet.textPath,
            crawlTier: 'snippet',
            fetchedAt: now(),
          });
          if (!insertedFromSnippet.ok) return { ok: false, failure: insertedFromSnippet };

          seen.add(canonical);
          fingerprints.push(fingerprint);
          if (insertedFromSnippet.value.inserted) {
            sources += 1;
            snippetSources += 1;
          }
          await emit(deps, 'source.added', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            title: hit.title,
            sourceId: insertedFromSnippet.value.id,
            snapshotHash: writtenFromSnippet.hash,
            duplicate: !insertedFromSnippet.value.inserted,
            via: 'snippet',
          });
          continue;
        }

        // The cap is a run budget, not a per-query one: once it is reached the
        // remaining hits are not fetched at all.
        if (fetched >= maxPages) return { ok: true, hits: hitsFound, capped: true };

        const aliveHit = assertAlive(ctx.deadlineAt, now());
        if (!aliveHit.ok) return { ok: false, failure: aliveHit };

        if (fetched > 0 && delayMs > 0) await sleep(delayMs);
        fetched += 1;

        // Session already known dead for this platform: queue the hit without
        // opening another browser window that can only re-hit the same wall.
        if (walledPlatforms.has(hit.platform)) {
          needsHuman += 1;
          seen.add(canonical);
          await emit(deps, 'source.needs_human', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: 'login',
          });
          continue;
        }

        // Cap the human wait by what is left of the run: a window left open for
        // a captcha must never be the reason the run blows its deadline.
        const remainingMs =
          ctx.deadlineAt === null ? undefined : ctx.deadlineAt.getTime() - now().getTime();
        const humanWaitMs =
          remainingMs === undefined ? undefined : Math.max(0, Math.min(remainingMs, HUMAN_WAIT_CAP_MS));

        let crawled;
        try {
          crawled = await deps.crawl.crawl(hit.url, humanWaitMs === undefined ? {} : { humanWaitMs });
        } catch (error) {
          skipped += 1;
          await emit(deps, 'source.failed', {
            stage: 'S1',
            url: canonical,
            code: 'CRAWL_ERROR',
            message: messageOf(error),
          });
          continue;
        }

        if (crawled.status === 'needs_human') {
          needsHuman += 1;
          if (crawled.reason === 'login') walledPlatforms.add(hit.platform);
          // Queued for a person: re-fetching it for the next query in this run
          // would only re-detect the same wall.
          seen.add(canonical);
          await emit(deps, 'source.needs_human', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: crawled.reason,
          });
          continue;
        }

        if (crawled.status === 'skipped') {
          skipped += 1;
          // A policy skip is terminal by definition; never fetch it again here.
          seen.add(canonical);
          await emit(deps, 'source.skipped', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: crawled.reason,
          });
          continue;
        }

        if (crawled.status === 'error') {
          skipped += 1;
          await emit(deps, 'source.failed', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            code: crawled.code,
          });
          continue;
        }

        const { snapshot } = crawled;
        const fingerprint = simhash64(snapshot.text);
        if (
          fingerprints.some(
            (stored) => hammingDistance(stored, fingerprint) <= SIMHASH_DUPLICATE_THRESHOLD,
          )
        ) {
          skipped += 1;
          seen.add(canonical);
          await emit(deps, 'source.skipped', {
            stage: 'S1',
            url: canonical,
            platform: hit.platform,
            reason: 'near_duplicate',
          });
          continue;
        }

        let written;
        try {
          written = await writeSnapshot({
            text: snapshot.text,
            html: snapshot.html,
            url: canonical,
            ...(deps.snapshotDir === undefined ? {} : { dir: deps.snapshotDir }),
          });
        } catch (error) {
          skipped += 1;
          await emit(deps, 'source.failed', {
            stage: 'S1',
            url: canonical,
            code: 'SNAPSHOT_FAILED',
            message: messageOf(error),
          });
          continue;
        }

        const inserted = await deps.repo.insertSource({
          runId: ctx.runId,
          canonicalUrl: canonical,
          platform: hit.platform,
          contentHash: written.hash,
          snapshotPath: written.textPath,
          crawlTier: crawled.settled === undefined ? 'static' : 'browser',
          fetchedAt: now(),
        });
        // A storage failure is not one bad source: nothing after it can be trusted.
        if (!inserted.ok) return { ok: false, failure: inserted };

        seen.add(canonical);
        fingerprints.push(fingerprint);
        if (inserted.value.inserted) sources += 1;

        await emit(deps, 'source.added', {
          stage: 'S1',
          url: canonical,
          platform: hit.platform,
          title: hit.title,
          sourceId: inserted.value.id,
          snapshotHash: written.hash,
          duplicate: !inserted.value.inserted,
        });
      }
    }

    return { ok: true, hits: hitsFound, capped: false };
  }

  const primaryPorts = deps.searchPorts.filter((port) => port.fallback !== true);
  const fallbackPorts = deps.searchPorts.filter((port) => port.fallback === true);

  outer: for (const group of groups) {
    for (const query of group.queries) {
      const aliveHere = assertAlive(ctx.deadlineAt, now());
      if (!aliveHere.ok) return aliveHere;

      const primary = await collectFromPorts(query, group.angle, primaryPorts);
      if (!primary.ok) return primary.failure;
      if (primary.capped) {
        capped = true;
        break outer;
      }

      // Platform adapters reached nothing usable — sessions, keys or markup
      // may all be missing — so the keyed web search answers this query.
      if (primary.hits === 0 && fallbackPorts.length > 0) {
        await emit(deps, 'query.fallback', {
          stage: 'S1',
          angle: group.angle,
          query,
          providers: fallbackPorts.map((port) => port.id),
        });

        const fallback = await collectFromPorts(query, group.angle, fallbackPorts);
        if (!fallback.ok) return fallback.failure;
        if (fallback.capped) {
          capped = true;
          break outer;
        }
      }

      done += 1;
      await emit(deps, 'stage.progress', { stage: 'S1', done, total, sources });
    }
  }

  if (capped) {
    // The run still succeeds; the cap is an operator budget, not a failure.
    await emit(deps, 'stage.capped', { stage: 'S1', maxPages, sources, skipped });
  }

  return ok({ sources, skipped, needsHuman });
}
