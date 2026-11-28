import type { LlmPort } from '@/lib/llm/port';
import type { SearchPort } from '@/lib/search/port';

import { resolvePlannedAngle } from './angles';
import { parseJsonObject } from './json';
import { scanLog } from './log';
import {
  IDEA_REPEAT_WITHIN_ROUND,
  ideaTokens,
  isNovelFingerprint,
  isRepeatedIdea,
  opportunityFingerprint,
} from './novelty';
import type { ScanBudget } from './budget';
import { DISCOVERY_HITS_PER_QUERY, pickDiscoveryQueries } from './queries';
import {
  hasBusinessSignal,
  hasDemandLanguage,
  isFirstHandSource,
  quoteGrounded,
  selectSources,
  sourceText,
} from './sources';
import {
  discoverySchema,
  type DiscoveryPlan,
  type DiscoverySource,
  type Opportunity,
} from './types';

/**
 * Enough context for the model without turning the prompt into a crawl.
 *
 * Raised with the angle coverage: every planned angle is analysed against this
 * pool, so a round naming five directions needs more than the two-angle era's
 * twelve snippets to give each one something to cite.
 */
export const MAX_SOURCES = 20;

/**
 * At least this many sources must survive filtering, or the scan is too thin.
 * Two still refuses a scan built on one lucky link, while the quote, angle and
 * novelty gates keep a thin result honest.
 */
export const MIN_SOURCES = 2;

/**
 * Discovery is an interactive scan: a model that has not answered in this long
 * is better reported as unavailable than left spinning behind the dialog.
 *
 * These are *ceilings*, not budgets: when the scan passes a shared deadline the
 * granted slice wins. Without that, a plan + search + two angles + a corrective
 * retry + a second route attempt each got their own full allowance and the sum
 * reached twenty minutes.
 */
export const DISCOVERY_LLM_TIMEOUT_MS = 260_000;

/**
 * Ceiling for the whole analysis phase (all angles together).
 *
 * It used to be `0.75 × DISCOVERY_LLM_TIMEOUT_MS ≈ 195s`, which is why a round
 * that planned four angles answered one and starved three: a single 180s call
 * consumed the phase. The phase is a scheduling window, not one model call, so
 * it gets its own ceiling sized for "3–5 angles × ~60s, with retries".
 */
export const ANALYSIS_PHASE_CEILING_MS = 600_000;

/**
 * One angle's completion; sequential so the provider answers one at a time.
 *
 * Measured call latencies for this prompt: 16–106s, with the 8k cap added on
 * top. 120s left almost no margin, so a healthy-but-slow answer was cut and
 * reported as a provider timeout; 180s covers the observed spread.
 */
const PER_ANGLE_TIMEOUT_MS = 180_000;

/** At least this much time must remain to start another model call. */
const MIN_MODEL_SLICE_MS = 5_000;

/**
 * Output ceilings for the analysis calls.
 *
 * The prompt asks for 1–2 ideas per angle and 3–5 overall; each idea is ~200
 * tokens of JSON. Without a cap this model wrote 8.5k tokens of prose and
 * timed out at 120s, while the same call capped at 2k finished in 31s
 * (measured).
 *
 * The caps must cover *reasoning* as well as the answer: providers count
 * `reasoning_tokens` inside `max_tokens` (measured: 148 of 277 completion
 * tokens were reasoning). At 1.6k and even 4k the model spent the whole budget
 * thinking and returned `content: ""`, which surfaced as 「模型不可用」 — the
 * model was fine, our ceiling was the problem. 8k leaves room for both; a
 * response that still comes back empty or cut is retried at double the cap.
 */
const PER_ANGLE_MAX_OUTPUT_TOKENS = 8_000;

/**
 * Tries per angle. A single attempt made a round fail on one flaky call even
 * though another angle had answered; providers here intermittently return
 * `empty` or 429, and one retry costs far less than a failed scan.
 *
 * Three, not two: measured, one round produced `returned=0` twice before the
 * third call returned ideas — the model is genuinely inconsistent at this task.
 */
const ANGLE_ATTEMPTS = 3;

/**
 * Angles analysed at once. With one worker a hung call could consume the whole
 * analysis phase; with more, a single provider key starts refusing. Two keeps
 * four to six angles inside one phase.
 */
const ANGLE_CONCURRENCY = 2;
const SINGLE_PROMPT_MAX_OUTPUT_TOKENS = 12_000;

export type DiscoveryPorts = {
  /** Scraped engines and the keyed fallback, already ordered by preference. */
  searchPorts: readonly SearchPort[];
  llm: LlmPort;
  /** Injected so tests can pin the sampled queries. */
  random?: () => number;
  /** Sources an earlier scan already used; a rescan must not repeat them. */
  excludeUrls?: readonly string[];
  /** Injected queries (tests); production samples the pool instead. */
  queries?: readonly string[];
  /** This round's angles and queries; without it the static pool is used. */
  plan?: DiscoveryPlan | undefined;
  /** Fingerprints of recent opportunities; near-duplicates are dropped. */
  priorFingerprints?: readonly string[] | undefined;
  /** Titles/problems of recent opportunities, so the model can avoid repeats. */
  priorIdeas?: readonly { title: string; problem: string }[] | undefined;
  /** Streaming progress: search → filter → model. */
  onPhase?: (phase: 'search' | 'filter' | 'model', detail?: number) => void;
  /**
   * The scan's shared wall-clock allowance. Every model call takes a slice of
   * what is left instead of its own ceiling, so the phases cannot add up to
   * many minutes. Absent means "no shared budget" (tests, direct callers).
   */
  budget?: ScanBudget | undefined;
  /** Injectable clock so the budget is testable without waiting. */
  now?: () => number;
};

/** A logged-in platform the scan could not use, and why. */
export interface DiscoveryIssue {
  platform: string;
  reason: 'login' | 'captcha' | 'blocked' | 'selector';
}

/** The scan's own findings; the route adds memory and novelty metadata. */
export interface DiscoveryValue {
  sources: DiscoverySource[];
  opportunities: Opportunity[];
  /**
   * Set when the model answered with zero ideas. The deck renders an empty
   * state with this line; it is a result, not an error.
   */
  noDirections?: string;
  /** Platforms that returned nothing for a fixable reason. */
  socialIssues: DiscoveryIssue[];
  /** True when the returned ideas had to be shipped without a paid signal. */
  commercialGap: boolean;
  providers: string[];
  elapsedMs: number;
  model: string;
}

export type DiscoveryOutcome =
  | { ok: true; value: DiscoveryValue }
  | {
      ok: false;
      code: 'NO_SOURCES' | 'LLM_UNAVAILABLE' | 'INVALID_OUTPUT' | 'TOO_SIMILAR';
      message: string;
      /** What was already collected, so a model outage still shows the search. */
      partial?: { sources: DiscoverySource[]; providers: string[] };
    };

/**
 * Uses the same phrase-shaped queries as S0, but stops at snippets: discovery
 * is a lead generator, not evidence. Crawling a page here would spend the
 * operator's crawl budget before the user has chosen an idea.
 */
export async function findOpportunities(deps: DiscoveryPorts): Promise<DiscoveryOutcome> {
  const startedAt = Date.now();
  deps.onPhase?.('search');
  const excluded = new Set(deps.excludeUrls ?? []);
  const queries = [
    ...new Set(
      deps.queries ??
        deps.plan?.queries.map((item) => item.query) ??
        pickDiscoveryQueries(undefined, deps.random),
    ),
  ];
  const angles = deps.plan?.angles ?? [];
  const allowedAngles = new Set(angles);
  const prior = deps.priorFingerprints ?? [];
  const priorIdeas = deps.priorIdeas ?? [];

  // One query at a time, in order. Running them together spent every port's
  // budget on the first second and made the round look like a single blended
  // search; sequential rounds keep each topic's hits attributable and let the
  // deadline stop the tail instead of the whole batch.
  const portCalls = new Map<string, number>();
  const portSeen = new Map<string, number>();
  /**
   * Why a platform answered with nothing. Collected across the parallel query
   * loop and deduplicated, so the UI can say "小红书需要重新登录" instead of
   * showing a scan with three empty platforms and no explanation.
   */
  const socialIssues: DiscoveryIssue[] = [];
  const noteIssue = (issue: DiscoveryIssue): void => {
    if (socialIssues.some((seen) => seen.platform === issue.platform && seen.reason === issue.reason)) {
      return;
    }
    socialIssues.push(issue);
    scanLog(`social issue: ${issue.platform} ${issue.reason}`);
  };
  const searchClock = deps.now ?? Date.now;
  const perQuery: {
    provider: string;
    hits: { url: string; title: string; snippet: string; platform: string }[];
  }[][] = [];
  for (const [index, query] of queries.entries()) {
    // Every remaining query would break on its first port anyway; stopping the
    // outer loop keeps the log and the UI honest about where the round ended.
    if (deps.budget !== undefined && deps.budget.expired(searchClock())) {
      scanLog(`search phase stopped after ${index} of ${queries.length} queries`);
      break;
    }
    deps.onPhase?.('search', index);
    const answered: {
      provider: string;
      hits: { url: string; title: string; snippet: string; platform: string }[];
    }[] = [];

    for (const port of deps.searchPorts) {
      // The search phase must respect the scan deadline too. The social ports
      // drive a headed browser (launch + goto + scroll ≈ 20s each), so a
      // handful of them can outlast the whole interactive budget while the UI
      // still shows "检索中".
      if (deps.budget !== undefined && deps.budget.expired(searchClock())) {
        scanLog(`search phase stopped at the scan deadline (query="${query}")`);
        break;
      }
      // Slow platforms serve a bounded number of queries per scan; queries a
      // port cannot answer do not spend its budget.
      if (port.supportsQuery !== undefined && !port.supportsQuery(query)) continue;
      const seen = portSeen.get(port.id) ?? 0;
      portSeen.set(port.id, seen + 1);
      if (port.queryOffset !== undefined && seen < port.queryOffset) continue;
      const used = portCalls.get(port.id) ?? 0;
      if (port.maxQueries !== undefined && used >= port.maxQueries) continue;
      portCalls.set(port.id, used + 1);
      try {
        const hits = await port.search(query, {
          limit: DISCOVERY_HITS_PER_QUERY,
          onIssue: (issue) => noteIssue({ platform: issue.platform, reason: issue.reason }),
        });
        if (hits.length === 0) continue;
        answered.push({
          provider: port.id,
          hits: hits.map((hit) => ({
            url: hit.url,
            title: hit.title,
            snippet: hit.snippet,
            platform: hit.platform,
          })),
        });
      } catch {
        // A blocked engine is expected; the next port (or the keyed fallback)
        // gets the same query. Only a total wash-out fails the scan.
      }
    }

    perQuery.push(answered);
  }

  const candidates: { source: DiscoverySource; query: string }[] = [];
  const providers = new Set<string>();

  perQuery.forEach((answered, index) => {
    const query = queries[index] ?? '';
    for (const { provider, hits } of answered) {
      providers.add(provider);
      for (const hit of hits) {
        if (excluded.has(hit.url)) continue;
        candidates.push({ source: hit, query });
      }
    }
  });

  // Relevance gate: blocked farms, non-commercial strangers and near-duplicate
  // pages are removed before the model ever sees them.
  deps.onPhase?.('filter');
  const sources = selectSources(candidates, MAX_SOURCES);
  deps.onPhase?.('filter', sources.length);

  if (sources.length < MIN_SOURCES) {
    return {
      ok: false,
      code: 'NO_SOURCES',
      message: `通过商业相关性筛选的片段只有 ${sources.length} 条，样本不足：换一轮或检查搜索配置。`,
    };
  }

  deps.onPhase?.('model', sources.length);

  const clock = deps.now ?? Date.now;
  const budget = deps.budget;

  /**
   * How long one model call may take: its own ceiling, capped by the share of
   * the scan budget that is left. `0` means "do not start" — better to report a
   * timeout than to begin a call that cannot finish.
   */
  function modelSlice(share: number, ceilingMs: number): number {
    if (budget === undefined) return ceilingMs;
    return budget.slice(clock(), { share, ceilingMs });
  }

function countOf(text: string, token: string): number {
  return text.split(token).length - 1;
}

/** Braces and brackets match up: the JSON was not cut mid-object. */
function balanced(text: string): boolean {
  return countOf(text, '{') === countOf(text, '}') && countOf(text, '[') === countOf(text, ']');
}

  async function askOnce(
    prompt: { system: string; user: string },
    signal: AbortSignal,
    timeoutMs: number,
    maxItems?: number,
    race?: boolean,
    maxOutputTokens?: number,
  ) {
    try {
      // Text rather than `structured`: several OpenAI-compatible providers
      // hang or ignore `response_format` here, while the prompt already spells
      // out the exact JSON object. Parse and validate locally instead.
      const ask = (cap: number | undefined) =>
        deps.llm.text(prompt, {
          profile: 'bulk',
          timeoutMs,
          signal,
          ...(maxItems === undefined ? {} : { maxItems }),
          ...(race === true ? { race: true } : {}),
          // Measured: unbounded, this model wrote 8.5k tokens for a 1–2 idea
          // answer and blew the 120s ceiling; capped at 2k the same call
          // finishes in 31s. The schema already bounds the ideas, so the cap
          // only removes prose the parser would have thrown away.
          ...(cap === undefined ? {} : { maxOutputTokens: cap }),
        });

      // Provider `max_tokens` covers reasoning tokens too, so an exhausted
      // budget comes back as empty `content` rather than a short answer.
      // Doubling (not dropping the cap) keeps runaway prose bounded while
      // giving the reasoning room it actually needs.
      const retryCap = maxOutputTokens === undefined ? undefined : maxOutputTokens * 2;

      let result = await ask(maxOutputTokens);
      if (!result.ok && retryCap !== undefined && /\bempty\b/i.test(result.message)) {
        scanLog(`capped answer came back empty (cap=${maxOutputTokens}); retrying at ${retryCap}`);
        result = await ask(retryCap);
      }
      if (!result.ok) return result;

      let text = result.value.text;
      let parsed = parseJsonObject(text);
      // A prefix of the answer is not "the model cannot follow the format": it
      // is our own token ceiling cutting it. `finish_reason: "length"` is the
      // provider telling us so; unmatched brackets catch gateways that do not
      // pass it through. Retry once with a budget large enough for the JSON
      // instead of sending the operator to swap a model that works.
      if (parsed === null && retryCap !== undefined) {
        const cut = !balanced(text);
        if (cut) {
          scanLog(`answer cut at ${maxOutputTokens} tokens (${text.length} chars); retrying at ${retryCap}`);
          const bigger = await ask(retryCap);
          if (bigger.ok) {
            result = bigger;
            text = bigger.value.text;
            parsed = parseJsonObject(text);
          }
        }
      }
      if (parsed === null) {
        // Report *why*: an answer cut at the token cap and a model that ignores
        // the format need opposite fixes, and the generic message named only
        // the second one.
        return {
          ok: false as const,
          code: 'bad_output',
          message: balanced(text)
            ? `模型输出不是合法 JSON（${text.length} 字符）`
            : `模型输出被截断（${text.length} 字符，括号不配对），不是模型不遵守格式`,
        };
      }
      const decoded = discoverySchema.safeParse(parsed);
      if (!decoded.success) {
        // Valid JSON that misses the contract is a different fix: the model
        // answered but ignored required fields (audience / signal / mvp …), so
        // say which ones instead of reporting "not JSON".
        const missing = decoded.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('；');
        return {
          ok: false as const,
          code: 'bad_output',
          message: `模型输出的 JSON 缺少必需字段（${missing}）`,
        };
      }
      return {
        ok: true as const,
        value: {
          data: decoded.data,
          used: result.value.used,
          usage: result.value.usage,
        },
      };
    } catch {
      return null;
    }
  }

  // One request for 3–5 ideas forces a slow model to reason about diversity
  // and four sets of evidence at once; per-angle requests are smaller and a
  // single timeout no longer discards the whole round.
  /**
   * Why the last model call was unusable, so the failure message can name it.
   * "No answer" and "answered with garbage" need different advice: one is a
   * provider problem, the other a prompt/model-fit problem.
   */
  let lastModelFailure: { code: string; message: string } | null = null;

  function remember(outcome: { ok: true } | { ok: false; code: string; message: string } | null): void {
    if (outcome === null) {
      lastModelFailure = { code: 'LLM_TIMEOUT', message: '请求没有返回（超时或被中断）' };
      return;
    }
    if (!outcome.ok) lastModelFailure = { code: outcome.code, message: outcome.message };
  }

  async function askAngles(
    anglesToAsk: readonly string[],
  ): Promise<{ ideas: Opportunity[]; model: string } | null> {
    // The abort must not fire inside a healthy answer. `modelSlice` hands back
    // a share of what is left; a long plan phase can leave less than one model
    // answer needs, and aborting then reports a timeout the provider never had.
    // The whole analysis phase gets one deadline, sized for several angles plus
    // retries — not one model call's ceiling.
    const runMs = modelSlice(0.85, ANALYSIS_PHASE_CEILING_MS);
    if (runMs < MIN_MODEL_SLICE_MS) return null;
    const phaseEnd = clock() + runMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), runMs);
    // Every planned angle is analysed. Capping this at two made every round
    // return about two cards no matter how many directions the plan named —
    // the operator read that as "the scan only ever finds two things".
    //
    // Retries are appended to the queue rather than tried immediately, so the
    // scheduler is breadth-first: one pass over every angle, then a second pass
    // only for the ones that failed or answered with nothing.
    const queue: { angle: string; attempt: number }[] = anglesToAsk.map((angle) => ({
      angle,
      attempt: 1,
    }));
    const ideas: Opportunity[] = [];
    const models = new Set<string>();
    let succeeded = false;

    /**
     * One attempt at one angle.
     *
     * Measured live, a single attempt per angle failed the whole round while
     * one of three calls had in fact answered: providers intermittently return
     * `empty` (cap exhausted by reasoning) or 429. Retrying the *angle* is what
     * turns a flaky provider into a usable scan instead of a red error.
     */
    async function tryAngle(
      angle: string,
    ): Promise<{ ok: true; ideas: Opportunity[]; model: string } | { ok: false } | null> {
      if (controller.signal.aborted) return null;
      // Two angles run at once, so each gets a full attempt budget while the
      // phase still covers four to six of them. Sequentially, one hung call ate
      // the phase: measured, four planned angles produced one answered angle
      // and three starved ones.
      const left = Math.max(0, phaseEnd - clock());
      const perAngle = Math.min(PER_ANGLE_TIMEOUT_MS, left);
      if (left < MIN_MODEL_SLICE_MS) return null;
      const result = await askOnce(
        buildPrompt(sources, [angle], priorIdeas, undefined, angle),
        controller.signal,
        perAngle,
        // Every callable model starts at once and the first usable answer
        // wins: on this machine the primary intermittently needs >100s while a
        // fallback answers in ~10s, and walking the chain made the operator
        // wait for the slow one every time.
        undefined,
        true,
        PER_ANGLE_MAX_OUTPUT_TOKENS,
      );
      remember(result);
      if (result !== null && result.ok) {
        return { ok: true, ideas: result.value.data.opportunities, model: result.value.used.modelId };
      }
      return { ok: false };
    }

    async function worker(): Promise<void> {
      for (;;) {
        const next = queue.shift();
        if (next === undefined || controller.signal.aborted) return;
        const outcome = await tryAngle(next.angle);
        if (outcome === null) return;
        if (outcome.ok && outcome.ideas.length > 0) {
          succeeded = true;
          models.add(outcome.model);
          ideas.push(...outcome.ideas);
          continue;
        }
        // Failed, or answered with zero ideas: an empty answer is not a
        // verdict until the attempts run out (measured: the same prompt
        // returned two ideas on the next call). Re-queue behind the angles that
        // still have a first try, so one flaky angle cannot starve the rest.
        if (next.attempt < ANGLE_ATTEMPTS) {
          scanLog(
            `angle "${next.angle}" attempt ${next.attempt}/${ANGLE_ATTEMPTS} ` +
              (outcome.ok ? 'returned 0 ideas' : 'failed') +
              '; re-queued',
          );
          queue.push({ angle: next.angle, attempt: next.attempt + 1 });
          continue;
        }
        scanLog(`angle "${next.angle}" gave up after ${ANGLE_ATTEMPTS} attempts`);
        // A success with zero ideas still counts as "the model answered": it
        // keeps the round from being reported as a provider failure.
        if (outcome.ok) succeeded = true;
      }
    }

    try {
      // Two at a time: enough to keep the phase moving when one call hangs,
      // few enough that one provider key is not hammered (the chain already
      // races its own items per call).
      const workers = ANGLE_CONCURRENCY;
      await Promise.all(Array.from({ length: workers }, () => worker()));
    } finally {
      clearTimeout(timer);
    }
    return succeeded ? { ideas, model: [...models].join('+') } : null;
  }

  async function askModel(prompt: { system: string; user: string }) {
    // The single-prompt path is also the corrective retry, so it takes the
    // larger share: it is the caller's only remaining chance this round.
    const runMs = modelSlice(0.85, ANALYSIS_PHASE_CEILING_MS);
    if (runMs < MIN_MODEL_SLICE_MS) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), runMs);
    const timedOut = new Promise<null>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    try {
      return await Promise.race([
        askOnce(
          prompt,
          controller.signal,
          Math.max(MIN_MODEL_SLICE_MS, runMs - 5_000),
          undefined,
          true,
          SINGLE_PROMPT_MAX_OUTPUT_TOKENS,
        ),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const allowed = new Map(sources.map((source) => [source.url, source]));
  const check = (candidates: readonly Opportunity[]) =>
    validateCandidates(candidates, {
      allowed,
      angles,
      allowedAngles,
      prior,
      priorTokens: priorIdeas.map((idea) => ideaTokens(idea.title, idea.problem)),
      firstHandAvailable: sources.some((source) => isFirstHandSource(source.url)),
      demandAvailable: sources.some((source) => hasDemandLanguage(sourceText(source))),
    });

  const partial = { sources, providers: [...providers] };

  /**
   * One message for "the model phase produced nothing", naming the real cause:
   * an unusable answer and an unanswered request point at different fixes, and
   * reporting both as 超时 sent operators to swap a model that was answering.
   */
  function modelPhaseFailure(payload: { sources: DiscoverySource[]; providers: string[] }): DiscoveryOutcome {
    const failure = lastModelFailure;
    // Name the budget the call actually had when it timed out: "模型超时" alone
    // hid a slice that was too small for any answer (measured 78s vs the ~100s
    // this model needs), which made the operator swap a working model.
    const grantedMs = budget === undefined ? undefined : budget.slice(clock(), { share: 0.35 });
    const budgetNote =
      failure?.code === 'LLM_TIMEOUT' && grantedMs !== undefined && grantedMs > 0
        ? `（单次分析调用只拿到 ${Math.round(grantedMs / 1000)} 秒预算）`
        : '';
    const detail =
      failure === null
        ? '请求超时，本轮预算内没有 provider 返回结果'
        : `${failure.message}${budgetNote}`;
    return {
      ok: false,
      code: 'LLM_UNAVAILABLE',
      message:
        failure !== null && failure.code === 'bad_output'
          ? `模型返回的内容无法使用：${detail}。模型能连通但不遵守输出格式，建议在 /settings/llm 换一个更强的模型（已采集的片段保留在下方）。`
          : `模型阶段没有拿到可用结果：${detail}。请到 /settings/llm 换一个更快的模型后重试（已采集的片段保留在下方）。`,
      partial: payload,
    };
  }
  let modelLabel: string;
  let rawIdeas: Opportunity[];

  if (angles.length >= 2) {
    const run = await askAngles(angles);
    if (run === null) {
      return modelPhaseFailure(partial);
    }
    modelLabel = run.model;
    rawIdeas = run.ideas;
  } else {
    // Same reasoning as `ANGLE_ATTEMPTS`: one flaky or empty call must not end
    // the round when the next one usually answers.
    let asked = await askModel(buildPrompt(sources, angles, priorIdeas));
    for (let attempt = 1; attempt < ANGLE_ATTEMPTS; attempt += 1) {
      const emptyAnswer = asked !== null && asked.ok && asked.value.data.opportunities.length === 0;
      if (asked === null || (asked.ok && !emptyAnswer)) break;
      scanLog(`single-prompt analysis attempt ${attempt} gave no ideas; retrying`);
      asked = await askModel(buildPrompt(sources, angles, priorIdeas));
    }
    if (asked === null) {
      return modelPhaseFailure(partial);
    }
    if (!asked.ok) {
      return {
        ok: false,
        code: 'LLM_UNAVAILABLE',
        message: `灵感分析失败：${asked.message}${failureHint(asked.message)}`,
        partial,
      };
    }
    modelLabel = asked.value.used.modelId;
    rawIdeas = asked.value.data.opportunities;
  }

  // Zero ideas is a *verdict*, not a failure: the model read the snippets and
  // found nothing worth shipping, which the schema explicitly allows. It used
  // to be reported as INVALID_OUTPUT, so a working scan showed the same red
  // error box as a broken provider — the operator had no way to tell "no lead
  // this round" from "the model is down".
  if (rawIdeas.length === 0) {
    scanLog(`model=${modelLabel} returned=0 (model reported no opportunities)`);
    return {
      ok: true,
      value: {
        sources,
        opportunities: [],
        socialIssues,
        commercialGap: false,
        // The UI shows an empty deck with this line instead of a red error.
        noDirections:
          `模型读完了 ${sources.length} 条片段，没有找到能通过校验的方向。` +
          '这通常是本轮片段里确实没有可验证的商业线索：换一个更具体的扫描方向，或下一轮再试。',
        providers: [...providers],
        elapsedMs: Date.now() - startedAt,
        model: modelLabel,
      },
    };
  }

  let checked = check(rawIdeas);
  scanLog(
    `model=${modelLabel} returned=${rawIdeas.length} ` +
      `accepted=${checked.opportunities.length} ungrounded=${checked.ungrounded} ` +
      `unanchored=${checked.unanchored} noFirstHand=${checked.noFirstHand} ` +
      `noDemand=${checked.noDemand} offAngle=${checked.offAngle} duplicates=${checked.duplicates} ` +
      `angles=[${angles.join('|')}] demandSources=${sources.filter((source) => hasDemandLanguage(sourceText(source))).length}`,
  );

  // A model that ignored the evidence rules gets one corrective retry on the
  // same snippets: replanning costs a search round and may not fix the cause.
  if (
    checked.opportunities.length === 0 &&
    (checked.ungrounded > 0 || checked.unanchored > 0 || checked.noDemand > 0)
  ) {
    const problems = [
      checked.ungrounded > 0 ? `${checked.ungrounded} 条灵感的 quote 在片段里找不到原文` : '',
      checked.unanchored > 0 ? `${checked.unanchored} 条灵感没有引用带「商业线索」标记的片段` : '',
      checked.noFirstHand > 0 ? `${checked.noFirstHand} 条灵感没有引用带「真实讨论」标记的片段` : '',
      checked.noDemand > 0 ? `${checked.noDemand} 条灵感没有引用带「需求原话」标记的片段` : '',
      checked.placeholder > 0 ? `${checked.placeholder} 条输出是「无有效灵感」占位内容` : '',
    ]
      .filter((problem) => problem !== '')
      .join('；');

    const retry = await askModel(
      buildPrompt(
        sources,
        angles,
        priorIdeas,
        `${problems}。这一轮 quote 必须逐字来自片段，并且每条灵感至少引用一条带「商业线索」标记的片段；做不到就不要输出该条。`,
      ),
    );
    if (retry !== null && retry.ok) {
      const second = check(retry.value.data.opportunities);
      if (second.opportunities.length > 0) {
        modelLabel = retry.value.used.modelId;
        checked = second;
      }
    }
  }

  const { duplicates, offAngle, ungrounded, unanchored, noDemand, placeholder } = checked;
  // Evidence beats silence: a grounded, on-angle idea without a paid source is
  // still a lead. It ships flagged rather than failing the whole scan, and the
  // UI tells the operator what is missing.
  let opportunities = checked.opportunities;
  let commercialGap = false;
  if (opportunities.length === 0 && checked.unanchoredItems.length > 0) {
    opportunities = checked.unanchoredItems;
    commercialGap = true;
  }

  if (opportunities.length === 0) {
    if (duplicates > 0) {
      return {
        ok: false,
        code: 'TOO_SIMILAR',
        message: `本轮 ${duplicates} 个方向与最近扫描重复，已丢弃；换一个角度重试。`,
      };
    }
    return {
      ok: false,
      code: 'INVALID_OUTPUT',
      message: `模型输出未通过校验：引文不匹配 ${ungrounded}、缺少商业线索 ${unanchored}、缺少需求原话 ${noDemand}、角度不符 ${offAngle}、占位/无有效灵感 ${placeholder}，本次扫描作废。`,
    };
  }

  return {
    ok: true,
    value: {
      sources,
      opportunities,
      socialIssues,
      commercialGap,
      providers: [...providers],
      elapsedMs: Date.now() - startedAt,
      model: modelLabel,
    },
  };
}

/**
 * Turns the chain's terse codes into something the operator can act on: a
 * `network` failure is local connectivity, a `cooldown` means the provider was
 * marked unhealthy and will be skipped for a while.
 */
function failureHint(message: string): string {
  const hints: string[] = [];
  if (/network|fetch failed|adapter/i.test(message)) {
    hints.push('network 通常是到 provider 的网络或代理中断，已自动重试一次');
  }
  if (/cooldown/i.test(message)) {
    hints.push(
      'cooldown 表示该 provider 刚失败过，会跳过约 5 分钟；可在 /settings/llm 切换链后再试',
    );
  }
  return hints.length === 0 ? '' : `（${hints.join('；')}）`;
}

function buildPrompt(
  sources: readonly DiscoverySource[],
  angles: readonly string[],
  priorIdeas: readonly { title: string; problem: string }[],
  hint?: string,
  focus?: string,
): { system: string; user: string } {
  const ordered = [...sources].sort((left, right) => {
    const leftBusiness = hasBusinessSignal(`${left.title}\n${left.snippet}`) ? 1 : 0;
    const rightBusiness = hasBusinessSignal(`${right.title}\n${right.snippet}`) ? 1 : 0;
    return rightBusiness - leftBusiness;
  });

  const businessIndexes = ordered.flatMap((source, index) =>
    hasBusinessSignal(`${source.title}\n${source.snippet}`) ? [index + 1] : [],
  );
  const demandIndexes = ordered.flatMap((source, index) =>
    hasDemandLanguage(`${source.title}\n${source.snippet}`) ? [index + 1] : [],
  );

  const list = ordered
    .map((source, index) => {
      const marks = [
        businessIndexes.includes(index + 1) ? '[商业线索]' : '',
        isFirstHandSource(source.url) ? '[真实讨论]' : '',
        demandIndexes.includes(index + 1) ? '[需求原话]' : '',
      ]
        .filter((mark) => mark !== '')
        .join('');
      return `[${index + 1}] ${marks === '' ? '' : `${marks} `}${source.title}\nURL: ${source.url}\n片段: ${source.snippet.slice(0, 300)}`;
    })
    .join('\n\n');

  const requiredSources =
    businessIndexes.length === 0
      ? '（本轮没有含商业线索的片段）'
      : businessIndexes.map((index) => `[${index}]`).join(' ');

  // Broad keyword queries mostly surface discussion, not price lists. When the
  // round holds no commercial snippet, telling the model "do not output an idea
  // without one" would return zero ideas and turn a working scan into
  // INVALID_OUTPUT; ask for the grounded idea instead and let the deck flag it.
  const commercialRule =
    businessIndexes.length === 0
      ? '- 本轮没有含价格/付费线索的片段：只要片段里有真实的软件/开发场景描述，就可以输出灵感，但 problem 必须写清这是讨论里的抱怨而非已付费证据。'
      : '- 每条灵感的 evidence 至少引用一条下方「必选证据来源」里的编号；这些片段含价格、付费、招聘、外包或替代方案。没有商业线索可引用就不要输出这条灵感。';

  const firstHandAvailable = ordered.some((source) => isFirstHandSource(source.url));
  const demandRule =
    demandIndexes.length === 0
      ? '- 本轮没有带「需求原话」标记的片段：quote 必须是最接近用户抱怨的原话，不要用厂商文案或第三人称总结。'
      : '- 每条灵感的 evidence 至少一条 quote 来自带「需求原话」标记的片段（用户自己说「我需要/我想要/求推荐/愿意付费」）。没有可引用的需求原话就不要输出这条灵感。';

  const firstHandRule = firstHandAvailable
    ? '- 每条灵感至少一条引文来自带「真实讨论」标记的片段（Reddit / Hacker News / GitHub Issue / 论坛里用户自述）；没有真实讨论就不要输出这条灵感。'
    : '- 本轮没有带「真实讨论」标记的片段：可以引用普通网页，但 problem 必须写明这是二手描述，不要把厂商宣传语当用户原话。';

  const recentIdeas =
    priorIdeas.length === 0
      ? '（没有历史灵感）'
      : priorIdeas
          .slice(0, 12)
          .map(
            (idea, index) =>
              `${index + 1}. ${idea.title}｜${idea.problem.slice(0, 70)}`,
          )
          .join('\n');

  const angleRule =
    focus !== undefined
      ? `本轮只针对「${focus}」这个角度，angle 必须原样写成「${focus}」。`
      : angles.length === 0
        ? '每条灵感都要带 angle，用一个能说明买家与工作流的短标签。'
        : `本轮的 angle 只能从以下列表里取，且尽量让不同灵感落在不同角度上：\n${angles
            .map((angle) => `- ${angle}`)
            .join('\n')}`;
  // No fixed count: the operator wants every idea the evidence supports, not a
  // quota that makes a rich round look identical to a thin one. 2–4 per angle is
  // a range, not a cap — "不要凑数" is what keeps it honest.
  const ideaCount = focus === undefined ? '4–8' : '2–4';
  const perAngleRule =
    focus === undefined
      ? '${perAngleRule}'
      : '- 输出这个角度下所有能通过证据要求的灵感（通常 2–4 条，有几个写几个），不要为了凑数编造。';

  return {
    system: `你是独立开发者的灵感侦察员。只根据给定片段判断，不得补充搜索。
严格输出这个 JSON 结构，不要 markdown 代码块，不要解释：
{"opportunities":[{"title":"","problem":"","audience":"","angle":"","signal":"problem","currentAlternative":"","competitors":[],"monetization":"subscription","mvp":"","evidence":[{"url":"","quote":""}]}]}
输出 ${ideaCount} 个值得验证的产品灵感，尽量覆盖不同领域（中英文来源都要用到），不要反复描述同一个问题来凑数；每条都必须引用片段里的 URL，并给出原文短句作为 quote。
要求：
- problem 写用户的原话困境，不是功能清单。
- ${angleRule}
- signal 只能是 problem / seeking / paying / switching / recurring。
- currentAlternative 写用户现在怎么解决；competitors 只写片段里点名的产品或服务，没有就空数组。
- monetization 只能是 subscription / usage / one-time / service。
- mvp 写一个人 1–2 周能上线的范围；需要牌照、硬件、双边市场或大规模数据的想法不要输出。
${commercialRule}
${firstHandRule}
${demandRule}
- 片段之间互相矛盾或只是同一来源的重复，不要当成多个灵感。
- 不要重复「最近已产出的灵感」里的方向；如果确实要深挖，必须换买家或工作流，并在 title/problem 里体现差异。
${perAngleRule}
- 全部用中文。${hint === undefined ? '' : `\n\n上一轮的问题：${hint}`}`,
    user: `必选证据来源（含商业线索）：${requiredSources}\n\n最近已产出的灵感（不要重复）：\n${recentIdeas}\n\n候选片段：\n\n${list}\n\n请输出 opportunities 数组。`,
  };
}

type CandidateCheck = {
  /** Ideas dropped because they wrote to demand but cited no demand-language source. */
  noDemand: number;
  opportunities: Opportunity[];
  /** Grounded, on-angle, novel ideas with no commercial citation. */
  unanchoredItems: Opportunity[];
  duplicates: number;
  offAngle: number;
  ungrounded: number;
  unanchored: number;
  /** Ideas with no first-hand (community/issue) citation; used for correction. */
  noFirstHand: number;
  /** "（无有效灵感）" placeholders a model emits when it found nothing. */
  placeholder: number;
};

/**
 * Evidence gates for one model answer: angle membership, citation grounding,
 * a commercial anchor, and cross-scan novelty. Counts are returned even when
 * nothing survives, so the caller can explain the failure and correct it.
 */
function validateCandidates(
  candidates: readonly Opportunity[],
  context: {
    allowed: ReadonlyMap<string, DiscoverySource>;
    angles: readonly string[];
    allowedAngles: ReadonlySet<string>;
    prior: readonly string[];
    priorTokens: readonly ReadonlySet<string>[];
    firstHandAvailable: boolean;
    demandAvailable: boolean;
  },
): CandidateCheck {
  const opportunities: Opportunity[] = [];
  const unanchoredItems: Opportunity[] = [];
  const acceptedTokens: ReadonlySet<string>[] = [];
  /** Accepted fingerprints this round: catches a paraphrase SimHash sees but tokens miss. */
  const acceptedFingerprints: string[] = [];
  let duplicates = 0;
  let offAngle = 0;
  let ungrounded = 0;
  let unanchored = 0;
  let noFirstHand = 0;
  let noDemand = 0;
  let placeholder = 0;

  for (const candidate of candidates) {
    // A model that found nothing sometimes answers with a placeholder idea
    // ("(无有效灵感)", "不适用"); shipping that as a card would be a fake result.
    if (/无有效|没有有效|不适用|无相关灵感/.test(`${candidate.title}${candidate.problem}`)) {
      placeholder += 1;
      continue;
    }

    // The angle must resolve to one this round planned: an idea tagged with an
    // angle nobody chose is either a leftover from the prompt or a
    // hallucination. Models shorten the planner's label, so resolution allows
    // containment, but the stored angle is always the planned one.
    const angle =
      context.allowedAngles.size === 0
        ? candidate.angle.trim()
        : resolvePlannedAngle(candidate.angle, context.angles);
    if (angle === null) {
      offAngle += 1;
      continue;
    }

    // The model may copy a URL it was not given; such a citation cannot be
    // verified, so the whole candidate is dropped rather than shipped.
    const seenUrls = new Set<string>();
    const evidence = candidate.evidence.filter((item) => {
      const source = context.allowed.get(item.url);
      if (source === undefined || seenUrls.has(item.url)) return false;
      // The quote must exist in the source: URL-only citations let a model
      // attach a fabricated sentence to a real page.
      if (!quoteGrounded(item.quote, `${source.title}\n${source.snippet}`)) return false;
      seenUrls.add(item.url);
      return true;
    });
    if (evidence.length === 0) {
      ungrounded += 1;
      continue;
    }

    // Cross-scan novelty: a direction already produced in a recent round is
    // dropped even when the wording changes, so the radar does not hand back
    // the same idea with a new title.
    const fingerprint = opportunityFingerprint(candidate.title, candidate.problem);
    if (!isNovelFingerprint(fingerprint, context.prior)) {
      duplicates += 1;
      continue;
    }
    // Measured: two angles produced 「独立开发者营收共享页」 and 「小微 SaaS 的
    // 营收分享页」 — different words, one product. SimHash catches that
    // paraphrase where token overlap alone let both through.
    if (!isNovelFingerprint(fingerprint, acceptedFingerprints)) {
      duplicates += 1;
      continue;
    }

    // Two ideas built on the same workflow words are one lead. Compare with
    // previous rounds and with what this round already accepted.
    const tokens = ideaTokens(candidate.title, candidate.problem);
    // Two bars on purpose: repeating an earlier round is cheap to reject, but
    // two distinct directions inside one round routinely share vocabulary, and
    // the cross-round threshold there dropped half the answer.
    if (
      isRepeatedIdea(tokens, context.priorTokens) ||
      isRepeatedIdea(tokens, acceptedTokens, IDEA_REPEAT_WITHIN_ROUND)
    ) {
      duplicates += 1;
      continue;
    }

    // Commercial anchoring: at least one cited page must talk about money,
    // hiring or a paid alternative. Without it the idea is a complaint, not a
    // market signal; it is kept aside only as a flagged fallback.
    // When the scan did find community/issue threads, an idea that cites only
    // vendor copy is not demand; drop it rather than ship marketing as a lead.
    if (context.firstHandAvailable && !evidence.some((item) => isFirstHandSource(item.url))) {
      noFirstHand += 1;
      continue;
    }

    // Demand evidence must be the user's own words ("I need", "求推荐", "愿意
    // 付费"), not a vendor page or a third-person summary. Only enforced when
    // the round actually collected such a snippet.
    if (
      context.demandAvailable &&
      !evidence.some((item) => {
        const source = context.allowed.get(item.url);
        return source !== undefined && hasDemandLanguage(sourceText(source));
      })
    ) {
      noDemand += 1;
      continue;
    }

    const anchored = evidence.some((item) => {
      const source = context.allowed.get(item.url);
      return source !== undefined && hasBusinessSignal(`${source.title}\n${source.snippet}`);
    });
    // No "one idea per angle" gate: it silently capped a round at the number
    // of angles it planned, which is why every scan returned about two cards no
    // matter how much evidence qualified. The novelty checks above already stop
    // the same lead appearing twice; a direction rich enough to hold three
    // products is allowed to show three.
    acceptedTokens.push(tokens);
    acceptedFingerprints.push(opportunityFingerprint(candidate.title, candidate.problem).toString());

    if (!anchored) {
      unanchored += 1;
      unanchoredItems.push({ ...candidate, angle, evidence });
      continue;
    }

    opportunities.push({ ...candidate, angle, evidence });
  }

  return {
    opportunities,
    unanchoredItems,
    duplicates,
    offAngle,
    ungrounded,
    unanchored,
    noFirstHand,
    noDemand,
    placeholder,
  };
}
