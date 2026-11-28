import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { z } from 'zod';

import { createLlmPort, raceTimeoutMs, walkTimeoutMs } from './chain';
import type { ChainItem, Prompt } from './port';

const PROMPT: Prompt = { system: '你是调查助手。', user: '给出一个结论。' };
const RESULT_SCHEMA = z.object({ score: z.number() });

const A: ChainItem = {
  providerId: 1,
  providerName: 'A',
  kind: 'openai-compatible',
  baseUrl: 'https://a.example/v1',
  modelId: 'a-model',
  headers: {},
};

const B: ChainItem = {
  providerId: 2,
  providerName: 'B',
  kind: 'openai-compatible',
  baseUrl: 'https://b.example/v1',
  modelId: 'b-model',
  headers: {},
};


function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** An OpenAI-shaped answer, the protocol both test providers speak. */
function answer(content: string, promptTokens = 3, completionTokens = 5): Response {
  return jsonResponse({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
  });
}

let fetchMock: Mock;
let clock: number;

beforeEach(() => {
  clock = 0;
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makePort(
  chain: ChainItem[],
  options: {
    keys?: Record<number, string | null>;
    recordUsage?: (item: ChainItem, usage: { in: number; out: number }, context?: { runId?: number | null }) => void;
  } = {},
) {
  return createLlmPort({
    loadChain: async () => ({ ok: true, value: chain }),
    resolveApiKey: async (providerId: number) => ({
      ok: true,
      value: options.keys?.[providerId] ?? null,
    }),
    now: () => clock,
    retryDelayMs: 0,
    ...(options.recordUsage === undefined ? {} : { recordUsage: options.recordUsage }),
  });
}

describe('createLlmPort · json schema', () => {
  it('drops format keywords a provider rejects outright', async () => {
    // Measured: CommandCode answers 400 「Invalid json schema: field `anyOf`:
    // unknown variant `date-time`` for the extraction schema, so that model
    // could never run S2 and every page fell through to a slower fallback.
    fetchMock.mockResolvedValueOnce(answer('{"at":"2026-01-01T00:00:00Z"}'));
    const schema = z.object({ at: z.iso.datetime().nullable() });

    await makePort([A]).structured(schema, PROMPT, { profile: 'bulk' });

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as {
      response_format?: { json_schema?: { schema?: unknown } };
    };
    const sent = JSON.stringify(body.response_format?.json_schema?.schema ?? {});
    expect(sent).not.toContain('date-time');
    expect(sent).not.toContain('format');
    // The shape itself survives: the caller still gets a validated object.
    expect(sent).toContain('anyOf');
  });
});

describe('createLlmPort · thinking-model budget', () => {
  it('retries the same item with double the cap when it was cut off', async () => {
    // Run #253: every S3 attempt returned empty content because the thinking
    // model spent the whole cap on reasoning. Moving to the next provider gave
    // it the same cap and the same death, so all four failed.
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            { finish_reason: 'stop', message: { content: '', reasoning_content: '先分组……' } },
          ],
        }),
      )
      .mockResolvedValueOnce(answer('done'));

    const port = makePort([A]);
    const result = await port.text(PROMPT, { profile: 'bulk', maxOutputTokens: 2500 });

    expect(result.ok).toBe(true);
    const caps = fetchMock.mock.calls.map((call) => {
      const body = JSON.parse(String((call[1] as RequestInit).body)) as { max_tokens?: number };
      return body.max_tokens;
    });
    expect(caps).toEqual([2500, 5000]);
    // One item answered: the chain did not walk to provider B.
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://a.example/v1/chat/completions');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('createLlmPort · text', () => {
  it('returns the first answer when racing, without waiting for a slow item', async () => {
    // A slow primary must not hold the caller hostage while a fallback is ready.
    const slow = new Promise<Response>((_resolve, reject) => {
      setTimeout(() => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, 5_000);
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('https://a.example')) return slow;
      return answer('fast');
    });

    const started = Date.now();
    const result = await makePort([A, B]).text(PROMPT, { profile: 'bulk', race: true });
    const elapsed = Date.now() - started;

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.text).toBe('fast');
    expect(result.value.used.providerName).toBe('B');
    // Far below the slow item's 5s: the race resolved on the fast answer.
    expect(elapsed).toBeLessThan(2_000);
  });

  it('reports every item in chain order when a race finds no answer', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('https://a.example')) return new Response(null, { status: 500 });
      return new Response(null, { status: 429 });
    });

    const result = await makePort([A, B]).text(PROMPT, { profile: 'bulk', race: true });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Order comes from the chain, not from which request failed first.
    expect(result.message.indexOf('A#a-model')).toBeLessThan(result.message.indexOf('B#b-model'));
  });

  it('keeps trying the chain after one item times out', async () => {
    // The regression: a caller-supplied deadline aborted the *whole* chain, so
    // the first slow model hid every fallback behind it — the error listed one
    // provider even though four were configured.
    const hanging = new Promise<Response>((_resolve, reject) => {
      setTimeout(() => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, 20);
    });
    fetchMock.mockResolvedValueOnce(hanging).mockResolvedValueOnce(answer('from-b'));

    const result = await makePort([A, B]).text(PROMPT, {
      profile: 'bulk',
      timeoutMs: 10,
      signal: AbortSignal.timeout(5_000),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.used.providerName).toBe('B');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops the chain when the caller aborts it outright', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });

    const result = await makePort([A, B]).text(PROMPT, {
      profile: 'bulk',
      signal: controller.signal,
    });

    expect(result.ok).toBe(false);
    // One request only: a cancelled scan must not keep calling providers.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the next provider when the first answers 429', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(answer('hello'));

    const result = await makePort([A, B]).text(PROMPT, { profile: 'bulk' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.used.providerName).toBe('B');
    expect(result.value.text).toBe('hello');
    expect(result.value.usage).toEqual({ in: 3, out: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://a.example/v1/chat/completions');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://b.example/v1/chat/completions');
  });

  it('sends the provider-configured headers, with protocol headers taking precedence', async () => {
    fetchMock.mockResolvedValueOnce(answer('ok'));

    const port = makePort(
      [
        {
          ...A,
          headers: { 'x-opencode-session': 'session-1', authorization: 'Bearer injected' },
        },
      ],
      { keys: { 1: 'sk-real-key' } },
    );
    const result = await port.text(PROMPT, { profile: 'bulk' });

    expect(result.ok).toBe(true);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['x-opencode-session']).toBe('session-1');
    // The stored header must not be able to replace the key-derived auth.
    expect(headers.authorization).toBe('Bearer sk-real-key');
    expect(headers['content-type']).toBe('application/json');
  });

  it('skips a provider that is still cooling down', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(answer('first'));

    const port = makePort([A, B]);
    await port.text(PROMPT, { profile: 'bulk' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(answer('second'));
    const second = await port.text(PROMPT, { profile: 'bulk' });

    expect(second.ok && second.value.used.providerName).toBe('B');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The cooling provider was skipped without a request.
    expect(fetchMock.mock.calls[2]?.[0]).toBe('https://b.example/v1/chat/completions');
  });

  it('serves a cooled provider again once the window elapses', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(answer('from b'));

    const port = makePort([A, B]);
    await port.text(PROMPT, { profile: 'bulk' });

    clock += 5 * 60_000;
    fetchMock.mockResolvedValueOnce(answer('from a'));
    const later = await port.text(PROMPT, { profile: 'bulk' });

    expect(later.ok && later.value.used.providerName).toBe('A');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not cool a provider that rejected the request as invalid', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(answer('from b'));

    const port = makePort([A, B]);
    await port.text(PROMPT, { profile: 'bulk' });

    fetchMock.mockResolvedValueOnce(answer('from a, fixed input'));
    const second = await port.text(PROMPT, { profile: 'bulk' });

    expect(second.ok && second.value.used.providerName).toBe('A');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reports every item as provider#model without leaking keys or bodies', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{"error":"bad key"}', { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }));

    const result = await makePort([A, B], { keys: { 1: 'sk-secret-one', 2: 'sk-secret-two' } }).text(PROMPT, {
      profile: 'bulk',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_UNAVAILABLE');
    expect(result.message).toContain('A#a-model: 401');
    expect(result.message).toContain('B#b-model: 400');
    expect(result.message).not.toContain('sk-secret');
    expect(result.message).not.toContain('bad key');
  });

  it('returns LLM_UNAVAILABLE without a request when every provider is cooling', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));

    const port = makePort([A, B]);
    await port.text(PROMPT, { profile: 'bulk' });
    const again = await port.text(PROMPT, { profile: 'bulk' });

    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.code).toBe('LLM_UNAVAILABLE');
    expect(again.message).toContain('A#a-model: cooldown');
    expect(again.message).toContain('B#b-model: cooldown');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('degrades past empty content without cooling the provider', async () => {
    fetchMock.mockResolvedValueOnce(answer('')).mockResolvedValueOnce(answer('from b'));

    const port = makePort([A, B]);
    const first = await port.text(PROMPT, { profile: 'bulk' });
    expect(first.ok && first.value.used.providerName).toBe('B');

    fetchMock.mockResolvedValueOnce(answer('')).mockResolvedValueOnce(answer('again from b'));
    await port.text(PROMPT, { profile: 'bulk' });

    // A is asked again on the second call: an empty answer is output quality,
    // not provider health.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2]?.[0]).toBe('https://a.example/v1/chat/completions');
  });

  it('returns LLM_UNAVAILABLE for an empty chain without calling fetch', async () => {
    const result = await makePort([]).text(PROMPT, { profile: 'quality' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_UNAVAILABLE');
    expect(result.message).toContain('链为空');
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('treats a timeout as terminal for that model and moves on at once', async () => {
    fetchMock
      .mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'))
      .mockResolvedValueOnce(answer('from b'));

    const port = makePort([A, B]);
    const first = await port.text(PROMPT, { profile: 'bulk' });

    expect(first.ok && first.value.used.providerName).toBe('B');
    // No retry: a timeout says the model is slow, not that the network blipped.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('createLlmPort · structured', () => {
  it('sends the JSON Schema without the draft $schema pointer', async () => {
    fetchMock.mockResolvedValueOnce(answer('{"score":1}'));

    await makePort([A]).structured(RESULT_SCHEMA, PROMPT, { profile: 'bulk' });

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as {
      response_format?: { json_schema?: { schema?: Record<string, unknown> } };
    };
    const schema = body.response_format?.json_schema?.schema;
    expect(schema).toBeDefined();
    expect(schema).not.toHaveProperty('$schema');
    expect(schema?.properties).toEqual({ score: { type: 'number' } });
    expect(schema?.required).toEqual(['score']);
  });

  it('refuses a schema with no JSON Schema form without calling any provider', async () => {
    const result = await makePort([A, B]).structured(z.object({ when: z.date() }), PROMPT, {
      profile: 'bulk',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_BAD_OUTPUT');
    expect(result.message).toContain('schema_unsupported');
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('retries the same provider once when its answer is not JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(answer('not json'))
      .mockResolvedValueOnce(answer('{"score":7}'));

    const result = await makePort([A, B]).structured(RESULT_SCHEMA, PROMPT, { profile: 'quality' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.data).toEqual({ score: 7 });
    expect(result.value.used.providerName).toBe('A');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('moves on after two bad answers, so one item costs at most two calls', async () => {
    fetchMock
      .mockResolvedValueOnce(answer('nope'))
      .mockResolvedValueOnce(answer('{"score":"high"}'))
      .mockResolvedValueOnce(answer('{"score":9}'));

    const result = await makePort([A, B]).structured(RESULT_SCHEMA, PROMPT, { profile: 'quality' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.data).toEqual({ score: 9 });
    expect(result.value.used.providerName).toBe('B');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns LLM_BAD_OUTPUT when every provider keeps answering invalid JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(answer('nope'))
      .mockResolvedValueOnce(answer('nope'))
      .mockResolvedValueOnce(answer('{"score":"no"}'))
      .mockResolvedValueOnce(answer('{"score":"no"}'));

    const result = await makePort([A, B]).structured(RESULT_SCHEMA, PROMPT, { profile: 'quality' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_BAD_OUTPUT');
    expect(result.message).toContain('A#a-model: bad_output');
    expect(result.message).toContain('B#b-model: bad_output');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('returns LLM_UNAVAILABLE when a transport failure is involved', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(answer('{"score":"no"}'))
      .mockResolvedValueOnce(answer('{"score":"no"}'));

    const result = await makePort([A, B]).structured(RESULT_SCHEMA, PROMPT, { profile: 'quality' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('LLM_UNAVAILABLE');
    expect(result.message).toContain('A#a-model: 503');
    expect(result.message).toContain('B#b-model: bad_output');
  });

  it('retries a transport failure once before cooling the provider', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(answer('from a'));

    const result = await makePort([A, B]).text(PROMPT, { profile: 'bulk' });

    expect(result.ok && result.value.used.providerName).toBe('A');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // The retry succeeded inside the cooldown window, so nothing is cooling.
    fetchMock.mockResolvedValueOnce(answer('again'));
    const again = await makePort([A, B]).text(PROMPT, { profile: 'bulk' });
    expect(again.ok).toBe(true);
  });

  it('stops the chain when the provider reports an exhausted quota', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { type: 'GoUsageLimitError', message: 'usage limit' } }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(answer('from b'));

    const result = await makePort([A, B]).text(PROMPT, { profile: 'bulk' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // The provider that answered is named, not a hardcoded vendor: a message
    // saying "OpenCode Go" while CommandCode is configured sends the operator
    // to fix the wrong account.
    expect(result.message).toContain('A 用量已用尽');
    expect(result.message).toContain('usage limit');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('records which run paid for the call', async () => {
    // 580/580 ledger rows had no run id: the ledger could not answer "which
    // model did this run use", only "this machine spent tokens".
    const recordUsage = vi.fn();
    const port = makePort([A], { recordUsage });
    fetchMock.mockResolvedValueOnce(answer('ok'));

    await port.text(PROMPT, { profile: 'bulk', usageContext: { runId: 42 } });

    expect(recordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ providerName: 'A' }),
      expect.any(Object),
      { runId: 42 },
    );
  });

  it('does not cool a provider down for a transport blip', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(answer('recovered'));

    const port = makePort([A]);
    const first = await port.text(PROMPT, { profile: 'bulk' });
    expect(first.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const again = await port.text(PROMPT, { profile: 'bulk' });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.value.text).toBe('recovered');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('falls back to the bulk chain after the quality chain fails', async () => {
    fetchMock
      .mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'))
      .mockResolvedValueOnce(answer('{"score":1}'));

    const port = createLlmPort({
      loadChain: async (profile) => ({
        ok: true,
        value: profile === 'quality' ? [A] : [B],
      }),
      resolveApiKey: async () => ({ ok: true, value: 'k' }),
      now: () => clock,
      retryDelayMs: 0,
    });

    const result = await port.structured(RESULT_SCHEMA, PROMPT, {
      profile: 'quality',
      fallbackProfile: 'bulk',
      timeoutMs: 1_000,
    });

    expect(result.ok && result.value.used.providerName).toBe('B');
  });

  it('cools only the model that timed out, not its provider', async () => {
    const A2: ChainItem = { ...A, modelId: 'a-second' };
    fetchMock
      .mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'))
      .mockResolvedValueOnce(answer('from a2'));

    const result = await makePort([A, A2]).text(PROMPT, { profile: 'bulk' });

    expect(result.ok && result.value.used.modelId).toBe('a-second');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
describe('chain timeouts', () => {
  const NOW = 1_000;
  const DEADLINE = NOW + 110_000;

  it('splits a deadline across a sequential walk', () => {
    // Four items, 110s left: each already-tried item's share shrinks for the rest.
    expect(walkTimeoutMs({ ceilingMs: undefined, deadlineAt: DEADLINE, now: NOW, itemsLeft: 4 })).toBe(27_500);
    expect(walkTimeoutMs({ ceilingMs: undefined, deadlineAt: DEADLINE, now: NOW, itemsLeft: 1 })).toBe(110_000);
    // The caller's ceiling still wins when it is smaller.
    expect(walkTimeoutMs({ ceilingMs: 5_000, deadlineAt: DEADLINE, now: NOW, itemsLeft: 4 })).toBe(5_000);
  });

  it('never slices the deadline for a race', () => {
    // The regression: the same 110s deadline was divided by the number of chain
    // items even though every item started at once, so a model that answers in
    // 36–71s was aborted at 27.5s and the radar reported
    // 「所有 provider 均失败（bulk）：…: timeout」.
    expect(raceTimeoutMs({ ceilingMs: undefined, deadlineAt: DEADLINE, now: NOW })).toBe(110_000);
    // A ceiling is still honoured; it is the caller's own bound.
    expect(raceTimeoutMs({ ceilingMs: 20_000, deadlineAt: DEADLINE, now: NOW })).toBe(20_000);
    // No deadline means no derived bound at all.
    expect(raceTimeoutMs({ ceilingMs: undefined, deadlineAt: undefined, now: NOW })).toBeUndefined();
  });

  it('gives a race more time than a walk would, for the same deadline', () => {
    const walked = walkTimeoutMs({ ceilingMs: undefined, deadlineAt: DEADLINE, now: NOW, itemsLeft: 4 });
    const raced = raceTimeoutMs({ ceilingMs: undefined, deadlineAt: DEADLINE, now: NOW });
    expect(raced).toBeGreaterThan(walked ?? 0);
  });
});
