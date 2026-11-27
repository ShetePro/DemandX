import type { LlmPort } from '@/lib/llm/port';

import { resolvePlannedAngle } from './angles';
import { coveredDomains, domainOf, domainLabel, isThemeDomain } from './domains';
import { parseJsonObject } from './json';
import { scanLog } from './log';
import { DISCOVERY_QUERIES_PER_SCAN, pickDiscoveryQueries } from './queries';
import {
  discoveryPlanSchema,
  type DiscoveryPlan,
  type ScanMemory,
  type TrendItem,
} from './types';

/** Angle used when the model cannot plan; keeps every result angle-tagged. */
export const FALLBACK_ANGLE = '软件开发机会';

/**
 * A fallback round still needs several angles: the prompt allows one idea per
 * angle, so a single-angle plan could only ever produce one card. They are broad
 * software themes, mirroring the query pool — a fallback round must look like a
 * normal round, not a hidden finance-only round.
 */
export const FALLBACK_ANGLES = [
  '开发与接单',
  '独立产品',
  '出海与本地化',
  '效率工具',
] as const;

/** Best-effort theme for a query when no model plan exists. */
export function fallbackAngleFor(query: string): string {
  if (/出海|海外|本地化|locali[sz]|global|翻译|多语言/i.test(query)) return '出海与本地化';
  if (/独立开发|独立产品|side project|indie|micro saas|solo|build in public/i.test(query)) {
    return '独立产品';
  }
  if (/外包|接单|freelance|contract|client work|agency/i.test(query)) return '开发与接单';
  if (/效率|工具|workflow|tool|automat|no-code|nocode/i.test(query)) return '效率工具';
  return FALLBACK_ANGLE;
}

/**
 * Ceiling for one planning attempt, measured rather than guessed.
 *
 * On this machine the plan prompt (5k characters) took 36–71s across five runs,
 * and a 429-character prompt still took 27–40s: the cost is the 1.7k–3.4k
 * output tokens a reasoning model writes, not the input. A 45s ceiling therefore
 * aborted roughly half of the real answers, which then looked like "the model
 * is broken" even though 测试连接 (one sentence, 15s) passed.
 *
 * 110s covers the slowest observed answer with margin. The scan budget still
 * caps this — see `PLAN_SHARE` in the route.
 */
export const PLAN_TIMEOUT_MS = 110_000;


/**
 * Forced exploration seeds. The planner is told to look through two random
 * industries it has not covered, which is what breaks the "same six SaaS
 * themes" attractor a pure trend prompt falls into.
 */
export const EXPLORATION_SEEDS: readonly string[] = [
  '独立开发与出海',
  '开发者工具',
  '小微企业 SaaS',
  'AI 应用',
  '内容创作者工具',
  '电商与履约工具',
  '效率与自动化',
  '开源商业化',
  '设计与创意工具',
  '团队协作与招聘',
  '数据分析与报表',
  '无代码与低代码',
];

export interface PlanPorts {
  llm: Pick<LlmPort, 'text'>;
  memory: ScanMemory;
  trends: readonly TrendItem[];
  /** False when the trend request failed, so the prompt says so instead of lying. */
  trendsAvailable: boolean;
  random?: () => number;
  now?: () => Date;
  /** Operator-chosen angles; when present the planner may not invent others. */
  directions?: readonly string[];
  /**
   * Remaining allowance for this attempt, from the scan's shared deadline.
   * Absent means "no shared budget": the planner falls back to its own ceiling.
   */
  budgetMs?: number;
  /**
   * Called when the model did not answer (timeout, or every chain item failed).
   *
   * Falling back to the template plan here would be a silent downgrade: the
   * operator sees a normal scan, gets template-shaped ideas, and never learns
   * the model is unreachable. The caller uses this to stop the round and say
   * which provider to switch away from.
   */
  onModelFailure?: (failure: PlanModelFailure) => void;
}

/** Why the model could not plan; the caller decides whether to abort. */
export interface PlanModelFailure {
  code: 'LLM_TIMEOUT' | 'LLM_UNAVAILABLE';
  message: string;
}

/** The chain reports a per-item timeout inside its summary message. */
const TIMEOUT_HINT = /timeout|超时|timed out/i;

/**
 * Extra wait for the chain's own failure summary after the abort fires. The
 * adapters reject within milliseconds of the abort, so this only covers the
 * "provider never settles at all" case that the race exists for.
 */
const STUCK_GRACE_MS = 2_000;

export interface PlanPrompt {
  system: string;
  user: string;
  seeds: string[];
}

/** Trim, dedupe and cap what the operator typed; the UI enforces the same. */
export function cleanDirections(directions: readonly string[] = []): string[] {
  const clean: string[] = [];
  for (const direction of directions) {
    const value = direction.trim().replace(/\s+/g, ' ');
    if (value === '' || value.length > 40 || clean.includes(value)) continue;
    clean.push(value);
    if (clean.length === 5) break;
  }
  return clean;
}

/** Distinctness key: buyer domains group, but software themes stay separate. */
function seedKey(seed: string): string {
  const domain = domainOf(seed);
  return domain === null || isThemeDomain(domain) ? seed : domain;
}

function pickSeeds(random: () => number): string[] {
  const pool = [...EXPLORATION_SEEDS];
  const seeds: string[] = [];
  while (seeds.length < 2 && pool.length > 0) {
    const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
    const seed = pool.splice(index, 1)[0] ?? '';
    if (seed === '') continue;
    // Two seeds in the same buyer domain produce variations of one angle;
    // require the second seed to open a different market. Software themes are
    // directions of their own, so they are compared by label.
    if (seeds.some((chosen) => seedKey(chosen) === seedKey(seed))) continue;
    seeds.push(seed);
  }
  return seeds;
}

function trendBlock(trends: readonly TrendItem[], available: boolean): string {
  if (!available) return '热点源本轮不可达；只依据历史与探索种子规划。';
  if (trends.length === 0) return '近 14 天没有达到热度阈值的故事；靠历史与探索种子规划。';

  return trends
    .slice(0, 14)
    .map((trend) => {
      const points = trend.points === null ? '' : `（${trend.points} 分）`;
      const snippet = trend.snippet === '' ? '' : `｜${trend.snippet.slice(0, 120)}`;
      return `- ${trend.title}${points}${snippet}`;
    })
    .join('\n');
}

function historyBlock(memory: ScanMemory): string {
  if (memory.scans.length === 0) return '（没有历史扫描）';

  return memory.scans
    .slice(0, 10)
    .map((scan, index) => {
      const angles = scan.angles.join(' / ') || '（无角度记录）';
      const titles = scan.opportunities
        .slice(0, 4)
        .map((item) => item.title)
        .join('；');
      const queries = scan.queries.slice(0, 6).join('；');
      return `${index + 1}. 角度：${angles}\n   已产出：${titles || '—'}\n   查询：${queries || '—'}`;
    })
    .join('\n');
}

export function buildPlanPrompt(
  memory: ScanMemory,
  trends: readonly TrendItem[],
  trendsAvailable: boolean,
  seeds: readonly string[],
  directions: readonly string[] = [],
  avoidDomains: readonly string[] = [],
  hint?: string,
): PlanPrompt {
  const directed = directions.length > 0;
  const avoid = avoidDomains.map(domainLabel).join('、');
  const adopted =
    memory.adopted.length === 0
      ? '（还没有被采用的灵感）'
      : memory.adopted
          .slice(0, 8)
          .map((item) => `- ${item.title}${item.angle === null ? '' : `（${item.angle}）`}`)
          .join('\n');

  const fixedRule = directed
    ? `- 本轮用户指定了方向：${directions.join('、')}。angles 必须逐字等于这个列表，不得增删或改名。
- 每个指定方向输出 1–2 条查询；中英文都要有；每条查询只放一个宽泛关键词，不要拼接多个。
- 不要引入列表之外的角度；历史扫描里的角度只用于避免重复写法。`
    : `- 输出 3–5 个互不重叠的角度，主题限定在软件/产品/独立开发生态（如「独立开发」「出海与本地化」「开发与接单」「SaaS 工单」「开发者工具」），不要只盯财务或发票这类单一业务环节。
- 每个角度写清"谁"（开发者、小团队、独立创业者…）与"哪类软件工作流"，不要写"AI 工具""效率提升"这类空泛主题。
- 查询必须是**宽泛关键词**：像真实用户在搜索框里打的「软件开发」「独立开发」「产品经理」「出海」「side project」「micro saas」这样，一到两个词即可；不要写行业痛点长句，不要把多个关键词用空格拼成一句话。${avoid === '' ? '' : `\n- 最近扫描已覆盖这些领域，本轮不要再选：${avoid}。`}`;

  return {
    system: `你是产品机会雷达的侦察规划员。任务不是复述热点，而是为一个独立开发者规划本轮要验证的角度和搜索查询。
规则：
${fixedRule}
- 角度名必须是 2–10 个字的短标签（如「独立开发」「出海工具」），不要写成解释句、不要带冒号。
- 历史扫描出现过的角度不要重复；如果某个角度已被采用（用户真的开始研究），可以换一个更窄的子方向继续深挖，但要在角度名里体现差异。
- 每条查询是一个宽泛的软件/产品关键词（1–2 个词），不要拼接多个词，不要站点限定符，不要同义词堆砌；扫描会一条一条地搜索。
- 自动规划时输出 4–6 条查询，每个角度至少 1 条；中英文都要有。
- 查询要覆盖"软件产品/独立开发/出海/工具"这类广谱主题，而不是某个垂直行业的报销流程；具体值得做的方向交给分析模型从片段里判断。
- 可以借用本轮热点判断现在哪些软件方向在升温，但不要原样抄标题，也不要把热点标题写成查询。
${directed ? '- 探索种子本轮不适用，方向已由用户指定。' : '- 把探索种子当作本轮必须认真看的方向，可以产出 1–2 个与种子相关的角度。'}
- rationale 用一句中文说明本轮为什么选这些角度（≤60 字）。${hint === undefined ? '' : `\n\n上一轮的问题：${hint}`}`,
    user: `最近热点（Hacker News，近 14 天，按热度）：
${trendBlock(trends, trendsAvailable)}

历史扫描（新→旧）：
${historyBlock(memory)}

已被采用的方向：
${adopted}

本轮探索种子：${directed ? '（用户已指定方向，忽略种子）' : seeds.join('、')}

请输出 JSON：{ angles: string[], queries: [{ query, angle, language }], rationale }`,
    seeds: [...seeds],
  };
}

/**
 * Asks the model for this round's angles and queries, then validates its
 * answer. Anything the scan cannot trust — an unplanned angle, duplicated
 * queries, too few new angles — falls back to the static pool instead of
 * shipping a half-planned round.
 */
export async function planScan(ports: PlanPorts): Promise<DiscoveryPlan> {
  const random = ports.random ?? Math.random;
  const directions = cleanDirections(ports.directions);
  const seeds = directions.length > 0 ? [] : pickSeeds(random);
  // Only the last three scans hard-exclude a domain: the whole 12-scan memory
  // would eventually cover the taxonomy and force a generic fallback.
  const avoidDomains =
    directions.length === 0
      ? coveredDomains(ports.memory.scans.slice(0, 3).flatMap((scan) => scan.angles))
      : [];
  let hint: string | undefined;

  // One wall-clock budget for the whole plan: a chain of four 30s timeouts
  // otherwise spends two minutes before the templates even start. When the scan
  // passed its own remaining allowance, that is the smaller of the two.
  const attemptMs = Math.min(PLAN_TIMEOUT_MS, ports.budgetMs ?? PLAN_TIMEOUT_MS);
  if (attemptMs <= 0) {
    scanLog('plan fallback: no time left in the scan budget');
    return fallbackPlan(random, directions);
  }
  // A deadline, not an abort signal: `signal` cancels the entire chain, so one
  // slow model would stop the search before any fallback was tried and the
  // error would name a single provider even though four were configured. The
  // chain divides what is left across the items it has not tried yet.
  const deadlineAt = Date.now() + attemptMs;
  // Two attempts: a small model often puts six angles in one domain on the
  // first try; the corrective prompt names the problem instead of falling
  // straight back to the generic pool.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (Date.now() >= deadlineAt) break;
    const prompt = buildPlanPrompt(
      ports.memory,
      ports.trends,
      ports.trendsAvailable,
      seeds,
      directions,
      avoidDomains,
      hint,
    );

    // Text + local validation: some providers hang on `response_format` and
    // the plan prompt already spells out the JSON shape.
    //
    // The race is a safety net for a provider — or an adapter bug — that never
    // settles even after its own timeout, so the phase always returns. It fires
    // past the deadline, so a real failure summary wins whenever there is one.
    const asked = await Promise.race([
      ports.llm
        .text({ system: prompt.system, user: prompt.user }, {
          profile: 'bulk',
          timeoutMs: attemptMs,
          deadlineAt,
          // Planning is interactive and latency-bound, and on this machine the
          // primary model intermittently needs >100s for it while a fallback
          // answers in ~10s. Walking the chain made the operator wait for the
          // slow one; racing returns the first real answer.
          race: true,
        })
        .catch(() => null),
      new Promise<null>((resolve) => {
        const waitMs = Math.max(0, deadlineAt - Date.now()) + STUCK_GRACE_MS;
        setTimeout(() => resolve(null), waitMs).unref?.();
      }),
    ]);

    if (asked !== null && asked.ok) {
      const parsed = parseJsonObject(asked.value.text);
      const decoded = parsed === null ? null : discoveryPlanSchema.safeParse(parsed);
      if (decoded === null) {
        hint = '输出不是合法 JSON。请只输出那个 JSON 对象。';
      } else if (!decoded.success) {
        hint = `JSON 结构不对：${decoded.error.issues
          .slice(0, 2)
          .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
          .join('；')}`;
      } else {
        const inspected = inspectPlan(
          decoded.data,
          asked.value.used.modelId,
          directions,
          avoidDomains,
        );
        if (inspected.plan !== null) return inspected.plan;
        hint = REJECTION_HINT[inspected.rejection ?? 'too-few-queries'];
      }
      // The model answered but its plan was unusable: a second attempt with a
      // corrective hint is cheap and often fixes it. Not a provider failure.
      scanLog(`plan attempt ${attempt + 1} rejected: ${hint}`);
      continue;
    }

    // No answer at all: the provider is unreachable or too slow. Report it and
    // stop — retrying the same chain only spends the scan's remaining budget.
    if (asked === null) {
      const seconds = Math.max(1, Math.round(attemptMs / 1000));
      ports.onModelFailure?.({
        code: 'LLM_TIMEOUT',
        message: `规划请求在 ${seconds} 秒内没有返回（超时或被中断）`,
      });
      break;
    }
    ports.onModelFailure?.({
      code: TIMEOUT_HINT.test(asked.message) ? 'LLM_TIMEOUT' : 'LLM_UNAVAILABLE',
      message: asked.message,
    });
    break;
  }

  scanLog(`plan fallback: model plan unavailable (timeout or invalid output)`);
  return fallbackPlan(random, directions);
}

/** Dedupe + angle validation; `null` means "not usable, fall back". */
/** Why a plan was refused; the caller turns it into a corrective prompt. */
export type PlanRejection =
  | 'too-few-angles'
  | 'one-buyer-domain'
  | 'angle-without-query'
  | 'too-few-queries';

export interface NormalizedPlan {
  plan: DiscoveryPlan | null;
  rejection: PlanRejection | null;
}

export function normalizePlan(
  raw: { angles: string[]; queries: { query: string; angle: string; language: 'zh' | 'en' }[]; rationale: string },
  model?: string,
  directions: readonly string[] = [],
  avoidDomains: readonly string[] = [],
): DiscoveryPlan | null {
  return inspectPlan(raw, model, directions, avoidDomains).plan;
}

/**
 * Same decision as `normalizePlan`, plus the reason. "Output invalid" alone is
 * what made this look like a broken model for several rounds: the answer was
 * fine, one rule rejected it, and neither the UI nor the retry hint said which.
 */
export function inspectPlan(
  raw: { angles: string[]; queries: { query: string; angle: string; language: 'zh' | 'en' }[]; rationale: string },
  model?: string,
  directions: readonly string[] = [],
  avoidDomains: readonly string[] = [],
): NormalizedPlan {
  const directed = directions.length > 0;
  const angles = directed ? [...directions] : [];
  if (!directed) {
    const declared: string[] = [];
    for (const angle of raw.angles) {
      const clean = angle.trim();
      if (clean === '' || declared.includes(clean)) continue;
      declared.push(clean);
    }
    // Keep the model's plan but trim it to distinct markets: at most two
    // sub-angles per buyer domain, none from a recently covered domain. This
    // is how six construction variants become a spread-out plan instead of an
    // all-or-nothing rejection.
    for (const angle of declared) {
      const buyerDomain = domainOf(angle);
      if (avoidDomains.includes(buyerDomain ?? `angle:${angle}`)) continue;
      // Software themes are several valid directions at once (独立开发 / 出海 /
      // 开发者工具), so only buyer-vertical angles are capped at two per round.
      if (!isThemeDomain(buyerDomain)) {
        const domain = buyerDomain ?? `angle:${angle}`;
        const used = angles.filter((kept) => (domainOf(kept) ?? `angle:${kept}`) === domain).length;
        if (used >= 2) continue;
      }
      angles.push(angle);
    }
    if (angles.length < 3) return { plan: null, rejection: 'too-few-angles' };
    // "At least two distinct buyer markets" only applies to a round that is
    // *about* buyer verticals. A round of software themes is several valid
    // directions on its own, and an angle the taxonomy does not know
    // (浏览器扩展) must not turn that into a rejection: measured, exactly that
    // discarded a correct five-angle plan and fell back to the static pool.
    const buyerDomains = new Set(
      angles
        .map((angle) => domainOf(angle))
        .filter((domain): domain is string => domain !== null && !isThemeDomain(domain)),
    );
    const buyerAngles = angles.filter((angle) => {
      const domain = domainOf(angle);
      return domain !== null && !isThemeDomain(domain);
    });
    if (buyerAngles.length > 0 && buyerDomains.size < 2) {
      return { plan: null, rejection: 'one-buyer-domain' };
    }
  }

  const seen = new Set<string>();
  const queries = raw.queries.flatMap((item) => {
    const query = item.query.trim().replace(/\s+/g, ' ');
    // Directed scans still let the model paraphrase the angle; bind it back to
    // the operator's exact label so the deck and memory stay consistent.
    const angle = directed
      ? resolvePlannedAngle(item.angle, angles)
      : angles.includes(item.angle.trim())
        ? item.angle.trim()
        : null;
    if (query === '' || angle === null) return [];
    const key = query.toLowerCase();
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ query, angle, language: item.language }];
  });

  // One broad query per angle is enough now: a scan searches them one by one,
  // so extra phrases per round would spend the whole deadline in the search
  // phase instead of reaching the model. Keep the first `QUERIES_PER_ROUND` of
  // the model's list, preserving its order (it puts the most specific first),
  // and never drop an angle that has no other query left.
  const covered = new Set(queries.map((item) => item.angle));
  if (!angles.every((angle) => covered.has(angle))) {
    return { plan: null, rejection: 'angle-without-query' };
  }
  if (queries.length < Math.max(4, Math.min(angles.length, 6))) {
    return { plan: null, rejection: 'too-few-queries' };
  }
  const kept = trimQueries(queries, angles.length);

  return {
    plan: {
      angles,
      queries: kept,
      strategy: directed ? 'directed' : 'planned',
      rationale:
        raw.rationale.trim() ||
        (directed ? '按你指定方向生成查询。' : '按最近热点与历史扫描重新规划了角度。'),
      ...(model === undefined ? {} : { model }),
    },
    rejection: null,
  };
}

/** The corrective hint for a retry: name the rule that failed, not a guess. */
const REJECTION_HINT: Readonly<Record<PlanRejection, string>> = {
  'too-few-angles': '角度少于 3 个。请输出 3–5 个不同的角度。',
  'one-buyer-domain': '角度都落在同一个买家领域。请让角度来自不同领域。',
  'angle-without-query': '有角度没有对应的查询。每个角度至少给 1 条查询。',
  'too-few-queries': '查询少于 4 条。请给 4–6 条宽泛关键词查询。',
};

/**
 * Cap a plan at what one round can actually search.
 *
 * A scan searches keywords one at a time inside a shared deadline, so extra
 * queries cost the model phase its time rather than adding coverage. This trims
 * instead of rejecting: measured, the model produced a perfectly good 7-query
 * plan and the round fell back to the static pool only because of the cap.
 */
export const QUERIES_PER_ROUND = 6;

export function trimQueries<T extends { angle: string }>(
  queries: readonly T[],
  angleCount: number,
): T[] {
  // At least one query per angle, at most a full round. A 3-angle plan may
  // legitimately carry two queries per angle, so the floor is the angle count
  // doubled rather than the angle count.
  const limit = Math.min(QUERIES_PER_ROUND, Math.max(4, angleCount * 2));
  if (queries.length <= limit) return [...queries];

  const kept = queries.slice(0, limit);
  // An angle whose only query fell past the cut would fail the "every angle is
  // represented" rule later; swap that query in for a duplicate angle instead.
  const represented = new Set(kept.map((item) => item.angle));
  for (const missing of new Set(queries.map((item) => item.angle))) {
    if (represented.has(missing)) continue;
    const replacement = queries.find((item) => item.angle === missing);
    if (replacement === undefined) continue;
    const dupIndex = kept.findIndex(
      (item, index) => index > 0 && kept.filter((other) => other.angle === item.angle).length > 1,
    );
    if (dupIndex > 0) kept[dupIndex] = replacement;
    represented.add(missing);
  }
  return kept;
}

/**
 * The static pool, still random per scan. It keeps the radar working when no
 * model is configured, and the UI reports `strategy: fallback` so the operator
 * knows the angles were not model-chosen.
 */
export function fallbackPlan(
  random: () => number = Math.random,
  directions: readonly string[] = [],
): DiscoveryPlan {
  const directed = cleanDirections(directions);

  if (directed.length > 0) {
    // Mechanical but on-topic: a directed scan must never silently fall back
    // to the generic pool, because that would ignore the operator's choice.
    const queries = directed
      .flatMap((angle) => [
        `${angle} 手工 excel 太麻烦 工具`,
        `${angle} 愿意付费 替代方案`,
        `${angle} 外包 报价 招聘`,
      ])
      .slice(0, 12)
      .map((query) => ({
        query,
        angle:
          directed.find((angle) => query.startsWith(angle)) ?? directed[0] ?? FALLBACK_ANGLE,
        language: /[\u4e00-\u9fff]/.test(query) ? ('zh' as const) : ('en' as const),
      }));

    return {
      angles: directed,
      queries,
      strategy: 'directed',
      rationale: '按你指定方向生成模板查询（模型不可用或输出不合规）。',
    };
  }

  const queries = pickDiscoveryQueries(DISCOVERY_QUERIES_PER_SCAN, random);
  const tagged = queries.map((query) => ({ query, angle: fallbackAngleFor(query) }));
  const angles = [...new Set(tagged.map((item) => item.angle))];
  for (const angle of FALLBACK_ANGLES) {
    if (angles.length >= 3) break;
    if (!angles.includes(angle)) angles.push(angle);
  }
  return {
    angles,
    queries: tagged.map((item) => ({
      query: item.query,
      angle: item.angle,
      language: /[\u4e00-\u9fff]/.test(item.query) ? 'zh' : 'en',
    })),
    strategy: 'fallback',
    rationale: '本轮未能生成新角度（模型不可用或输出不合规），回退固定查询池。',
  };
}
