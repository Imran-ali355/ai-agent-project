/**
 * configCollection.ts — CONFIG phase logic for the Workflow Engine.
 *
 * Responsibilities:
 *   1. On construction, load any existing project-config.json and mark
 *      already-answered (non-credential) fields as complete.
 *   2. `getNextQuestion()` — returns the next unanswered field's question
 *      descriptor in the required sequence, or `null` when all fields are done.
 *   3. `submitAnswer(field, value)` — validates the answer, stores it
 *      (credential fields → CredentialStore; non-credential fields →
 *      project-config.json via StateStore), emits a typed 'question' event.
 *   4. `isComplete()` — returns true when every field has been answered.
 *
 * Credential fields are NEVER written to project-config.json.
 *
 * Requirements: 1.1, 1.2, 1.4, 1.5
 */

import EventEmitter from 'events';
import type { ConfigField, ProjectConfig, ValidationResult } from '../types/index.js';
import { validateConfigField } from '../validators/configValidators.js';
import type { StateStore } from '../state/StateStore.js';
import type { CredentialStore } from '../credentialStore.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Service name used for all credentials stored via the CredentialStore. */
const CREDENTIAL_SERVICE = 'qa-automation-agent';

// ---------------------------------------------------------------------------
// Config field metadata
// ---------------------------------------------------------------------------

/** The input type governs both validation and storage destination. */
export type FieldType = 'url' | 'text' | 'projectKey' | 'credential';

/** Metadata for a single configuration field. */
export interface ConfigFieldMeta {
  /** The ConfigField key; maps directly to ProjectConfig properties and CredentialStore account names. */
  name: ConfigField;
  /** The question displayed to the user in the dashboard / CLI. */
  prompt: string;
  /** Governs validation and whether the value goes to the config file or CredentialStore. */
  type: FieldType;
  /**
   * 1-based position in the required question sequence (Requirements 1.1).
   * Lower numbers are asked first.
   */
  order: number;
}

/**
 * Ordered list of all config fields in the required question sequence.
 * Credential fields (type === 'credential') are stored exclusively in the
 * CredentialStore and are NEVER written to project-config.json.
 */
export const CONFIG_FIELDS: ConfigFieldMeta[] = [
  {
    name: 'applicationUrl',
    prompt: 'What is the application URL to test? (e.g. https://staging.myapp.com)',
    type: 'url',
    order: 1,
  },
  {
    name: 'requirementsSource',
    prompt: 'Where are the requirements? Provide a URL or local file path.',
    type: 'text',
    order: 2,
  },
  {
    name: 'jiraProjectKey',
    prompt:
      'What is the Jira project key? (uppercase letters and digits only, e.g. MYAPP)',
    type: 'projectKey',
    order: 3,
  },
  {
    name: 'jiraBaseUrl',
    prompt: 'What is the Jira base URL? (e.g. https://myorg.atlassian.net)',
    type: 'url',
    order: 4,
  },
  {
    name: 'jiraApiToken',
    prompt: 'Enter your Jira API token. (This credential will be stored securely and never written to disk.)',
    type: 'credential',
    order: 5,
  },
  {
    name: 'jiraUserEmail',
    prompt: 'Enter the Jira user email associated with the API token.',
    type: 'credential',
    order: 6,
  },
  {
    name: 'githubRepositoryUrl',
    prompt: 'What is the GitHub repository URL? (e.g. https://github.com/org/repo)',
    type: 'url',
    order: 7,
  },
  {
    name: 'githubTargetBranch',
    prompt: 'What branch should automation code be pushed to? (e.g. main)',
    type: 'text',
    order: 8,
  },
  {
    name: 'githubPat',
    prompt:
      'Enter your GitHub personal access token. (This credential will be stored securely and never written to disk.)',
    type: 'credential',
    order: 9,
  },
  {
    name: 'jenkinsBaseUrl',
    prompt: 'What is the Jenkins base URL? (e.g. http://localhost:8080)',
    type: 'url',
    order: 10,
  },
  {
    name: 'jenkinsApiToken',
    prompt:
      'Enter your Jenkins API token. (This credential will be stored securely and never written to disk.)',
    type: 'credential',
    order: 11,
  },
  {
    name: 'jenkinsUser',
    prompt:
      'Enter your Jenkins username. (This credential will be stored securely and never written to disk.)',
    type: 'credential',
    order: 12,
  },
  {
    name: 'ollamaEndpoint',
    prompt: 'What is the Ollama endpoint URL? (e.g. http://localhost:11434)',
    type: 'url',
    order: 13,
  },
  {
    name: 'ollamaModel',
    prompt: 'Which Ollama model should the agent use? (e.g. llama3.2)',
    type: 'text',
    order: 14,
  },
];

/** Sorted reference list (ascending order). Computed once at module load. */
const FIELDS_IN_ORDER = [...CONFIG_FIELDS].sort((a, b) => a.order - b.order);

/** Set of field names that are credentials (never written to project-config.json). */
const CREDENTIAL_FIELDS = new Set<ConfigField>(
  CONFIG_FIELDS.filter((f) => f.type === 'credential').map((f) => f.name),
);

/** Non-credential field names that map directly to ProjectConfig properties. */
const CONFIG_FILE_FIELDS = new Set<ConfigField>(
  CONFIG_FIELDS.filter((f) => f.type !== 'credential').map((f) => f.name),
);

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/** Payload emitted with the 'question' event. */
export interface QuestionEvent {
  /** The field being asked about. */
  field: ConfigField;
  /** The human-readable prompt. */
  prompt: string;
  /** The field type (informs the UI how to render the input). */
  fieldType: FieldType;
  /**
   * Whether the previous answer was rejected.
   * `true` when re-asking after a validation failure.
   */
  isRetry: boolean;
  /** The validation error from the previous attempt, if any. */
  previousError?: string;
}

/** Payload emitted with the 'answer_accepted' event. */
export interface AnswerAcceptedEvent {
  field: ConfigField;
  /** `true` when the field was stored in CredentialStore. */
  isCredential: boolean;
}

/** Payload emitted with the 'config_complete' event. */
export interface ConfigCompleteEvent {
  /** Snapshot of non-secret project config written to disk. */
  projectConfig: ProjectConfig;
}

// ---------------------------------------------------------------------------
// ConfigCollector
// ---------------------------------------------------------------------------

/**
 * Manages the CONFIG phase of the workflow:
 * - Loads existing `project-config.json` to skip already-answered fields.
 * - Iterates through the required field sequence, emitting 'question' events.
 * - Validates each answer; re-emits on failure with the error attached.
 * - Persists non-credential answers to `project-config.json` via StateStore.
 * - Persists credential answers to CredentialStore only.
 * - Emits 'config_complete' when all fields are answered.
 *
 * EventEmitter events:
 *   'question'        — QuestionEvent  — the next field to be answered
 *   'answer_accepted' — AnswerAcceptedEvent — a valid answer was stored
 *   'config_complete' — ConfigCompleteEvent — all fields done
 */
export class ConfigCollector extends EventEmitter {
  private readonly stateStore: StateStore;
  private readonly credentialStore: CredentialStore;

  /**
   * In-memory accumulator for non-credential config values collected so far.
   * Seeded from `project-config.json` on construction.
   */
  private partial: Partial<Omit<ProjectConfig, 'schemaVersion' | 'createdAt' | 'updatedAt' | 'projectKey'>>;

  /**
   * Tracks which fields have been answered (non-credential fields seeded from
   * disk; credential fields seeded from CredentialStore checks during init).
   */
  private answered: Set<ConfigField>;

  /**
   * Whether `init()` has been called. `submitAnswer` and `getNextQuestion`
   * require initialization.
   */
  private initialized = false;

  constructor(stateStore: StateStore, credentialStore: CredentialStore) {
    super();
    this.stateStore = stateStore;
    this.credentialStore = credentialStore;
    this.partial = {};
    this.answered = new Set();
  }

  // -------------------------------------------------------------------------
  // Initialisation
  // -------------------------------------------------------------------------

  /**
   * Load existing project-config.json and mark non-credential fields that
   * are already populated as answered. Credential fields are always
   * re-collected (they are not stored in the config file, so we cannot
   * determine from disk whether they were previously set without an async
   * keychain read — a check is performed for each credential field here).
   *
   * Requirements: 1.5
   */
  async init(): Promise<void> {
    // Load existing non-credential config from StateStore.
    const existing = await this.stateStore.readProjectConfig();
    if (existing) {
      // Seed partial accumulator from every non-credential ProjectConfig field.
      for (const field of CONFIG_FILE_FIELDS) {
        // Cast to access dynamic keys; ProjectConfig fields match ConfigField names.
        const value = (existing as unknown as Record<string, string | number>)[field as string];
        if (typeof value === 'string' && value.trim() !== '') {
          (this.partial as Record<string, string>)[field as string] = value;
          this.answered.add(field);
        }
      }
    }

    // Check which credential fields are already stored in CredentialStore.
    // This avoids re-asking for credentials that are already in the keychain.
    for (const field of CREDENTIAL_FIELDS) {
      const existing = await this.credentialStore.get(CREDENTIAL_SERVICE, field);
      if (existing !== null && existing !== '') {
        this.answered.add(field);
      }
    }

    this.initialized = true;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Returns the next unanswered field's metadata, or `null` when all fields
   * have been answered. Fields are returned in `order` sequence.
   *
   * Emits a 'question' event for the returned field so subscribers can
   * display the question without an explicit separate call.
   *
   * Requirements: 1.1
   */
  getNextQuestion(): ConfigFieldMeta | null {
    this.assertInitialized();

    const next = FIELDS_IN_ORDER.find((f) => !this.answered.has(f.name));
    if (!next) {
      return null;
    }

    const event: QuestionEvent = {
      field: next.name,
      prompt: next.prompt,
      fieldType: next.type,
      isRetry: false,
    };
    this.emit('question', event);

    return next;
  }

  /**
   * Validate and store a user-supplied answer for a config field.
   *
   * - If validation fails: emits a 'question' event with `isRetry: true` and
   *   the error message, then returns the failing ValidationResult.
   * - If validation passes:
   *   - Credential field: writes to CredentialStore; never to config file.
   *   - Non-credential field: writes to project-config.json via StateStore.
   *   - Emits 'answer_accepted'.
   *   - If all fields are now done, emits 'config_complete'.
   *
   * Requirements: 1.1, 1.2, 1.3, 1.4
   */
  async submitAnswer(field: ConfigField, value: string): Promise<ValidationResult> {
    this.assertInitialized();

    const result = validateConfigField(field, value);

    if (!result.valid) {
      // Emit retry question event so the dashboard can re-display the prompt
      // with the error attached.
      const meta = CONFIG_FIELDS.find((f) => f.name === field);
      if (meta) {
        const event: QuestionEvent = {
          field,
          prompt: meta.prompt,
          fieldType: meta.type,
          isRetry: true,
          previousError: result.error,
        };
        this.emit('question', event);
      }
      return result;
    }

    // Store the validated value.
    if (CREDENTIAL_FIELDS.has(field)) {
      // Credential: CredentialStore only — NEVER written to config file.
      await this.credentialStore.set(CREDENTIAL_SERVICE, field, value.trim());
    } else {
      // Non-credential: accumulate in-memory and persist to disk.
      (this.partial as Record<string, string>)[field as string] = value.trim();
      await this.persistProjectConfig();
    }

    this.answered.add(field);

    const acceptedEvent: AnswerAcceptedEvent = {
      field,
      isCredential: CREDENTIAL_FIELDS.has(field),
    };
    this.emit('answer_accepted', acceptedEvent);

    // Check completion after marking this field answered.
    if (this.isComplete()) {
      const finalConfig = await this.stateStore.readProjectConfig();
      if (finalConfig) {
        const completeEvent: ConfigCompleteEvent = { projectConfig: finalConfig };
        this.emit('config_complete', completeEvent);
      }
    }

    return result;
  }

  /**
   * Returns `true` when every field in CONFIG_FIELDS has been answered.
   *
   * Requirements: 1.4
   */
  isComplete(): boolean {
    this.assertInitialized();
    return FIELDS_IN_ORDER.every((f) => this.answered.has(f.name));
  }

  /**
   * Returns a snapshot of all answered non-credential fields as they currently
   * exist in the in-memory accumulator. Useful for dashboard display of
   * collected settings without re-reading disk.
   */
  getAnsweredNonCredentialFields(): Partial<ProjectConfig> {
    return { ...this.partial } as Partial<ProjectConfig>;
  }

  /**
   * Returns whether a specific field has already been answered.
   * Used by the Workflow Engine to skip re-asking on startup resume.
   *
   * Requirements: 1.5
   */
  isFieldAnswered(field: ConfigField): boolean {
    return this.answered.has(field);
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Build and atomically write the current non-credential config state to
   * `project-config.json` via StateStore.
   *
   * Fields not yet answered are omitted from the write (the JSON file grows
   * incrementally as fields are answered). The file is never written until at
   * least one non-credential field has been answered.
   *
   * Requirements: 1.4 — write non-secret settings to Project_Config
   */
  private async persistProjectConfig(): Promise<void> {
    const existing = await this.stateStore.readProjectConfig();

    const now = new Date().toISOString();

    // Merge partial answers over existing config (preserves fields already on disk).
    const merged: ProjectConfig = {
      schemaVersion: 1,
      projectKey:
        (this.partial as Record<string, string>)['jiraProjectKey'] ??
        existing?.projectKey ??
        '',
      applicationUrl:
        (this.partial as Record<string, string>)['applicationUrl'] ??
        existing?.applicationUrl ??
        '',
      requirementsSource:
        (this.partial as Record<string, string>)['requirementsSource'] ??
        existing?.requirementsSource ??
        '',
      jiraProjectKey:
        (this.partial as Record<string, string>)['jiraProjectKey'] ??
        existing?.jiraProjectKey ??
        '',
      jiraBaseUrl:
        (this.partial as Record<string, string>)['jiraBaseUrl'] ??
        existing?.jiraBaseUrl ??
        '',
      githubRepositoryUrl:
        (this.partial as Record<string, string>)['githubRepositoryUrl'] ??
        existing?.githubRepositoryUrl ??
        '',
      githubTargetBranch:
        (this.partial as Record<string, string>)['githubTargetBranch'] ??
        existing?.githubTargetBranch ??
        '',
      jenkinsBaseUrl:
        (this.partial as Record<string, string>)['jenkinsBaseUrl'] ??
        existing?.jenkinsBaseUrl ??
        '',
      ollamaEndpoint:
        (this.partial as Record<string, string>)['ollamaEndpoint'] ??
        existing?.ollamaEndpoint ??
        '',
      ollamaModel:
        (this.partial as Record<string, string>)['ollamaModel'] ??
        existing?.ollamaModel ??
        '',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    await this.stateStore.writeProjectConfig(merged);
  }

  private assertInitialized(): void {
    if (!this.initialized) {
      throw new Error(
        'ConfigCollector.init() must be called before using the collector.',
      );
    }
  }
}
