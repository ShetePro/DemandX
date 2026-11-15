/**
 * Token budget for one extraction prompt. A page is read for the sentences a
 * user wrote about their own problem, not for its navigation, cookie banner and
 * related-post list: sending the whole document costs input tokens and buries
 * the evidence in boilerplate.
 *
 * Measured on the stored corpus (309 snapshots, 137 accepted quote offsets):
 * selecting signal-bearing blocks instead of taking the first 12k characters
 * cuts prompt characters by 28% and keeps 137/137 accepted quotes inside the
 * excerpt. Pages at or under the budget are sent unchanged (239/309).
 */
export const EXCERPT_BUDGET = 8_000;

/** The document opening, which carries the title and the author's framing. */
const EXCERPT_HEAD = 1_000;

/** Fill this much of the budget with signal blocks before padding with prose. */
const EXCERPT_FILL_RATIO = 0.8;

/** Below this fill, the excerpt carries too little to describe the page. */
const EXCERPT_MIN_FILL_RATIO = 0.3;



/**
 * Lexical cues for "this sentence is about someone's own problem, purchase or
 * switch". Chinese and English both: the collector stores snippets from Reddit,
 * HN and GitHub as well as from 小红书/知乎.
 *
 * Deliberately lexical, not semantic: this runs per page with no model call, so
 * a miss costs one block of context, never a run. Anything matching here is
 * kept even if it is boilerplate, because dropping a real complaint costs more
 * than the tokens it saves.
 */
const SIGNAL_CUES: readonly string[] = [
  // problem / pain
  '太麻烦',
  '麻烦',
  '费时',
  '手动',
  '重复',
  '低效',
  '头疼',
  '痛点',
  '崩溃',
  '难用',
  '不支持',
  '缺少',
  '没办法',
  '只能',
  'bug',
  // seeking
  '推荐',
  '求推荐',
  '有没有',
  '怎么解决',
  '想找',
  '寻找',
  '需要一个',
  '哪款',
  // paying
  '付费',
  '价格',
  '多少钱',
  '订阅',
  '月费',
  '年费',
  '报价',
  '贵',
  '便宜',
  '免费版',
  // switching
  '替代',
  '换掉',
  '迁移',
  '切换',
  '用腻',
  '不如',
  // frequency
  '每天',
  '每周',
  '一周',
  '每月',
  '经常',
  '频繁',
  '一直',
  '总是',
  // competitor / pricing
  '竞品',
  '对比',
  '定价',
  '方案',
  // prices and currency marks
  '¥',
  '$',
  '元/月',
  '美元',
  '€',
  // English cues
  'hate',
  'annoying',
  'frustrat',
  'waste',
  'manual',
  'every day',
  'daily',
  'hours',
  'recommend',
  'looking for',
  'need a tool',
  'alternative',
  'switch',
  'pay',
  'price',
  'subscription',
  'pricing',
];

interface Block {
  /** Start offset in the source text; used to keep the original order. */
  index: number;
  text: string;
}

/** Non-empty lines, with their offsets, so the join can preserve page order. */
function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  for (const match of text.matchAll(/[^\n]+/g)) {
    const line = match[0].trim();
    if (line === '') continue;
    blocks.push({ index: match.index ?? 0, text: line });
  }
  return blocks;
}

/**
 * Cut a page down to the blocks that can carry evidence, within one token
 * budget. Pure and deterministic: the same page always yields the same excerpt,
 * so a rerun sends the same prompt the first run did.
 *
 * The quote gate still validates every quote against the *full* snapshot, so an
 * excerpt can only hide a sentence — it can never invent one.
 */
export function selectExcerpt(text: string): string {
  if (text.length <= EXCERPT_BUDGET) return text;

  const blocks = blocksOf(text);
  const head = text.slice(0, EXCERPT_HEAD);
  const seen = new Set<string>();
  const picked: Block[] = [];
  let used = head.length;

  function push(block: Block): void {
    // A block inside the head is already in the prompt; repeating it would pay
    // for the same sentence twice.
    if (block.index < EXCERPT_HEAD) return;
    if (seen.has(block.text)) return;
    if (used + block.text.length + 2 > EXCERPT_BUDGET) return;
    seen.add(block.text);
    picked.push(block);
    used += block.text.length + 2;
  }

  const signalBlocks = blocks.filter((block) =>
    SIGNAL_CUES.some((cue) => block.text.includes(cue)),
  );
  for (const block of signalBlocks) push(block);

  // Thin signal: pad with the surrounding prose so the model still sees how the
  // page talks, instead of a handful of out-of-context sentences. Blocks already
  // taken above are skipped by `push`, so this never duplicates one.
  if (used < EXCERPT_BUDGET * EXCERPT_FILL_RATIO) {
    for (const block of blocks) {
      if (used >= EXCERPT_BUDGET * EXCERPT_FILL_RATIO) break;
      push(block);
    }
  }

  // A page that deduped down to almost nothing (one line repeated, no cue) is
  // boilerplate from end to end; its opening is still the most informative slice
  // available, and the quote gate still checks against the full snapshot.
  if (used < EXCERPT_BUDGET * EXCERPT_MIN_FILL_RATIO) return text.slice(0, EXCERPT_BUDGET);

  picked.sort((a, b) => a.index - b.index);
  return [head, ...picked.map((block) => block.text)].join('\n\n');
}
