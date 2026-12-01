import { describe, expect, it } from 'vitest';

import {
  CONTINUE_PROMPT,
  MAX_ANSWER_STEPS,
  MAX_TOOL_STEPS,
  nextStepOverride,
  shouldStop,
} from './turn-steps';

function step(finishReason: string, toolCalls: number = 0) {
  return { finishReason, toolCalls: Array.from({ length: toolCalls }, () => ({})) };
}

describe('shouldStop', () => {
  it('does not end the turn on tool calls alone', () => {
    // The old fixed cap of 5 counted tool calls and answers alike, so a turn
    // that made two evidence queries had three steps left — and a long answer
    // that hit `length` spent one without finishing.
    const steps = [step('tool-calls', 1), step('tool-calls', 1), step('tool-calls', 1)];
    expect(shouldStop(steps)).toBe(false);
  });

  it('allows a full document, not just two continuations', () => {
    // Measured: a development spec was still cut after two continuations.
    expect(MAX_ANSWER_STEPS).toBeGreaterThanOrEqual(5);
  });

  it('ends the turn after the answer steps are spent', () => {
    const steps = [step('tool-calls', 1), ...Array.from({ length: MAX_ANSWER_STEPS }, () => step('stop'))];
    expect(shouldStop(steps)).toBe(true);
  });

  it('keeps going while a truncated answer is still being written', () => {
    // `length` is not an ending: the next step continues it.
    expect(shouldStop([step('length')])).toBe(false);
  });
});

describe('nextStepOverride', () => {
  it('continues a truncated answer instead of dropping it', () => {
    // The screenshot case: a development spec cut at line 387 of ~400, where the
    // page could only offer 「重新生成」 — which hits the same cap.
    const override = nextStepOverride([
      { ...step('length'), responseMessages: [{ role: 'assistant', content: 'part one' }] },
    ]);

    expect(override.activeTools).toBeUndefined();
    expect(override.messages).toEqual([
      { role: 'assistant', content: 'part one' },
      { role: 'user', content: CONTINUE_PROMPT },
    ]);
    // The instruction must forbid a restart, or the reader sees the document
    // begin again from the top.
    expect(CONTINUE_PROMPT).toContain('不要重复');
    expect(CONTINUE_PROMPT).toContain('不要重新开头');
  });

  it('closes the tools once the tool budget is spent', () => {
    const steps = Array.from({ length: MAX_TOOL_STEPS }, () => step('tool-calls', 1));
    const override = nextStepOverride(steps);

    expect(override).toEqual({ activeTools: [], toolChoice: 'none' });
    // No continuation message: this step is the answer, not a continuation.
    expect(override.messages).toBeUndefined();
  });

  it('leaves a finished step alone', () => {
    expect(nextStepOverride([step('stop')])).toEqual({});
    expect(nextStepOverride([])).toEqual({});
  });

  it('prefers closing tools over continuing when both apply', () => {
    const steps = [
      ...Array.from({ length: MAX_TOOL_STEPS - 1 }, () => step('tool-calls', 1)),
      step('length', 1),
    ];
    expect(nextStepOverride(steps)).toEqual({ activeTools: [], toolChoice: 'none' });
  });
});
