/**
 * The chat turn's step policy.
 *
 * Split out of the route so the two rules that actually fix truncated answers
 * can be tested without a provider: an answer ends the turn, and a step that
 * ran out of room is continued rather than dropped.
 */

/** Tool round trips one turn may take (`query_evidence`, `present_options`, …). */
export const MAX_TOOL_STEPS = 3;

/**
 * Answer steps: the first plus up to four continuations.
 *
 * Measured with a full development spec: two continuations still ended mid-list
 * (16,468 字 stored, the tail cut). A `length` step produces ~6k tokens of text
 * after the reasoning, so five steps cover ~25k tokens — enough for a real
 * document, and the shared abort still bounds the wall clock.
 */
export const MAX_ANSWER_STEPS = 5;

/** The continuation instruction; it must not invite a fresh preamble. */
export const CONTINUE_PROMPT =
  '上一条回答在输出上限处被截断了，请从截断处继续写，不要重复已经输出的内容，也不要重新开头或加前言。';

export interface StepLike {
  toolCalls: readonly unknown[];
  finishReason: string;
}

/**
 * Only a **prose** step counts toward the limit.
 *
 * The previous fixed cap of 5 treated a tool call and an answer as the same
 * thing, so a turn that made two evidence queries had three steps left for the
 * answer — and a long document that hit `length` spent one of them without
 * finishing.
 */
export function shouldStop(steps: readonly StepLike[]): boolean {
  let answerSteps = 0;
  for (const step of steps) if (step.toolCalls.length === 0) answerSteps += 1;
  return answerSteps >= MAX_ANSWER_STEPS;
}

export interface StepOverride {
  /** Set to close the tool set for this step and force prose. */
  activeTools?: [];
  toolChoice?: 'none';
  /** Replacement message list, carrying earlier steps forward. */
  messages?: Array<Record<string, unknown>>;
}

/**
 * What the next step needs, given the steps already taken: close the tools when
 * the tool budget is spent, otherwise continue a truncated answer instead of
 * letting the run end mid-sentence.
 */
export function nextStepOverride(
  steps: readonly (StepLike & { responseMessages?: readonly Record<string, unknown>[] })[],
): StepOverride {
  const last = steps.at(-1);
  if (last === undefined) return {};

  const toolSteps = steps.filter((step) => step.toolCalls.length > 0).length;
  if (toolSteps >= MAX_TOOL_STEPS && last.toolCalls.length > 0) {
    return { activeTools: [], toolChoice: 'none' };
  }

  if (last.finishReason !== 'length') return {};
  return {
    messages: [
      ...steps.flatMap((step) => step.responseMessages ?? []),
      { role: 'user', content: CONTINUE_PROMPT },
    ],
  };
}
