/**
 * Unit tests for ConfigCollector (agent/src/workflow/configCollection.ts)
 *
 * Tests verify:
 *   - Field sequence and question emission
 *   - Credential fields stored in CredentialStore, never in ProjectConfig
 *   - Non-credential fields persisted to project-config.json via StateStore
 *   - Validation rejection re-emits the question with isRetry=true
 *   - init() loads existing config and skips already-answered fields
 *   - isComplete() returns true only after all fields answered
 *   - config_complete event fires with the final ProjectConfig
 *
 * Requirements: 1.1, 1.2, 1.4, 1.5
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ConfigCollector,
  CONFIG_FIELDS,
} from './configCollection.js';
import type { QuestionEvent, AnswerAcceptedEvent, ConfigCompleteEvent } from './configCollection.js';
import type { ConfigField, ProjectConfig } from '../types/index.js';

// ---------------------------------------------------------------------------
// Helper factories for mock StateStore and CredentialStore
// ---------------------------------------------------------------------------

function makeMockStateStore(existingConfig: ProjectConfig | null = null) {
  return {
    readProjectConfig: vi.fn().mockResolvedValue(existingConfig),
    writeProjectConfig: vi.fn().mockResolvedValue(undefined),
  };
}

function makeMockCredentialStore(existingCredentials: Record<string, string> = {}) {
  const store: Record<string, string> = { ...existingCredentials };
  return {
    set: vi.fn().mockImplementation(async (_service: string, account: string, password: string) => {
      store[account] = password;
    }),
    get: vi.fn().mockImplementation(async (_service: string, account: string) => {
      return store[account] ?? null;
    }),
    scan: vi.fn().mockImplementation((text: string) => text),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** All fields in required order (matches the exported constant). */
const ALL_FIELDS_IN_ORDER: ConfigField[] = CONFIG_FIELDS
  .slice()
  .sort((a, b) => a.order - b.order)
  .map((f) => f.name);

/** Set of credential fields. */
const CREDENTIAL_FIELD_NAMES: Set<ConfigField> = new Set(
  CONFIG_FIELDS.filter((f) => f.type === 'credential').map((f) => f.name),
);

/** Valid sample answers for each field. */
const VALID_ANSWERS: Record<ConfigField, string> = {
  applicationUrl: 'https://staging.myapp.com',
  requirementsSource: 'https://docs.example.com/reqs',
  jiraProjectKey: 'MYAPP',
  jiraBaseUrl: 'https://myorg.atlassian.net',
  jiraApiToken: 'secret-jira-token',
  jiraUserEmail: 'qa@example.com',
  githubRepositoryUrl: 'https://github.com/org/repo',
  githubTargetBranch: 'main',
  githubPat: 'ghp_secret123456789012345678901234567',
  jenkinsBaseUrl: 'http://localhost:8080',
  jenkinsApiToken: 'jenkins-secret-token',
  jenkinsUser: 'admin',
  ollamaEndpoint: 'http://localhost:11434',
  ollamaModel: 'llama3.2',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CONFIG_FIELDS constant', () => {
  it('contains all 14 expected fields', () => {
    expect(CONFIG_FIELDS).toHaveLength(14);
  });

  it('has unique order values', () => {
    const orders = CONFIG_FIELDS.map((f) => f.order);
    const unique = new Set(orders);
    expect(unique.size).toBe(CONFIG_FIELDS.length);
  });

  it('has unique field names', () => {
    const names = CONFIG_FIELDS.map((f) => f.name);
    const unique = new Set(names);
    expect(unique.size).toBe(CONFIG_FIELDS.length);
  });

  it('marks credential fields correctly', () => {
    const credFields = CONFIG_FIELDS.filter((f) => f.type === 'credential').map((f) => f.name);
    expect(credFields).toContain('jiraApiToken');
    expect(credFields).toContain('jiraUserEmail');
    expect(credFields).toContain('githubPat');
    expect(credFields).toContain('jenkinsApiToken');
    expect(credFields).toContain('jenkinsUser');
    // Non-credential fields must NOT appear
    expect(credFields).not.toContain('applicationUrl');
    expect(credFields).not.toContain('ollamaModel');
  });
});

describe('ConfigCollector', () => {
  let stateStore: ReturnType<typeof makeMockStateStore>;
  let credentialStore: ReturnType<typeof makeMockCredentialStore>;
  let collector: ConfigCollector;

  beforeEach(() => {
    stateStore = makeMockStateStore();
    credentialStore = makeMockCredentialStore();
    // Cast to satisfy constructor parameter types
    collector = new ConfigCollector(
      stateStore as unknown as import('../state/StateStore.js').StateStore,
      credentialStore as unknown as import('../credentialStore.js').CredentialStore,
    );
  });

  // ---- init ----------------------------------------------------------------

  describe('init()', () => {
    it('requires init before getNextQuestion', async () => {
      expect(() => collector.getNextQuestion()).toThrow(/init/i);
    });

    it('requires init before submitAnswer', async () => {
      await expect(
        collector.submitAnswer('applicationUrl', 'https://example.com'),
      ).rejects.toThrow(/init/i);
    });

    it('requires init before isComplete', () => {
      expect(() => collector.isComplete()).toThrow(/init/i);
    });

    it('succeeds on a fresh state store with no existing config', async () => {
      await expect(collector.init()).resolves.not.toThrow();
    });

    it('seeds answered fields from existing project-config.json', async () => {
      const existingConfig: ProjectConfig = {
        schemaVersion: 1,
        projectKey: 'MYAPP',
        applicationUrl: 'https://staging.myapp.com',
        requirementsSource: 'https://reqs.example.com',
        jiraProjectKey: 'MYAPP',
        jiraBaseUrl: 'https://myorg.atlassian.net',
        githubRepositoryUrl: 'https://github.com/org/repo',
        githubTargetBranch: 'main',
        jenkinsBaseUrl: 'http://localhost:8080',
        ollamaEndpoint: 'http://localhost:11434',
        ollamaModel: 'llama3.2',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      stateStore = makeMockStateStore(existingConfig);
      collector = new ConfigCollector(
        stateStore as unknown as import('../state/StateStore.js').StateStore,
        credentialStore as unknown as import('../credentialStore.js').CredentialStore,
      );
      await collector.init();

      // All non-credential fields should be marked answered.
      expect(collector.isFieldAnswered('applicationUrl')).toBe(true);
      expect(collector.isFieldAnswered('jiraBaseUrl')).toBe(true);
      expect(collector.isFieldAnswered('ollamaModel')).toBe(true);
    });

    it('seeds answered credential fields from CredentialStore', async () => {
      credentialStore = makeMockCredentialStore({
        jiraApiToken: 'stored-token',
        jiraUserEmail: 'qa@example.com',
      });
      collector = new ConfigCollector(
        stateStore as unknown as import('../state/StateStore.js').StateStore,
        credentialStore as unknown as import('../credentialStore.js').CredentialStore,
      );
      await collector.init();

      expect(collector.isFieldAnswered('jiraApiToken')).toBe(true);
      expect(collector.isFieldAnswered('jiraUserEmail')).toBe(true);
      // A credential NOT in the store should remain unanswered.
      expect(collector.isFieldAnswered('githubPat')).toBe(false);
    });

    it('skips re-asking config questions already in project-config.json (Req 1.5)', async () => {
      const existingConfig: ProjectConfig = {
        schemaVersion: 1,
        projectKey: 'MYAPP',
        applicationUrl: 'https://staging.myapp.com',
        requirementsSource: 'https://reqs.example.com',
        jiraProjectKey: 'MYAPP',
        jiraBaseUrl: 'https://myorg.atlassian.net',
        githubRepositoryUrl: 'https://github.com/org/repo',
        githubTargetBranch: 'main',
        jenkinsBaseUrl: 'http://localhost:8080',
        ollamaEndpoint: 'http://localhost:11434',
        ollamaModel: 'llama3.2',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      };
      stateStore = makeMockStateStore(existingConfig);
      collector = new ConfigCollector(
        stateStore as unknown as import('../state/StateStore.js').StateStore,
        credentialStore as unknown as import('../credentialStore.js').CredentialStore,
      );
      await collector.init();

      // The first unanswered field should be a credential field (non-credentials are all answered).
      const next = collector.getNextQuestion();
      expect(next).not.toBeNull();
      expect(CREDENTIAL_FIELD_NAMES.has(next!.name)).toBe(true);
    });
  });

  // ---- getNextQuestion -----------------------------------------------------

  describe('getNextQuestion()', () => {
    beforeEach(async () => {
      await collector.init();
    });

    it('returns the first field (applicationUrl) when no answers exist', () => {
      const next = collector.getNextQuestion();
      expect(next).not.toBeNull();
      expect(next!.name).toBe('applicationUrl');
    });

    it('emits a question event with the correct field name', () => {
      const events: QuestionEvent[] = [];
      collector.on('question', (e: QuestionEvent) => events.push(e));

      collector.getNextQuestion();

      expect(events).toHaveLength(1);
      expect(events[0].field).toBe('applicationUrl');
      expect(events[0].isRetry).toBe(false);
      expect(events[0].prompt).toBeTruthy();
    });

    it('returns null when all fields are answered', async () => {
      // Answer every field.
      for (const field of ALL_FIELDS_IN_ORDER) {
        await collector.submitAnswer(field, VALID_ANSWERS[field]);
      }
      const next = collector.getNextQuestion();
      expect(next).toBeNull();
    });

    it('returns fields in ascending order sequence', async () => {
      await collector.init();
      const sequence: ConfigField[] = [];

      for (let i = 0; i < ALL_FIELDS_IN_ORDER.length; i++) {
        const next = collector.getNextQuestion();
        if (!next) break;
        sequence.push(next.name);
        await collector.submitAnswer(next.name, VALID_ANSWERS[next.name]);
      }

      expect(sequence).toEqual(ALL_FIELDS_IN_ORDER);
    });
  });

  // ---- submitAnswer --------------------------------------------------------

  describe('submitAnswer()', () => {
    beforeEach(async () => {
      await collector.init();
    });

    it('returns valid=true for a correct URL answer', async () => {
      const result = await collector.submitAnswer('applicationUrl', 'https://example.com');
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('returns valid=false with an error message for an invalid URL', async () => {
      const result = await collector.submitAnswer('applicationUrl', 'not-a-url');
      expect(result.valid).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('emits a retry question event when validation fails', async () => {
      const events: QuestionEvent[] = [];
      collector.on('question', (e: QuestionEvent) => events.push(e));

      await collector.submitAnswer('applicationUrl', 'bad-url');

      expect(events).toHaveLength(1);
      expect(events[0].isRetry).toBe(true);
      expect(events[0].field).toBe('applicationUrl');
      expect(events[0].previousError).toBeTruthy();
    });

    it('does NOT mark the field answered after a validation failure', async () => {
      await collector.submitAnswer('applicationUrl', 'bad-url');
      expect(collector.isFieldAnswered('applicationUrl')).toBe(false);
    });

    it('marks the field answered after a valid answer', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      expect(collector.isFieldAnswered('applicationUrl')).toBe(true);
    });

    it('writes non-credential field to StateStore (Req 1.4)', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      expect(stateStore.writeProjectConfig).toHaveBeenCalledOnce();
      const written: ProjectConfig = stateStore.writeProjectConfig.mock.calls[0][0];
      expect(written.applicationUrl).toBe('https://example.com');
    });

    it('does NOT write credential field to StateStore (Req 1.2)', async () => {
      // Answer all non-credential fields first so we reach the credential question.
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');

      stateStore.writeProjectConfig.mockClear();

      // Now submit the first credential field.
      await collector.submitAnswer('jiraApiToken', 'super-secret-token');

      expect(stateStore.writeProjectConfig).not.toHaveBeenCalled();
    });

    it('stores credential field in CredentialStore (Req 1.2)', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');
      await collector.submitAnswer('jiraApiToken', 'super-secret-token');

      expect(credentialStore.set).toHaveBeenCalledWith(
        'qa-automation-agent',
        'jiraApiToken',
        'super-secret-token',
      );
    });

    it('credential value is never present in the written ProjectConfig (Req 1.2)', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');
      await collector.submitAnswer('jiraApiToken', 'SHOULD_NOT_APPEAR_IN_CONFIG');

      // Inspect every writeProjectConfig call.
      for (const call of stateStore.writeProjectConfig.mock.calls) {
        const written = JSON.stringify(call[0]);
        expect(written).not.toContain('SHOULD_NOT_APPEAR_IN_CONFIG');
      }
    });

    it('emits answer_accepted with isCredential=false for a non-credential field', async () => {
      const events: AnswerAcceptedEvent[] = [];
      collector.on('answer_accepted', (e: AnswerAcceptedEvent) => events.push(e));

      await collector.submitAnswer('applicationUrl', 'https://example.com');

      expect(events).toHaveLength(1);
      expect(events[0].field).toBe('applicationUrl');
      expect(events[0].isCredential).toBe(false);
    });

    it('emits answer_accepted with isCredential=true for a credential field', async () => {
      // Get to the first credential field.
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');

      const events: AnswerAcceptedEvent[] = [];
      collector.on('answer_accepted', (e: AnswerAcceptedEvent) => events.push(e));

      await collector.submitAnswer('jiraApiToken', 'token-value');

      expect(events).toHaveLength(1);
      expect(events[0].field).toBe('jiraApiToken');
      expect(events[0].isCredential).toBe(true);
    });

    it('trims whitespace from values before storing', async () => {
      await collector.submitAnswer('applicationUrl', '  https://example.com  ');
      const written: ProjectConfig = stateStore.writeProjectConfig.mock.calls[0][0];
      expect(written.applicationUrl).toBe('https://example.com');
    });
  });

  // ---- isComplete ----------------------------------------------------------

  describe('isComplete()', () => {
    beforeEach(async () => {
      await collector.init();
    });

    it('returns false when no fields have been answered', () => {
      expect(collector.isComplete()).toBe(false);
    });

    it('returns false when only some fields have been answered', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      expect(collector.isComplete()).toBe(false);
    });

    it('returns true when all fields have been answered', async () => {
      for (const field of ALL_FIELDS_IN_ORDER) {
        await collector.submitAnswer(field, VALID_ANSWERS[field]);
      }
      expect(collector.isComplete()).toBe(true);
    });
  });

  // ---- config_complete event -----------------------------------------------

  describe("'config_complete' event", () => {
    beforeEach(async () => {
      await collector.init();
    });

    it('fires after the last field is answered', async () => {
      // Prime the mock to return a valid config once writing is done.
      stateStore.writeProjectConfig.mockImplementation(async (config: ProjectConfig) => {
        stateStore.readProjectConfig.mockResolvedValue(config);
      });

      const events: ConfigCompleteEvent[] = [];
      collector.on('config_complete', (e: ConfigCompleteEvent) => events.push(e));

      for (const field of ALL_FIELDS_IN_ORDER) {
        await collector.submitAnswer(field, VALID_ANSWERS[field]);
      }

      expect(events).toHaveLength(1);
      expect(events[0].projectConfig).toBeDefined();
    });

    it('does NOT fire before all fields are answered', async () => {
      const events: ConfigCompleteEvent[] = [];
      collector.on('config_complete', (e: ConfigCompleteEvent) => events.push(e));

      // Answer only the first field.
      await collector.submitAnswer('applicationUrl', 'https://example.com');

      expect(events).toHaveLength(0);
    });
  });

  // ---- getAnsweredNonCredentialFields --------------------------------------

  describe('getAnsweredNonCredentialFields()', () => {
    beforeEach(async () => {
      await collector.init();
    });

    it('returns empty object before any answers', () => {
      const partial = collector.getAnsweredNonCredentialFields();
      expect(Object.keys(partial).length).toBe(0);
    });

    it('returns only non-credential answered fields', async () => {
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');
      // Now a credential field — should NOT appear in the partial.
      await collector.submitAnswer('jiraApiToken', 'token-value');

      const partial = collector.getAnsweredNonCredentialFields() as Record<string, string>;
      expect(partial['applicationUrl']).toBe('https://example.com');
      expect(partial['requirementsSource']).toBe('https://reqs.example.com');
      expect(partial['jiraBaseUrl']).toBe('https://myorg.atlassian.net');
      // Credential values must never appear here.
      expect(JSON.stringify(partial)).not.toContain('token-value');
    });
  });

  // ---- Requirement 1.1 — question sequence ---------------------------------

  describe('Required question sequence (Req 1.1)', () => {
    it('asks applicationUrl before requirementsSource', async () => {
      await collector.init();
      const first = collector.getNextQuestion();
      expect(first!.name).toBe('applicationUrl');
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      const second = collector.getNextQuestion();
      expect(second!.name).toBe('requirementsSource');
    });

    it('asks credential fields (jiraApiToken, jiraUserEmail) after non-credential jira fields', async () => {
      await collector.init();
      await collector.submitAnswer('applicationUrl', 'https://example.com');
      await collector.submitAnswer('requirementsSource', 'https://reqs.example.com');
      await collector.submitAnswer('jiraProjectKey', 'MYAPP');
      await collector.submitAnswer('jiraBaseUrl', 'https://myorg.atlassian.net');

      const nextField = collector.getNextQuestion();
      expect(nextField!.name).toBe('jiraApiToken');
    });
  });
});
