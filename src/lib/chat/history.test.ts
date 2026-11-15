import { convertToModelMessages } from 'ai';
import { describe, expect, it } from 'vitest';

import { MAX_REQUEST_MESSAGES, toChatMessages, toRequestMessages } from './history';
import type { ChatMessage } from './types';

const STORED_OPTIONS = [
  { id: 'wait', label: '继续等待研究结果', description: 'run #234 仍在队列' },
  { id: 'narrow', label: '收窄方向重跑研究' },
];

function storedRecord(parts: unknown[]) {
  return { id: 150, role: 'assistant', parts };
}

describe('toChatMessages', () => {
  it('keeps text parts and drops unknown roles', () => {
    const messages = toChatMessages([
      { id: 1, role: 'user', parts: [{ type: 'text', text: '想法' }] },
      { id: 2, role: 'tool', parts: [{ type: 'text', text: 'x' }] },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts).toEqual([{ type: 'text', text: '想法' }]);
  });

  it('completes a stored option card into a full tool part', () => {
    const [message] = toChatMessages([
      storedRecord([{ type: 'text', text: 'Run #234 还在队列中' }, { type: 'tool-present_options', options: STORED_OPTIONS }]),
    ]);

    expect(message?.parts[1]).toEqual({
      type: 'tool-present_options',
      toolCallId: 'stored-150-1',
      state: 'output-available',
      input: { options: STORED_OPTIONS },
      output: { status: 'shown' },
    });
  });

  it('leaves a streamed tool part alone', () => {
    const streamed = {
      type: 'tool-present_options',
      toolCallId: 'call-1',
      state: 'output-available',
      input: { options: STORED_OPTIONS },
      output: { status: 'shown' },
    };

    const [message] = toChatMessages([storedRecord([streamed])]);
    expect(message?.parts[0]).toEqual(streamed);
  });

  it('converts a stored option card into a tool call with its result', async () => {
    const messages = toChatMessages([
      { id: 1, role: 'user', parts: [{ type: 'text', text: '推荐两个方向' }] },
      storedRecord([{ type: 'tool-present_options', options: STORED_OPTIONS }]),
      { id: 2, role: 'user', parts: [{ type: 'text', text: '选择：收窄方向重跑研究' }] },
    ]);

    const converted = await convertToModelMessages(messages as ChatMessage[]);
    const assistant = converted[1] as { content: { type: string; toolCallId?: string }[] };
    const tool = converted[2] as { role: string; content: { type: string; toolCallId?: string }[] };

    expect(assistant.content.map((part) => part.type)).toEqual(['tool-call']);
    expect(tool.role).toBe('tool');
    expect(tool.content[0]?.toolCallId).toBe(assistant.content[0]?.toolCallId);
  });
});

describe('toRequestMessages', () => {
  const user = (id: number, text: string): ChatMessage =>
    ({ id: String(id), role: 'user', parts: [{ type: 'text', text }] }) as ChatMessage;

  it('drops reasoning parts the model does not need again', async () => {
    const messages = [
      user(1, '开始'),
      {
        id: '2',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '想了很多'.repeat(100) },
          { type: 'text', text: '结论' },
        ],
      },
    ] as ChatMessage[];

    const [first, second] = toRequestMessages(messages);

    expect(first?.parts).toEqual([{ type: 'text', text: '开始' }]);
    expect(second?.parts).toEqual([{ type: 'text', text: '结论' }]);
  });

  it('keeps every message while the thread fits the window', () => {
    const messages = Array.from({ length: MAX_REQUEST_MESSAGES }, (_, index) =>
      index % 2 === 0 ? user(index, `问题 ${index}`) : ({ id: String(index), role: 'assistant', parts: [{ type: 'text', text: '答' }] } as ChatMessage),
    );

    expect(toRequestMessages(messages)).toHaveLength(MAX_REQUEST_MESSAGES);
  });

  it('keeps the first pitch and cuts the tail on a user turn', () => {
    const messages: ChatMessage[] = [user(0, '最初的想法')];
    for (let index = 1; index <= 30; index += 1) {
      messages.push(user(index, `问题 ${index}`));
      messages.push({ id: `a${index}`, role: 'assistant', parts: [{ type: 'text', text: '答' }] } as ChatMessage);
    }

    const trimmed = toRequestMessages(messages);

    expect(trimmed.length).toBeLessThanOrEqual(MAX_REQUEST_MESSAGES + 1);
    expect(trimmed[0]?.role).toBe('user');
    expect(trimmed[1]?.role).toBe('user');
    expect(trimmed.at(-1)?.role).toBe('assistant');
  });

  it('produces a request the provider accepts', async () => {
    const messages: ChatMessage[] = [user(0, '最初的想法')];
    for (let index = 1; index <= 20; index += 1) {
      messages.push(user(index, `问题 ${index}`));
      messages.push({
        id: `a${index}`,
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '推理' },
          { type: 'text', text: `答 ${index}` },
        ],
      } as ChatMessage);
    }

    const converted = await convertToModelMessages(toRequestMessages(messages));

    expect(converted[0]?.role).toBe('user');
    expect(converted.every((message) => message.role !== 'system')).toBe(true);
  });
});
