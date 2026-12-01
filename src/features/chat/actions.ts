'use server';

import { z } from 'zod';

import {
  appendAssistantMessage,
  appendUserMessage,
  createResearch,
  createRun,
  createRunInputSchema,
  createThread,
  createThreadInputSchema,
  formatIssues,
  getMessages,
  type AppendAssistantMessageResult,
  type AssistantMessagePart,
  type CreateResearchResult,
  type CreateRunResult,
  type CreateThreadResult,
  type Result,
} from '@/lib/runs/repository';
import { toChatMessages } from '@/lib/chat/history';
import { sliceQuoteHighlight } from '@/lib/evidence/highlight';
import { getEvidenceById } from '@/lib/evidence/queries';
import { readSnapshotText, SnapshotError } from '@/lib/evidence/snapshot';
import type { ChatMessage } from '@/lib/chat/types';
import { enqueueS1 } from '@/lib/runs/queue';

/**
 * Actions parse before they execute, and every failure leaves as plain data —
 * a thrown error would surface as an opaque digest on the client.
 */
export async function createThreadAction(raw: unknown): Promise<Result<CreateThreadResult>> {
  const parsed = createThreadInputSchema.safeParse(raw);
  return parsed.success
    ? createThread(parsed.data)
    : { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
}

/**
 * The run row exists before the queue does, so a queue outage must not turn a
 * successful creation into an error the user sees. The failure is logged for
 * the operator; the run stays `queued` and can be re-enqueued.
 */
export async function createRunAction(raw: unknown): Promise<Result<CreateRunResult>> {
  const parsed = createRunInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
  }

  const created = await createRun(parsed.data);
  if (!created.ok) return created;

  const queued = await enqueueS1(created.value.runId);
  if (!queued.ok) {
    console.error(`⚠️ run ${created.value.runId} 入队失败: ${queued.message}`);
  }

  return created;
}

/**
 * The assistant's answer as the client streams it. `useChat` parts carry more
 * than the text (state, ids, provider metadata); only these two fields decide
 * what is saved, so a changed part shape elsewhere cannot break persistence.
 */
const assistantOptionSchema = z.object({
  id: z.string().trim().min(1).max(24),
  label: z.string().trim().min(1).max(30),
  description: z.string().trim().max(120).optional(),
});

const assistantPartSchema = z.union([
  z.object({ type: z.enum(['text', 'reasoning']), text: z.string() }),
  z.object({
    type: z.literal('tool-present_options'),
    options: z.array(assistantOptionSchema).min(2).max(4),
  }),
]);

const appendAssistantMessageInputSchema = z.strictObject({
  threadId: z.number().int('threadId 必须是整数').positive('threadId 必须为正数'),
  parts: z.array(assistantPartSchema).min(1, '回复内容不能为空').max(200, '回复片段最多 200 个'),
});

/**
 * Persist a streamed answer so a refresh keeps it. `parts` arrives from the
 * client and is therefore untrusted: the shape is validated here, and empty
 * fragments are dropped (a turn that only called a tool has nothing to save).
 * The write itself is idempotent, so a retried or duplicated call is harmless.
 */
export async function appendAssistantMessageAction(
  threadId: number,
  parts: unknown,
): Promise<Result<AppendAssistantMessageResult>> {
  const parsed = appendAssistantMessageInputSchema.safeParse({ threadId, parts });
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
  }

  const storable: AssistantMessagePart[] = [];
  for (const part of parsed.data.parts) {
    if (part.type === 'tool-present_options') {
      storable.push({ type: part.type, options: part.options });
      continue;
    }
    if (part.text.trim() === '') continue;
    storable.push({ type: part.type, text: part.text });
  }
  if (storable.length === 0)
    return { ok: false, code: 'VALIDATION_FAILED', message: '回复内容不能为空' };

  return appendAssistantMessage(parsed.data.threadId, storable);
}

const threadIdSchema = z.number().int('threadId 必须是整数').positive('threadId 必须为正数');

const userMessageInputSchema = z.strictObject({
  threadId: threadIdSchema,
  text: z.string().trim().min(1, '消息不能为空').max(4000, '消息最多 4000 个字符'),
});

/**
 * The stored conversation, re-read after a run settles. The worker appends its
 * research digest to the thread; the open tab needs those rows without a full
 * page reload, and `useChat` keeps its own copy of the seeded messages.
 */
export async function loadThreadMessagesAction(
  threadId: number,
): Promise<Result<ChatMessage[]>> {
  const parsed = threadIdSchema.safeParse(threadId);
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
  }

  const messages = await getMessages(parsed.data);
  if (!messages.ok) return messages;
  return { ok: true, value: toChatMessages(messages.value) };
}

/** Stores a manual chat turn; a failed store must not block the reply. */
export async function appendUserMessageAction(
  threadId: number,
  text: unknown,
): Promise<Result<{ id: number }>> {
  const parsed = userMessageInputSchema.safeParse({ threadId, text });
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
  }
  return appendUserMessage(parsed.data.threadId, parsed.data.text);
}

const startResearchInputSchema = z.strictObject({
  idea: z.string().trim().min(8, '想法至少 8 个字符').max(4000, '想法最多 4000 个字符'),
});

export type StartResearchInput = z.input<typeof startResearchInputSchema>;

/**
 * The first screen's only write: create the idea, thread, first message and run
 * together, then enqueue S1. A queue outage is logged but never reported as a
 * failed start — the run already exists and stays `queued` for a retry.
 */
export async function startResearchAction(raw: unknown): Promise<Result<CreateResearchResult>> {
  const parsed = startResearchInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, code: 'VALIDATION_FAILED', message: formatIssues(parsed.error) };
  }

  const created = await createResearch(parsed.data);
  if (!created.ok) return created;

  const queued = await enqueueS1(created.value.runId);
  if (!queued.ok) {
    console.error(`⚠️ run ${created.value.runId} 入队失败: ${queued.message}`);
  }

  return created;
}


/** One evidence row as the citation drawer renders it; `null` when it is gone. */
export interface CitationDetail {
  id: number;
  runId: number;
  platform: string;
  signal: string;
  firstHand: boolean;
  publishedAt: string | null;
  createdAt: string;
  quote: string;
  /** Server-cut fragments around the quote; `null` when the snapshot is gone. */
  highlight: { before: string; quote: string; after: string } | null;
  supports: string | null;
  doesNotProve: string | null;
  rejectedReason: string | null;
  priceMentioned: { amount: number; currency: string } | null;
  contentHash: string;
  sourceUrl: string;
}

const citationIdSchema = z.number().int().positive();

/**
 * What the conversation's citation drawer shows.
 *
 * Without this the drawer could only say 「在证据库中查看」 and send the reader to
 * another page — the quote, its snapshot context and whether the operator
 * rejected it are exactly what a citation is supposed to prove. The snapshot is
 * cut on the server, so the browser still never receives the full page text.
 */
export async function loadCitationAction(
  rawId: unknown,
): Promise<{ ok: true; value: CitationDetail | null } | { ok: false; code: string; message: string }> {
  const parsed = citationIdSchema.safeParse(rawId);
  if (!parsed.success) return { ok: false, code: 'VALIDATION_FAILED', message: '证据 id 无效' };

  const row = await getEvidenceById(parsed.data);
  if (!row.ok) return { ok: false, code: row.code, message: row.message };
  if (row.value === null) return { ok: true, value: null };

  const item = row.value;
  let highlight: CitationDetail['highlight'] = null;
  if (item.rejectedReason === null && item.quoteOffset !== null) {
    try {
      const text = await readSnapshotText(item.contentHash);
      highlight = sliceQuoteHighlight(text, item.quoteOffset, item.quote);
    } catch (error) {
      // A missing snapshot is a degraded row, not a failure: the quote is still
      // the stored quote, it just cannot be shown in context.
      if (!(error instanceof SnapshotError)) throw error;
    }
  }

  return {
    ok: true,
    value: {
      id: item.id,
      runId: item.runId,
      platform: item.platform,
      signal: item.signal,
      firstHand: item.firstHand,
      publishedAt: item.publishedAt === null ? null : item.publishedAt.toISOString(),
      createdAt: item.createdAt.toISOString(),
      quote: item.quote,
      highlight,
      supports: item.supports,
      doesNotProve: item.doesNotProve,
      rejectedReason: item.rejectedReason,
      priceMentioned: item.priceMentioned,
      contentHash: item.contentHash,
      sourceUrl: item.sourceUrl,
    },
  };
}
