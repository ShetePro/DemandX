import { convertToModelMessages, streamText } from 'ai';
import { z } from 'zod';

import { toRequestMessages } from '@/lib/chat/history';
import { nextStepOverride, shouldStop } from '@/lib/chat/turn-steps';
import { getChatModel } from '@/lib/chat/model';
import { CHAT_SYSTEM_PROMPT } from '@/lib/chat/system-prompt';
import { createChatTools } from '@/lib/chat/tools';
import type { ChatMessage } from '@/lib/chat/types';
import { getLatestRunForThread } from '@/lib/runs/repository';
import { recordLlmUsage } from '@/lib/llm/usage-recorder';
import { searchThreadEvidence } from '@/lib/runs/evidence-repository';

/**
 * A route budget above the stream's own abort: the model call may run up to
 * `CHAT_ABORT_MS`, and continuing a truncated answer adds a second call. 60s
 * used to be the ceiling and cut long answers on the host.
 */
export const maxDuration = 300;


export const dynamic = 'force-dynamic';

/**
 * A deliberately loose subset of `UIMessage`: `parts` stay opaque objects and
 * are type-checked by the SDK's converter, so a new part type shipped by
 * `useChat` does not lock the request out.
 */
const chatRequestSchema = z.object({
  threadId: z.number().int().positive().optional(),
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(['system', 'user', 'assistant']),
      parts: z.array(z.object({ type: z.string() }).loose()),
    }),
  ),
});

/**
 * Tells the model whether this conversation already owns a run. Without it,
 * the auto-answer for a freshly created thread asks "要我开始吗?" while the run
 * is already queued — the user has started it by asking.
 */
/** The run this conversation belongs to, for usage attribution. `null` when
 * the thread has none yet — chat messages before the first run still happen. */
async function describeThreadRun(threadId: number | undefined): Promise<string> {
  if (threadId === undefined) return '';

  const latest = await getLatestRunForThread(threadId);
  if (!latest.ok || latest.value === null) return '';

  const run = latest.value;
  return `\n\n该会话已创建研究任务（run #${run.id}，状态 ${run.status}，阶段 ${run.stage ?? '未知'}）。不要再次询问是否开始研究，直接说明你准备如何检索证据；需要证据时调用 query_evidence 并基于返回结果回答。`;
}

/**
 * The conversation's accepted evidence, injected before the model answers.
 * Relying on the model to call `query_evidence` first made weak models claim
 * "没有找到足够证据" while six rows existed, so the rows are always in context.
 */
async function describeThreadEvidence(threadId: number | undefined): Promise<string> {
  if (threadId === undefined) return '';

  const rows = await searchThreadEvidence(threadId, {}, 8);
  if (!rows.ok || rows.value.length === 0) {
    return '\n\n本会话暂无已入库证据；可以说明“尚未找到证据”，并基于明确标注的推断继续分析。';
  }

  const lines = rows.value.map(
    (row) => `- [e${row.id}] ${row.signal} · ${row.platform}：${row.quote.slice(0, 180)}${row.url ? `（${row.url}）` : ''}`,
  );
  return `\n\n本会话已采集的证据（直接引用为 [e<id>]，无需再调用 query_evidence）：\n${lines.join('\n')}`;
}

export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'VALIDATION_FAILED' }, { status: 400 });
  }

  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'VALIDATION_FAILED' }, { status: 400 });

  const model = await getChatModel();
  if (!model.ok) return Response.json({ error: model.code }, { status: 500 });
  const used = model.value.used;

  const tools = createChatTools({ threadId: parsed.data.threadId });
  const messages = toRequestMessages(parsed.data.messages as ChatMessage[]);
  const [runContext, evidenceContext, threadRun] = await Promise.all([
    describeThreadRun(parsed.data.threadId),
    describeThreadEvidence(parsed.data.threadId),
    parsed.data.threadId === undefined
      ? Promise.resolve(null)
      : getLatestRunForThread(parsed.data.threadId).then((latest) =>
          latest.ok ? (latest.value?.id ?? null) : null,
        ),
  ]);
  const threadRunId = threadRun;


  try {
    const result = streamText({
      model: model.value.model,
      system: `${CHAT_SYSTEM_PROMPT}${runContext}${evidenceContext}`,
      messages: await convertToModelMessages(messages),
      tools,
      /**
       * Tool steps, then answer steps, capped separately.
       *
       * A tool step costs a round trip; an answer step costs tokens. The old
       * single cap of 5 both allowed too few tool calls and stopped a long
       * answer mid-sentence, because a step that hits `length` still counts as
       * a step. Counting them apart is what lets 「写一份完整开发规格书」 finish:
       * one tool round (2 steps) leaves `MAX_ANSWER_STEPS` answer steps.
       */
      stopWhen: (options: { steps: Array<{ toolCalls: unknown[]; finishReason: string }> }) =>
        // Only the answer ends the turn: a tool budget that stopped the run was
        // exactly how a reply once finished with cards and no conclusion.
        shouldStop(options.steps),
      /**
       * Continue instead of stopping when the model runs out of room.
       *
       * A 6000-token answer is plenty for an analysis and nowhere near enough
       * for the document the operator asked for: measured, a full development
       * spec reached line 387 of ~400 and was cut mid-list, and the page could
       * only offer 「重新生成」 — which hits the same cap. Here the next step is
       * seeded with an explicit continuation instruction, so the visible text
       * simply keeps going.
       */
      prepareStep: ({ steps }) =>
        nextStepOverride(
          steps.map((step) => ({
            toolCalls: step.toolCalls,
            finishReason: step.finishReason,
            responseMessages: step.response.messages as unknown as Array<Record<string, unknown>>,
          })),
        ) as never,
      // Reasoning tokens come out of the same budget, and a thinking model can
      // spend thousands of characters before the answer starts: measured 8514 字
      // of reasoning on one reply, whose answer was then cut mid-sentence at
      // 3000. 8k leaves room for the scratchpad plus a long, structured answer;
      // anything past it is continued by `prepareStep` rather than lost.
      maxOutputTokens: 8000,
      // A stuck provider must surface as an error instead of an endless spinner.
      // 60s cut real turns: one retrieval round (up to two evidence queries at
      // ~40s each) left no room for the answer, and the page settled with only
      // tool cards. Measured after the fix: a five-part answer took 170s, so
      // 180s was one slow hop away from cutting a good reply.
      abortSignal: AbortSignal.timeout(240_000),
      // Chat bypasses LlmPort, so it records its own tokens; without this the
      // settings panel only counted pipeline calls.
      onFinish: ({ usage }) => {
        void recordLlmUsage({
          providerId: used.providerId,
          model: used.modelId,
          kind: used.kind,
          promptTokens: usage.inputTokens ?? 0,
          completionTokens: usage.outputTokens ?? 0,
          // The thread's newest run is what the operator sees next to this
          // answer; attributing chat spend to it keeps the ledger readable.
          runId: threadRunId,
        });
      },
    });

    return result.toUIMessageStreamResponse();
  } catch {
    // The provider was unreachable before the stream opened. Nothing has been
    // sent yet, so a plain JSON error is still a valid response.
    return Response.json({ error: 'CHAT_STREAM_FAILED' }, { status: 500 });
  }
}
