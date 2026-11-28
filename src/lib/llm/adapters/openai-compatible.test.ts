import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { complete } from './openai-compatible';
import type { AdapterRequest } from './types';

const SCHEMA = {
  type: 'object',
  properties: { score: { type: 'number' } },
  required: ['score'],
  additionalProperties: false,
};

const REQUEST: AdapterRequest = {
  baseUrl: 'https://api.example.com/v1/',
  apiKey: 'sk-test-key',
  modelId: 'gpt-test',
  prompt: { system: 'system text', user: 'user text' },
  structured: false,
};

let fetchMock: Mock;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openai-compatible adapter', () => {
  it('sends a deterministic chat completion and maps usage', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'answer' } }],
          usage: { prompt_tokens: 12, completion_tokens: 34 },
        }),
      ),
    );

    const result = await complete(REQUEST);

    expect(result).toEqual({ ok: true, text: 'answer', usage: { in: 12, out: 34 } });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test-key');

    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('gpt-test');
    // Temperature is provider-default on purpose: several models (e.g. Kimi
    // K3.1) reject 0 with a 400, and the schema gate already constrains output.
    expect(body).not.toHaveProperty('temperature');
    expect(body.messages).toEqual([
      { role: 'system', content: 'system text' },
      { role: 'user', content: 'user text' },
    ]);
    expect(body.response_format).toBeUndefined();
  });

  it('asks for a strict json_schema when a schema is supplied', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"score":1}' } }] })),
    );

    await complete({ ...REQUEST, structured: true, jsonSchema: SCHEMA });

    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as Record<
      string,
      unknown
    >;
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'result', schema: SCHEMA, strict: true },
    });
    // Temperature is provider-default on purpose: several models (e.g. Kimi
    // K3.1) reject 0 with a 400, and the schema gate already constrains output.
    expect(body).not.toHaveProperty('temperature');
  });

  it('sends max_tokens only when the caller sets an output budget', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })),
    );

    await complete({ ...REQUEST, maxOutputTokens: 1200 });

    const body = JSON.parse(
      String((fetchMock.mock.calls[0]?.[1] as RequestInit).body),
    ) as Record<string, unknown>;
    expect(body.max_tokens).toBe(1200);
  });

  it('merges provider headers under the protocol auth header', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })),
    );

    await complete({
      ...REQUEST,
      headers: { 'x-opencode-session': 'session-1', authorization: 'Bearer injected' },
    });

    const headers = (fetchMock.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers['x-opencode-session']).toBe('session-1');
    expect(headers.authorization).toBe('Bearer sk-test-key');
    expect(headers['content-type']).toBe('application/json');
  });

  it('treats a bounded thinking answer with empty content as truncated', async () => {
    // Measured on every S3 round of run #253: the model filled the token cap with
    // `reasoning_content` and returned `content: ""`, so the chain reported
    // 「deepseek: empty」 and S3 failed with every provider "unavailable".
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '', reasoning_content: '先看证据 id，再决定怎么分组……' },
            },
          ],
        }),
      ),
    );

    const result = await complete({ ...REQUEST, maxOutputTokens: 6000 });

    expect(result).toMatchObject({ ok: false, reason: 'truncated' });
  });

  it('treats finish_reason=length without content as truncated, not empty', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'length', message: { content: '' } }],
        }),
      ),
    );

    const result = await complete({ ...REQUEST, maxOutputTokens: 2500 });

    expect(result).toMatchObject({ ok: false, reason: 'truncated' });
  });

  it('classifies an error status without reading the provider body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":"prompt echoed"}', { status: 401 }));

    const result = await complete(REQUEST);

    expect(result).toMatchObject({ ok: false, status: 401, reason: 'http', code: '401' });
  });
});
