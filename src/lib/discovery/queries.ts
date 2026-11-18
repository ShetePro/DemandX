/**
 * Broad software-industry keywords, one topic per line.
 *
 * The radar used to sample vertical pain phrases ("发票 报销 手工 excel 小公司 财务"),
 * which narrowed every round to the same finance/ops corners and made the deck a
 * list of bookkeeping tools. The operator now wants the opposite: search the
 * broad software vocabulary — 软件开发、独立开发、产品、出海 — and let the model decide
 * which workflow is worth researching.
 *
 * Each entry is a *single* topic. Queries are searched one at a time, because
 * concatenating several keywords into one string is what turned a broad round
 * into a filtered one: the engines then only return pages that mention all of
 * them, i.e. vendor landing pages.
 */
export const DISCOVERY_QUERY_POOL: readonly string[] = [
  // 中文：开发与产品
  '软件开发',
  '独立开发',
  '独立开发者',
  '个人开发者',
  '软件外包',
  '接单',
  '小程序开发',
  '低代码',
  '开源项目',
  '效率工具',
  // 中文：经营与方向
  '产品经理',
  'SaaS',
  '出海',
  '副业',
  '创业',
  '工具产品',
  // English: the same vocabulary the indie/software communities use
  'indie hacker',
  'indie developer',
  'side project',
  'micro saas',
  'solo founder',
  'build in public',
  'developer tools',
  'no-code',
  'freelance developer',
  'software product',
];

/** Queries per scan; sampled per round so a rescan looks at a different set. */
export const DISCOVERY_QUERIES_PER_SCAN = 6;

/**
 * S1-style cap per query; discovery values breadth over depth. Eight rather
 * than five: the relevance gate now rejects off-topic hits, so each query must
 * bring enough candidates for commercial sources to survive.
 */
export const DISCOVERY_HITS_PER_QUERY = 8;

/**
 * Sample `count` distinct queries. Random by default so a rescan differs; the
 * sampler is injected so tests stay deterministic.
 */
export function pickDiscoveryQueries(
  count = DISCOVERY_QUERIES_PER_SCAN,
  random: () => number = Math.random,
): string[] {
  const pool = [...DISCOVERY_QUERY_POOL];
  const take = Math.min(Math.max(1, count), pool.length);

  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = pool[index];
    const other = pool[swap];
    if (current === undefined || other === undefined) continue;
    pool[index] = other;
    pool[swap] = current;
  }
  return pool.slice(0, take);
}
