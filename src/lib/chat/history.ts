import type { ChatMessage } from './types';

/** The subset of a persisted message row this module needs. */
export type StoredMessageRecord = {
  id: number;
  role: string;
  parts: unknown;
};

type PersistedOption = { id: string; label: string; description?: string };

function readOptions(value: unknown): PersistedOption[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;

  const options: PersistedOption[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { id, label, description } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || id.trim() === '') continue;
    if (typeof label !== 'string' || label.trim() === '') continue;
    options.push({
      id,
      label,
      ...(typeof description === 'string' ? { description } : {}),
    });
  }
  return options.length === 0 ? null : options;
}

/**
 * A stored option card keeps only `{ type, options }` so the renderer can show
 * it after a reload. Sent to the model as-is, that part converts into a
 * `tool-call` with no arguments and no matching `tool-result`, and the provider
 * rejects the whole request. Rebuilding the call and its (real) result keeps
 * the card, and every later turn in the thread, valid.
 */
function hydrateToolPart(
  part: unknown,
  messageId: number,
  index: number,
): ChatMessage['parts'][number] | null {
  if (typeof part !== 'object' || part === null) return null;

  const record = part as Record<string, unknown>;
  if (record.type !== 'tool-present_options') return null;
  // A streamed part already has its call id and result; only stored cards
  // arrive stripped.
  if (typeof record.toolCallId === 'string') return null;

  const options = readOptions(record.options);
  if (options === null) return null;

  return {
    type: 'tool-present_options',
    toolCallId: `stored-${messageId}-${index}`,
    state: 'output-available',
    input: { options },
    output: { status: 'shown' },
  };
}

/**
 * Persisted rows are untrusted and display-shaped: unknown part types are
 * skipped, and option cards are completed into the tool part the model needs.
 */
export function toChatMessages(records: readonly StoredMessageRecord[]): ChatMessage[] {
  const messages: ChatMessage[] = [];

  for (const record of records) {
    if (record.role !== 'user' && record.role !== 'assistant' && record.role !== 'system') {
      continue;
    }
    if (!Array.isArray(record.parts)) continue;

    const parts: ChatMessage['parts'] = [];
    record.parts.forEach((part, index) => {
      const hydrated = hydrateToolPart(part, record.id, index);
      parts.push((hydrated ?? part) as ChatMessage['parts'][number]);
    });

    messages.push({
      id: String(record.id),
      role: record.role,
      parts,
    });
  }

  return messages;
}

/**
 * How many past messages a request carries. Beyond this the older turns are
 * dropped from the *model* request only: the transcript keeps rendering them.
 * Ten turns (five exchanges) is enough to keep a follow-up ("收窄方向再跑")
 * intelligible without re-buying the whole conversation every time.
 */
export const MAX_REQUEST_MESSAGES = 10;

/**
 * What the model sees on a new turn.
 *
 * Two reductions that change no displayed content:
 * - reasoning parts are dropped. They were 74% of the stored assistant history
 *   (39.5k of 53.6k characters) and the model never needs its own past chain of
 *   thought to answer the next question; sending it back is pure input cost.
 * - the oldest turns fall away past `MAX_REQUEST_MESSAGES`. The first user
 *   message (the pitch) is kept so the model still knows what the thread is
 *   about, and no tool result is left without the call it answers: the cut
 *   lands on a user-message boundary.
 */
export function toRequestMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const stripped = messages.map((message) => ({
    ...message,
    parts: message.parts.filter((part) => part.type !== 'reasoning'),
  }));

  if (stripped.length <= MAX_REQUEST_MESSAGES) return stripped;

  const tail = stripped.slice(-MAX_REQUEST_MESSAGES);
  const first = stripped[0];
  if (first === undefined || first.role !== 'user') return tail;

  // Cut only on a user turn: a tail that starts with an assistant message whose
  // tool call was dropped would send an orphaned tool result to the provider.
  const firstUserInTail = tail.find((message) => message.role === 'user');
  const start = firstUserInTail === undefined ? tail : tail.slice(tail.indexOf(firstUserInTail));
  return [first, ...start];
}
