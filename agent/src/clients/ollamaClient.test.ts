/**
 * Unit tests for OllamaClient
 *
 * Uses vi.stubGlobal to mock native fetch so no real network calls are made.
 * Tests cover:
 *  - checkHealth: reachable with model list, unreachable (network error), non-200 response
 *  - generateTestCases: parses streamed NDJSON, assigns IDs, yields TestCase objects
 *  - generateCode: yields content chunks as they arrive
 *  - assignTestCaseIds: deterministic ID generation, padding rules
 *
 * Requirements: 11.2, 11.3
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OllamaClient, assignTestCaseIds } from './ollamaClient.js';
import type { TestGenContext } from '../types/index.js';

// ---------------------------------------------------------------------------
// Helpers to create mock fetch responses
// ---------------------------------------------------------------------------

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Build a ReadableStream of NDJSON lines where each line is an Ollama
 * /api/chat chunk. Splits contentChunks across individual stream chunks.
 */
function makeNDJSONStreamResponse(
  contentChunks: string[],
  model = 'llama3.2',
  status = 200,
): Response {
  const lines = contentChunks.map((content, i) => {
    const done = i === contentChunks.length - 1;
    return JSON.stringify({
      model,
      created_at: new Date().toISOString(),
      message: { role: 'assistant', content },
      done,
      done_reason: done ? 'stop' : undefined,
    });
  });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line + '\n'));
      }
      controller.close();
    },
  });

  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'application/x-ndjson' },
  });
}

// ---------------------------------------------------------------------------
// assignTestCaseIds — pure function, no mocking needed
// ---------------------------------------------------------------------------

describe('assignTestCaseIds', () => {
  it('assigns 3-digit zero-padded IDs starting at 1', () => {
    const raws = [{ title: 'Login' }, { title: 'Logout' }];
    const result = assignTestCaseIds(raws, 'PROJ');
    expect(result[0].id).toBe('PROJ-TC-001');
    expect(result[1].id).toBe('PROJ-TC-002');
  });

  it('uses 4-digit padding when sequence index reaches 1000', () => {
    const raws = [{ title: 'Big test' }];
    const result = assignTestCaseIds(raws, 'APP', 1000);
    expect(result[0].id).toBe('APP-TC-1000');
  });

  it('respects startIndex for continuation', () => {
    const raws = [{ title: 'Third' }];
    const result = assignTestCaseIds(raws, 'X', 3);
    expect(result[0].id).toBe('X-TC-003');
  });

  it('normalises unknown priority to Medium', () => {
    const raws = [{ title: 'T', priority: 'extreme' }];
    const result = assignTestCaseIds(raws, 'P');
    expect(result[0].priority).toBe('Medium');
  });

  it('preserves valid priorities case-insensitively', () => {
    const cases: Array<[string, string]> = [
      ['critical', 'Critical'],
      ['HIGH', 'High'],
      ['Low', 'Low'],
      ['medium', 'Medium'],
    ];
    for (const [input, expected] of cases) {
      const result = assignTestCaseIds([{ title: 'T', priority: input }], 'P');
      expect(result[0].priority).toBe(expected);
    }
  });

  it('fills missing step numbers sequentially', () => {
    const raws = [
      {
        title: 'Steps test',
        steps: [{ action: 'Click', expectedResult: 'Opens' }],
      },
    ];
    const result = assignTestCaseIds(raws, 'P');
    expect(result[0].steps[0].stepNumber).toBe(1);
  });

  it('produces the same result when called twice with the same input', () => {
    const raws = [{ title: 'A' }, { title: 'B' }, { title: 'C' }];
    const first = assignTestCaseIds(raws, 'STABLE');
    const second = assignTestCaseIds(raws, 'STABLE');
    expect(first.map((tc) => tc.id)).toEqual(second.map((tc) => tc.id));
  });
});

// ---------------------------------------------------------------------------
// OllamaClient
// ---------------------------------------------------------------------------

describe('OllamaClient', () => {
  let client: OllamaClient;
  const mockFetch = vi.fn<typeof fetch>();

  beforeEach(() => {
    client = new OllamaClient({ endpoint: 'http://localhost:11434', model: 'llama3.2' });
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // -------------------------------------------------------------------------
  // checkHealth
  // -------------------------------------------------------------------------

  describe('checkHealth()', () => {
    it('returns reachable=true and model names on 200', async () => {
      mockFetch.mockResolvedValueOnce(
        makeJsonResponse({ models: [{ name: 'llama3.2' }, { name: 'codellama' }] }),
      );

      const result = await client.checkHealth();

      expect(result.reachable).toBe(true);
      expect(result.models).toEqual(['llama3.2', 'codellama']);
    });

    it('returns reachable=false when fetch throws (network error)', async () => {
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const result = await client.checkHealth();

      expect(result.reachable).toBe(false);
      expect(result.models).toEqual([]);
    });

    it('returns reachable=false on non-200 response', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'not found' }, 404));

      const result = await client.checkHealth();

      expect(result.reachable).toBe(false);
      expect(result.models).toEqual([]);
    });

    it('handles empty models list gracefully', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ models: [] }));

      const result = await client.checkHealth();

      expect(result.reachable).toBe(true);
      expect(result.models).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // generateTestCases
  // -------------------------------------------------------------------------

  describe('generateTestCases()', () => {
    const ctx: TestGenContext = {
      applicationUrl: 'https://app.example.com',
      requirementsSource: 'https://docs.example.com/req',
      projectKey: 'DEMO',
      existingTestCaseCount: 0,
    };

    it('yields TestCase objects parsed from streamed JSON array', async () => {
      const rawCases = [
        {
          title: 'Valid login',
          preconditions: ['User is registered'],
          testData: { username: 'alice', password: 'secret' },
          steps: [{ stepNumber: 1, action: 'Open login page', expectedResult: 'Login form shown' }],
          expectedResults: 'User is redirected to home',
          priority: 'Critical',
          requirementRef: 'REQ-1.1',
        },
        {
          title: 'Invalid password',
          preconditions: [],
          testData: {},
          steps: [{ stepNumber: 1, action: 'Enter wrong password', expectedResult: 'Error shown' }],
          expectedResults: 'Error message displayed',
          priority: 'High',
          requirementRef: 'REQ-1.2',
        },
      ];

      // Stream the JSON array across two chunks to test partial-chunk handling
      const json = JSON.stringify(rawCases);
      const mid = Math.floor(json.length / 2);
      mockFetch.mockResolvedValueOnce(
        makeNDJSONStreamResponse([json.slice(0, mid), json.slice(mid)]),
      );

      const results = [];
      for await (const tc of client.generateTestCases(ctx)) {
        results.push(tc);
      }

      expect(results).toHaveLength(2);
      expect(results[0].id).toBe('DEMO-TC-001');
      expect(results[0].title).toBe('Valid login');
      expect(results[0].priority).toBe('Critical');
      expect(results[1].id).toBe('DEMO-TC-002');
      expect(results[1].priority).toBe('High');
    });

    it('respects existingTestCaseCount when assigning IDs', async () => {
      const ctxWithExisting: TestGenContext = { ...ctx, existingTestCaseCount: 5 };
      const raw = [{ title: 'Sixth test', priority: 'Low', requirementRef: 'REQ-2' }];

      mockFetch.mockResolvedValueOnce(makeNDJSONStreamResponse([JSON.stringify(raw)]));

      const results = [];
      for await (const tc of client.generateTestCases(ctxWithExisting)) {
        results.push(tc);
      }

      expect(results[0].id).toBe('DEMO-TC-006');
    });

    it('throws when the model returns non-JSON', async () => {
      mockFetch.mockResolvedValueOnce(
        makeNDJSONStreamResponse(['Sure! Here are your test cases: ...']),
      );

      await expect(async () => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        for await (const _ of client.generateTestCases(ctx)) { /* drain */ }
      }).rejects.toThrow('could not parse model response as JSON array');
    });

    it('throws when the model returns a JSON object instead of array', async () => {
      mockFetch.mockResolvedValueOnce(makeNDJSONStreamResponse(['{"title": "oops"}']));

      await expect(async () => {
        for await (const _ of client.generateTestCases(ctx)) { /* drain */ }
      }).rejects.toThrow('could not parse model response as JSON array');
    });

    it('throws on network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      await expect(async () => {
        for await (const _ of client.generateTestCases(ctx)) { /* drain */ }
      }).rejects.toThrow('failed to connect');
    });

    it('throws on non-200 Ollama response', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'model not found' }, 404));

      await expect(async () => {
        for await (const _ of client.generateTestCases(ctx)) { /* drain */ }
      }).rejects.toThrow('404');
    });
  });

  // -------------------------------------------------------------------------
  // generateCode
  // -------------------------------------------------------------------------

  describe('generateCode()', () => {
    it('yields content chunks as they arrive from the stream', async () => {
      mockFetch.mockResolvedValueOnce(
        makeNDJSONStreamResponse(['import { test }', ' from "@playwright/test";\n', 'test("x", () => {});']),
      );

      const chunks: string[] = [];
      for await (const chunk of client.generateCode('Write a Playwright test', 'codellama')) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([
        'import { test }',
        ' from "@playwright/test";\n',
        'test("x", () => {});',
      ]);
    });

    it('uses the default model when none is specified', async () => {
      mockFetch.mockResolvedValueOnce(makeNDJSONStreamResponse(['code chunk']));

      // Consume the generator
      for await (const _ of client.generateCode('prompt')) { /* drain */ }

      const calledBody = JSON.parse(mockFetch.mock.calls[0][1]?.body as string);
      expect(calledBody.model).toBe('llama3.2');
    });

    it('uses the specified model when provided', async () => {
      mockFetch.mockResolvedValueOnce(makeNDJSONStreamResponse(['chunk']));

      for await (const _ of client.generateCode('prompt', 'mistral')) { /* drain */ }

      const calledBody = JSON.parse(mockFetch.mock.calls[0][1]?.body as string);
      expect(calledBody.model).toBe('mistral');
    });

    it('throws on network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('timeout'));

      await expect(async () => {
        for await (const _ of client.generateCode('p')) { /* drain */ }
      }).rejects.toThrow('failed to connect');
    });

    it('throws on non-200 response', async () => {
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ error: 'server error' }, 500));

      await expect(async () => {
        for await (const _ of client.generateCode('p')) { /* drain */ }
      }).rejects.toThrow('500');
    });
  });

  // -------------------------------------------------------------------------
  // Endpoint normalisation
  // -------------------------------------------------------------------------

  describe('endpoint normalisation', () => {
    it('strips a trailing slash from the endpoint before making requests', async () => {
      const trailingClient = new OllamaClient({
        endpoint: 'http://localhost:11434/',
        model: 'llama3.2',
      });
      vi.stubGlobal('fetch', mockFetch);
      mockFetch.mockResolvedValueOnce(makeJsonResponse({ models: [] }));

      await trailingClient.checkHealth();

      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:11434/api/tags');
    });
  });
});
