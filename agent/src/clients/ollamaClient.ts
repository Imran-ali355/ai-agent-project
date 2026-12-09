/**
 * OllamaClient
 *
 * Wraps the Ollama REST API (http://localhost:11434 by default) using native
 * fetch (Node 18+). Implements health checking and streaming NDJSON-based
 * generation for both test cases and code.
 *
 * Requirements: 11.1, 11.2, 11.3
 */

import type { TestCase, TestStep, Priority, IOllamaClient, TestGenContext } from '../types/index.js';

// ---------------------------------------------------------------------------
// Internal shapes returned by the Ollama /api/chat endpoint
// ---------------------------------------------------------------------------

interface OllamaTagsResponse {
  models: Array<{ name: string; [key: string]: unknown }>;
}

interface OllamaChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface OllamaChatChunk {
  model: string;
  created_at: string;
  message: OllamaChatMessage;
  done: boolean;
  done_reason?: string;
}

// ---------------------------------------------------------------------------
// Constructor options
// ---------------------------------------------------------------------------

export interface OllamaClientOptions {
  endpoint: string;  // e.g. "http://localhost:11434"
  model: string;     // e.g. "llama3.2"
}

// ---------------------------------------------------------------------------
// Raw test-case shape that the model returns before we assign IDs
// ---------------------------------------------------------------------------

interface RawTestCase {
  title?: string;
  preconditions?: string[];
  testData?: Record<string, string>;
  steps?: Array<{ stepNumber?: number; action?: string; expectedResult?: string }>;
  expectedResults?: string;
  priority?: string;
  requirementRef?: string;
}

// ---------------------------------------------------------------------------
// Helper: assign deterministic IDs to an array of raw test cases
// ---------------------------------------------------------------------------

/**
 * Assign IDs using the scheme `{projectKey}-TC-{NNN}`.
 * Zero-padded to 3 digits; switches to 4 digits when count >= 1000.
 *
 * Requirements: 2.4 — deterministic ID assignment
 */
export function assignTestCaseIds(
  raws: RawTestCase[],
  projectKey: string,
  startIndex = 1,
): TestCase[] {
  return raws.map((raw, i) => {
    const seq = startIndex + i;
    const padWidth = seq >= 1000 ? 4 : 3;
    const id = `${projectKey}-TC-${String(seq).padStart(padWidth, '0')}`;

    const steps: TestStep[] = (raw.steps ?? []).map((s, si) => ({
      stepNumber: s.stepNumber ?? si + 1,
      action: s.action ?? '',
      expectedResult: s.expectedResult ?? '',
    }));

    const priority = normalizedPriority(raw.priority);

    return {
      id,
      title: raw.title ?? `Test Case ${seq}`,
      preconditions: raw.preconditions ?? [],
      testData: raw.testData ?? {},
      steps,
      expectedResults: raw.expectedResults ?? '',
      priority,
      requirementRef: raw.requirementRef ?? '',
    } satisfies TestCase;
  });
}

function normalizedPriority(raw?: string): Priority {
  const map: Record<string, Priority> = {
    critical: 'Critical',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  };
  return map[(raw ?? '').toLowerCase()] ?? 'Medium';
}

// ---------------------------------------------------------------------------
// System prompt for test case generation
// ---------------------------------------------------------------------------

function buildTestCaseSystemPrompt(): string {
  return `You are an expert QA engineer. When asked to generate test cases you MUST respond
with a valid JSON array and nothing else — no markdown fences, no commentary, no explanation.

Each element of the array must be a JSON object with exactly these fields:
{
  "title": string,
  "preconditions": string[],
  "testData": Record<string, string>,
  "steps": [{ "stepNumber": number, "action": string, "expectedResult": string }],
  "expectedResults": string,
  "priority": "Critical" | "High" | "Medium" | "Low",
  "requirementRef": string
}

Cover: positive paths, negative paths, edge cases, boundary values, and equivalence partitions.
Return only the JSON array — absolutely no other text.`;
}

function buildTestCaseUserPrompt(context: TestGenContext): string {
  return `Generate comprehensive test cases for the following project.

Application URL: ${context.applicationUrl}
Requirements source: ${context.requirementsSource}
Project key: ${context.projectKey}

Return a JSON array of test case objects following the schema you were given.`;
}

// ---------------------------------------------------------------------------
// OllamaClient
// ---------------------------------------------------------------------------

export class OllamaClient implements IOllamaClient {
  private readonly endpoint: string;
  private readonly defaultModel: string;

  constructor(options: OllamaClientOptions) {
    // Strip trailing slash so URL construction is consistent
    this.endpoint = options.endpoint.replace(/\/$/, '');
    this.defaultModel = options.model;
  }

  // -------------------------------------------------------------------------
  // checkHealth
  // -------------------------------------------------------------------------

  /**
   * GET /api/tags — returns reachability and the list of locally available
   * model names.
   *
   * Requirements: 11.2
   */
  async checkHealth(): Promise<{ reachable: boolean; models: string[] }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);

    try {
      const res = await fetch(`${this.endpoint}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });

      if (!res.ok) {
        return { reachable: false, models: [] };
      }

      const body = (await res.json()) as OllamaTagsResponse;
      const models = (body.models ?? []).map((m) => m.name).filter(Boolean);
      return { reachable: true, models };
    } catch {
      return { reachable: false, models: [] };
    } finally {
      clearTimeout(timeout);
    }
  }

  // -------------------------------------------------------------------------
  // generateTestCases
  // -------------------------------------------------------------------------

  /**
   * POST /api/chat with stream: true.
   *
   * Streams NDJSON chunks, accumulates the full assistant message, parses it
   * as a JSON array of test-case objects, assigns IDs, then yields each
   * TestCase in order.
   *
   * Requirements: 11.3
   */
  async *generateTestCases(context: TestGenContext): AsyncGenerator<TestCase> {
    const controller = new AbortController();

    const messages: OllamaChatMessage[] = [
      { role: 'system', content: buildTestCaseSystemPrompt() },
      { role: 'user', content: buildTestCaseUserPrompt(context) },
    ];

    const body = JSON.stringify({
      model: this.defaultModel,
      messages,
      stream: true,
    });

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      throw new Error(
        `OllamaClient.generateTestCases: failed to connect to ${this.endpoint}: ${String(err)}`,
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `OllamaClient.generateTestCases: Ollama returned ${response.status}: ${text}`,
      );
    }

    const fullContent = await this.collectStream(response, controller);

    // Parse the accumulated response as a JSON array.
    let raws: RawTestCase[];
    try {
      const parsed: unknown = JSON.parse(fullContent.trim());
      if (!Array.isArray(parsed)) {
        throw new TypeError('Expected a JSON array');
      }
      raws = parsed as RawTestCase[];
    } catch (err) {
      throw new Error(
        `OllamaClient.generateTestCases: could not parse model response as JSON array. ` +
          `Parse error: ${String(err)}. Raw content (first 500 chars): ${fullContent.slice(0, 500)}`,
      );
    }

    const startIndex = (context.existingTestCaseCount ?? 0) + 1;
    const testCases = assignTestCaseIds(raws, context.projectKey, startIndex);

    for (const tc of testCases) {
      yield tc;
    }
  }

  // -------------------------------------------------------------------------
  // generateCode
  // -------------------------------------------------------------------------

  /**
   * POST /api/chat with stream: true.
   *
   * Yields each `message.content` chunk from the NDJSON stream as it arrives,
   * allowing the caller to relay partial output to the dashboard in real time.
   *
   * Requirements: 11.3
   */
  async *generateCode(prompt: string, model?: string): AsyncGenerator<string> {
    const controller = new AbortController();
    const chosenModel = model ?? this.defaultModel;

    const messages: OllamaChatMessage[] = [
      { role: 'user', content: prompt },
    ];

    const body = JSON.stringify({
      model: chosenModel,
      messages,
      stream: true,
    });

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      throw new Error(
        `OllamaClient.generateCode: failed to connect to ${this.endpoint}: ${String(err)}`,
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `OllamaClient.generateCode: Ollama returned ${response.status}: ${text}`,
      );
    }

    if (!response.body) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        // Keep the last (potentially incomplete) line in the buffer
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let chunk: OllamaChatChunk;
          try {
            chunk = JSON.parse(trimmed) as OllamaChatChunk;
          } catch {
            // Skip malformed lines
            continue;
          }

          const content = chunk.message?.content;
          if (content) {
            yield content;
          }

          if (chunk.done) {
            return;
          }
        }
      }

      // Flush any remaining buffer content
      if (buffer.trim()) {
        try {
          const chunk = JSON.parse(buffer.trim()) as OllamaChatChunk;
          const content = chunk.message?.content;
          if (content) yield content;
        } catch {
          // ignore incomplete final chunk
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Reads an NDJSON stream to completion, accumulates all `message.content`
   * chunks, and returns the full concatenated string.
   *
   * Also aborts the request on the controller when done so resources are freed.
   */
  private async collectStream(
    response: Response,
    controller: AbortController,
  ): Promise<string> {
    if (!response.body) return '';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          let chunk: OllamaChatChunk;
          try {
            chunk = JSON.parse(trimmed) as OllamaChatChunk;
          } catch {
            continue;
          }

          const content = chunk.message?.content;
          if (content) {
            accumulated += content;
          }

          if (chunk.done) {
            // Drain remaining buffer flush
            break;
          }
        }
      }

      // Flush buffer
      if (buffer.trim()) {
        try {
          const chunk = JSON.parse(buffer.trim()) as OllamaChatChunk;
          if (chunk.message?.content) accumulated += chunk.message.content;
        } catch {
          // ignore
        }
      }
    } finally {
      reader.releaseLock();
      controller.abort();
    }

    return accumulated;
  }
}
