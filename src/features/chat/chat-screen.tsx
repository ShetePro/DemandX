'use client';

import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import { useRouter } from 'next/navigation';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useStickToBottom } from 'use-stick-to-bottom';

import type { ChatMessage } from '@/lib/chat/types';
import type { RunEvent } from '@/lib/runs/event-reducer';
import type { AssistantMessagePart } from '@/lib/runs/repository';
import { cn } from '@/lib/utils/cn';

import {
  appendAssistantMessageAction,
  appendUserMessageAction,
  createRunAction,
  loadThreadMessagesAction,
} from './actions';
import { CitationSheet } from './citation-sheet';
import { Composer } from './composer';
import { MessageParts } from './message-parts';
import { RunDeck } from './run-deck';
import { RunInlineProgress } from './run-inline';

/**
 * `@ai-sdk/react` pins its own copy of `ai` (7.0.15) while the app depends on
 * 7.0.156, so the hook's `UIMessage` and this repo's `ChatMessage` are
 * structurally identical but nominally different. The aliases below are the
 * only place that seam is bridged; everything else keeps the app's types.
 */
type ChatHookOptions = Extract<NonNullable<Parameters<typeof useChat>[0]>, { chat?: never }>;
type ChatHookMessage = NonNullable<ChatHookOptions['messages']>[number];
type ChatHookTransport = NonNullable<ChatHookOptions['transport']>;

/**
 * Space between the last transcript item and the composer card. The floating
 * wrapper already adds its own `pb-4`, so the content padding must cover the
 * card, that inset, and the visible gap.
 */
const COMPOSER_CLEARANCE = 16 + 16;

type RunState = {
  id: number | null;
  evidenceHref: string | null;
  events: RunEvent[];
};

/** One run rendered in the transcript; `after` is the message index it follows. */
export type RunCardData = {
  id: number;
  after: number;
  status?: string | undefined;
  stage?: string | null | undefined;
  events: RunEvent[];
};

export type ChatScreenProps = {
  threadId: number;
  /** Persisted history, already in `UIMessage` shape. */
  initialMessages: ChatMessage[];
  /**
   * The first question, sent automatically when the thread has no saved answer
   * yet. The RSC only supplies it for a run whose assistant turn is missing, so
   * a reloaded or finished conversation asks nothing.
   */
  autoPrompt?: string | undefined;
  /** Latest run of the thread, if one exists. */
  runId: number | null;
  /** Database status/stage for the rail seed. */
  runStatus?: string | undefined;
  runStage?: string | null | undefined;
  /** Real `/runs/:id/evidence` link for citations; `null` before a run. */
  evidenceHref: string | null;
  /** First-paint snapshot for the rail, oldest first. */
  initialRunEvents?: RunEvent[];
  /** Every run of the conversation, oldest first. Overrides the single-run props. */
  runs?: RunCardData[] | undefined;
  /** False when the worker has not checked in; queued runs are then stalled. */
  workerOnline?: boolean | undefined;

  title?: string;
};

/**
 * Drop the last user turn before seeding `useChat` with the auto prompt. The
 * pitch is already persisted (one user row), and `sendMessage` adds it again —
 * keeping both would show the question twice.
 */
function withoutLastUserTurn(messages: ChatMessage[]): ChatMessage[] {
  const last = messages[messages.length - 1];
  return last !== undefined && last.role === 'user' ? messages.slice(0, -1) : messages;
}

/**
 * What a refresh keeps: the answer's text and its reasoning. Tool and data
 * parts are re-created by the next request, so storing them would only pin a
 * stale fragment of the UI into history.
 */
function persistableParts(message: ChatMessage): AssistantMessagePart[] {
  const parts: AssistantMessagePart[] = [];
  for (const part of message.parts) {
    if (part.type === 'tool-present_options') {
      const options = (part.input?.options ?? []).flatMap((option) => {
        if (option?.id === undefined || option.label === undefined) return [];
        return [
          {
            id: option.id,
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          },
        ];
      });
      if (options.length > 0) parts.push({ type: part.type, options });
      continue;
    }
    if (part.type !== 'text' && part.type !== 'reasoning') continue;
    if (part.text.trim() === '') continue;
    parts.push({ type: part.type, text: part.text });
  }
  return parts;
}

/**
 * The whole `/threads/[id]` island: conversation on the left, live run state on
 * the right. The RSC owns history and the first run snapshot; everything after
 * that is `useChat` (messages) plus the SSE rail.
 */
export function ChatScreen({
  threadId,
  initialMessages,
  autoPrompt,
  runId,
  runStatus,
  runStage,
  evidenceHref,
  initialRunEvents = [],
  runs,
  workerOnline = true,
  title = '研究对话',
}: ChatScreenProps) {
  const router = useRouter();
  const [run, setRun] = useState<RunState>(() => ({
    id: runId,
    evidenceHref,
    events: initialRunEvents,
  }));
  const [citationId, setCitationId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  /** One auto prompt per mount, even if an effect runs twice in StrictMode. */
  const autoSent = useRef(false);

  const hasPersistedAssistant = initialMessages.some((message) => message.role === 'assistant');
  // The seed is fixed for the life of the hook; a new array per render would
  // only churn the transport's first-message bookkeeping.
  const seededMessages = useMemo(
    () =>
      (autoPrompt === undefined
        ? initialMessages
        : withoutLastUserTurn(initialMessages)) as unknown as ChatHookMessage[],
    [autoPrompt, initialMessages],
  );

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: '/api/chat',
        // The route needs the thread to tell the model a run already exists,
        // so the answer plans the research instead of asking to start it.
        body: { threadId },
      }) as unknown as ChatHookTransport,
    [threadId],
  );

  const [chatError, setChatError] = useState<string | null>(null);
  /** The answer hit the output cap: it ends mid-sentence with no error. */
  const [truncated, setTruncated] = useState(false);
  const lastSent = useRef<string | null>(null);
  const autoRetried = useRef(false);

  const chat = useChat({
    messages: seededMessages,
    transport,
    // Measured: without throttling, a 30s answer produced 81 long tasks
    // (30.9s of blocked main thread, worst 1.39s) because every token re-ran the
    // whole markdown pipeline — rehype-raw + sanitize + harden + claim parsing
    // and Shiki — for the entire message. 60ms batches tokens into ~16 renders
    // per second, which reads the same and keeps frames under 20ms.
    experimental_throttle: 60,
    onError: () => {
      const text = lastSent.current;
      // One silent retry rides out a provider blip; after that the user gets
      // the explicit retry button instead of an endless spinner.
      if (text !== null && !autoRetried.current) {
        autoRetried.current = true;
        setTimeout(() => void sendMessage({ text }), 1500);
        setChatError('回复中断，正在自动重试一次…');
        return;
      }
      setChatError('回复失败：模型请求中断或超时。可以重试，或检查 /settings/llm 的链。');
      toast.error('聊天请求失败，请重试');
    },
    // The reply is only streamed; without this write a refresh would lose it.
    onFinish: ({ message, finishReason }) => {
      // A capped answer is not an error, so nothing else reports it: the text
      // just stops. Say so, instead of leaving a half sentence on screen.
      setTruncated(finishReason === 'length');
      // A tool may have started a run, so the RSC snapshot is stale.
      router.refresh();
      const parts = persistableParts(message as unknown as ChatMessage);
      if (parts.length === 0) return;

      void appendAssistantMessageAction(threadId, parts).then(
        (result) => {
          if (result.ok) return;
          toast.error(`保存回复失败：${result.message}`);
        },
        () => toast.error('保存回复失败：网络错误'),
      );
    },
  });
  const messages = chat.messages as unknown as ChatMessage[];
  const { sendMessage, setMessages, status, stop } = chat;

  // The worker appends a research digest when a run ends. Re-read the stored
  // transcript so the open tab shows that turn without a reload; a reply that
  // is still streaming owns the message list, so the sync waits for `ready`.
  const syncPending = useRef(false);
  const syncRunning = useRef(false);
  const syncTranscript = useCallback(async () => {
    if (syncRunning.current || status !== 'ready') {
      syncPending.current = true;
      return;
    }

    syncRunning.current = true;
    try {
      const result = await loadThreadMessagesAction(threadId);
      if (result.ok) setMessages(result.value as unknown as ChatHookMessage[]);
    } finally {
      syncRunning.current = false;
    }
  }, [setMessages, status, threadId]);

  useEffect(() => {
    if (!syncPending.current || status !== 'ready') return;
    syncPending.current = false;
    void syncTranscript();
  }, [status, syncTranscript]);

  const { scrollRef, contentRef } = useStickToBottom({ initial: 'instant' });

  // The composer floats over the transcript, so the content needs exactly its
  // measured height (plus a gap) as bottom padding — a fixed value clips the
  // last message as soon as the textarea grows to several lines.
  const composerRef = useRef<HTMLDivElement>(null);
  const [composerHeight, setComposerHeight] = useState(0);

  useLayoutEffect(() => {
    const element = composerRef.current;
    if (element === null) return;
    const target = element;

    function measure(): void {
      setComposerHeight(target.getBoundingClientRect().height);
    }
    measure();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  const isStreaming = status === 'submitted' || status === 'streaming';
  const lastMessage = messages[messages.length - 1];
  const awaitingFirstToken =
    isStreaming && (lastMessage === undefined || lastMessage.role === 'user');

  // Ask the question the thread was created for. The server states it only when
  // no answer is stored yet, and `hasPersistedAssistant` re-checks that here so
  // a stale prop can never produce a second turn.
  useEffect(() => {
    if (autoPrompt === undefined || hasPersistedAssistant || autoSent.current) return;
    autoSent.current = true;
    lastSent.current = autoPrompt;
    void sendMessage({ text: autoPrompt });
  }, [autoPrompt, hasPersistedAssistant, sendMessage]);

  /** Manual turns are persisted so a reload keeps the question. */
  function sendUserTurn(text: string): void {
    const body = text.trim();
    if (body === '') return;
    setChatError(null);
    setTruncated(false);
    lastSent.current = body;
    autoRetried.current = false;
    void appendUserMessageAction(threadId, body).then(
      (result) => {
        if (!result.ok) toast.error(`保存消息失败：${result.message}`);
      },
      () => toast.error('保存消息失败：网络错误'),
    );
    void sendMessage({ text: body });
  }

  function retryLastTurn(): void {
    const text = lastSent.current;
    if (text === null) return;
    setChatError(null);
    setTruncated(false);
    void sendMessage({ text });
  }

  /** Same reason as `handleStart`: one identity for the whole conversation. */
  const chooseOption = useCallback(
    (option: { label: string; description?: string }) => {
      sendUserTurn(
        option.description === undefined
          ? `选择：${option.label}`
          : `选择：${option.label} —— ${option.description}`,
      );
    },
    // `sendUserTurn` closes over the chat handle, which is stable per thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId],
  );

  /**
   * Stable identities: `MessageParts` is memoized, and an inline arrow per
   * render would hand every message a new callback and re-run its markdown
   * pipeline on each token. Measured with 27 messages, a single answer blocked
   * the main thread for up to 36s.
   */
  const handleStart = useCallback(async (idea: string): Promise<void> => {
    if (starting || run.id !== null) return;
    setStarting(true);

    try {
      const result = await createRunAction({ threadId, idea });
      if (!result.ok) {
        toast.error(result.message);
        return;
      }

      setRun({
        id: result.value.runId,
        evidenceHref: `/runs/${result.value.runId}/evidence`,
        events: [],
      });
      toast.success('研究已开始');
      router.refresh();
    } catch {
      toast.error('创建研究失败：网络错误');
    } finally {
      setStarting(false);
    }
  }, [router, run.id, starting, threadId]);

  // Legacy callers pass one run; the page passes every run with the message
  // index it follows, so a rerun adds a new card instead of replacing the old.
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }

  const runCards: RunCardData[] =
    runs ??
    (run.id === null
      ? []
      : [
          {
            id: run.id,
            after: lastUserIndex === -1 ? messages.length : lastUserIndex,
            status: runStatus,
            stage: runStage,
            events: initialRunEvents,
          },
        ]);

  const shift = autoPrompt === undefined ? 0 : 1;
  const placed = runCards.map((card) => ({
    ...card,
    after: Math.min(messages.length, Math.max(0, card.after - shift)),
  }));

  return (
    <div
      className={cn(
        'grid h-full min-h-0',
        runCards.length === 0
          ? 'grid-cols-1'
          : 'grid-cols-[332px_minmax(0,1fr)] max-lg:grid-cols-1',
      )}
    >
      {runCards.length > 0 ? (
        <aside
          aria-label="研究卡片"
          className="no-print relative hidden min-h-0 items-start justify-start pt-6 lg:flex"
        >
          <RunDeck runs={runCards} workerOnline={workerOnline} />
        </aside>
      ) : null}

      <section aria-label="对话" className="relative flex min-h-0 flex-col">
        <header className="flex h-12 shrink-0 items-center border-b border-border px-4">
          <h1 className="truncate text-sm font-semibold text-fg">{title}</h1>
        </header>

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          <div
            ref={contentRef}
            className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 pt-6 pb-32"
            style={
              composerHeight === 0
                ? undefined
                : { paddingBottom: composerHeight + COMPOSER_CLEARANCE }
            }
          >
            {messages.length === 0 ? (
              <EmptyConversation />
            ) : (
              messages.map((message, index) => (
                <Fragment key={message.id}>
                  {placed
                    .filter((card) => card.after === index)
                    .map((card) => (
                      <RunInlineProgress
                        key={card.id}
                        runId={card.id}
                        events={card.events}
                        status={card.status}
                        stage={card.stage}
                        workerOnline={workerOnline}
                        onSettled={() => void syncTranscript()}
                      />
                    ))}
                  <article
                    className={cn(
                      'max-w-full min-w-0 overflow-x-clip',
                      message.role === 'user' &&
                        'ml-auto w-fit max-w-[85%] rounded-xl bg-accent-soft px-3 py-2',
                    )}
                  >
                    <MessageParts
                      message={message}
                      onOpenCitation={setCitationId}
                      onStart={starting || run.id !== null ? undefined : handleStart}
                      onChooseOption={chooseOption}
                    />
                  </article>
                </Fragment>
              ))
            )}

            {placed
              .filter((card) => card.after >= messages.length)
              .map((card) => (
                <RunInlineProgress
                  key={card.id}
                  runId={card.id}
                  events={card.events}
                  status={card.status}
                  stage={card.stage}
                  workerOnline={workerOnline}
                  onSettled={() => void syncTranscript()}
                />
              ))}

            {chatError !== null ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger"
              >
                <span className="min-w-0 flex-1">{chatError}</span>
                <button
                  type="button"
                  onClick={retryLastTurn}
                  className="rounded-lg border border-danger/40 px-2.5 py-1 text-[12px] font-medium hover:bg-danger/10"
                >
                  重试
                </button>
              </div>
            ) : null}

            {truncated && !isStreaming ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/40 bg-warning-soft px-3.5 py-2.5 text-[12px] text-warning"
              >
                <span className="min-w-0 flex-1">
                  回复被输出上限截断，最后一段没有写完。
                </span>
                <button
                  type="button"
                  onClick={retryLastTurn}
                  className="rounded-lg border border-warning/40 px-2.5 py-1 text-[12px] font-medium hover:bg-warning/10"
                >
                  重新生成
                </button>
              </div>
            ) : null}

            {awaitingFirstToken ? (
              <StreamingBubble key="awaiting" label="正在思考并调用工具… 已等待" />
            ) : isStreaming ? (
              <StreamingBubble
                key={activityOf(lastMessage)}
                label="正在生成… 已等待"
              />
            ) : null}
          </div>
        </div>

        {/* Floats over the transcript: no footer band, the thread keeps the page colour. */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 px-4 pb-4">
          <div ref={composerRef} className="pointer-events-auto mx-auto w-full max-w-3xl">
            <Composer onSend={sendUserTurn} onStop={stop} isStreaming={isStreaming} />
          </div>
        </div>
      </section>

      <CitationSheet
        citationId={citationId}
        evidenceHref={run.evidenceHref}
        onClose={() => setCitationId(null)}
      />
    </div>
  );
}

/** No token for this long while the stream is open reads as a stuck answer. */
const STALL_SECONDS = 20;

/**
 * The only thing that proves a reply is still alive is a changing indicator.
 * It sits under the last message for as long as the stream is open — before
 * the first token and between steps — and its counter restarts on every token,
 * so a number that keeps climbing is exactly the signal the message body
 * cannot give: the provider stopped sending, the turn is not over.
 */
function StreamingBubble({ label }: { label: string }) {
  const [seconds, setSeconds] = useState(0);

  // Callers key this on the received-character count, so every token mounts a
  // fresh counter: the number then measures "seconds without output".
  useEffect(() => {
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  const stalled = seconds >= STALL_SECONDS;

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/40 px-3.5 py-2.5 text-[12px] text-muted"
    >
      <span className="flex gap-1" aria-hidden="true">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
            style={{ animationDelay: `${dot * 160}ms` }}
          />
        ))}
      </span>
      {stalled ? `模型暂无响应，仍在等待… ${seconds}s` : `${label} ${seconds}s`}
    </div>
  );
}

/** Characters received so far: any change means a token arrived. */
function activityOf(message: ChatMessage | undefined): number {
  if (message === undefined) return 0;
  let total = 0;
  for (const part of message.parts) {
    if (part.type === 'text' || part.type === 'reasoning') total += part.text.length;
    else total += 1;
  }
  return total;
}

function EmptyConversation() {
  return (
    <div className="flex flex-col items-center justify-center gap-1 px-4 py-16 text-center">
      <p className="text-sm font-medium text-fg">描述一个产品想法，或粘贴一段用户抱怨</p>
      <p className="text-xs text-muted">助手会先整理研究角度，确认后才开始采集。</p>
    </div>
  );
}
