/**
 * CredentialStore — secure credential storage with keytar + env-var fallback.
 *
 * Primary backend: `keytar` (Windows Credential Vault / macOS Keychain /
 * Linux Secret Service). When the native module is unavailable (missing build
 * tools, headless CI), the store falls back to environment variables named
 * `QA_AGENT_{SERVICE}_{ACCOUNT}` with non-alphanumeric characters replaced by
 * underscores and the whole key uppercased.
 *
 * Secret redaction:
 *   Every string passed to `scan()` has all stored credential values replaced
 *   with the literal string `[REDACTED]`. Loaded values are cached after the
 *   first call; the cache is invalidated whenever `set` or `delete` is called,
 *   so repeated `scan()` calls within a process lifetime are cheap.
 *
 * Requirements: 1.2, 12.1, 12.3
 */

import type { ICredentialStore } from './types/index.js';

// ---------------------------------------------------------------------------
// keytar availability detection
// ---------------------------------------------------------------------------

/** Minimal keytar interface (only the methods used by this module). */
interface Keytar {
  setPassword(service: string, account: string, password: string): Promise<void>;
  getPassword(service: string, account: string): Promise<string | null>;
  deletePassword(service: string, account: string): Promise<boolean>;
}

let keytarModule: Keytar | null = null;
let keytarAvailable = false;

try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  keytarModule = require('keytar') as Keytar;
  keytarAvailable = true;
} catch {
  // Native module unavailable — will use environment-variable fallback.
  keytarAvailable = false;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Derive the environment variable name for a (service, account) pair.
 *
 * Rules:
 *   1. Concatenate `${service}_${account}`.
 *   2. Replace every character that is not A–Z, a–z, or 0–9 with `_`.
 *   3. Upper-case the result.
 *   4. Prepend `QA_AGENT_`.
 *
 * Example: service="qa-automation-agent", account="jira_api_token"
 *   → "QA_AGENT_QA_AUTOMATION_AGENT_JIRA_API_TOKEN"
 */
function envVarName(service: string, account: string): string {
  const raw = `${service}_${account}`;
  const sanitized = raw.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
  return `QA_AGENT_${sanitized}`;
}

/** Composite cache key: null-byte separator is never valid in service/account names. */
function cacheKey(service: string, account: string): string {
  return `${service}\x00${account}`;
}

// ---------------------------------------------------------------------------
// CredentialStore
// ---------------------------------------------------------------------------

export class CredentialStore implements ICredentialStore {
  /**
   * In-memory shadow map that mirrors every credential set during the current
   * process lifetime. This lets `scan()` be synchronous even when the primary
   * backend (keytar) is async.
   *
   * Important: credentials stored by a previous process invocation that have
   * never been `set` in this session are not present here. `scan()` will not
   * redact values it has never seen in the current process — an acceptable
   * trade-off because the design document scopes the cache to process lifetime.
   */
  private readonly shadowMap = new Map<string, string>();

  /**
   * Cached set of all current credential values, used by `scan()`.
   * `null` means the cache is stale and must be rebuilt on the next call.
   */
  private secretCache: Set<string> | null = null;

  // -------------------------------------------------------------------------
  // Core CRUD
  // -------------------------------------------------------------------------

  /**
   * Store a credential.
   *
   * - keytar available: writes to OS keychain.
   * - keytar unavailable: writes to `process.env`.
   *
   * Always updates the in-memory shadow map and invalidates the redaction cache.
   */
  async set(service: string, account: string, password: string): Promise<void> {
    if (keytarAvailable && keytarModule) {
      await keytarModule.setPassword(service, account, password);
    } else {
      process.env[envVarName(service, account)] = password;
    }
    // Keep shadow map and cache in sync.
    this.shadowMap.set(cacheKey(service, account), password);
    this.secretCache = null;
  }

  /**
   * Retrieve a credential. Returns `null` when no value is found.
   *
   * - keytar available: reads from OS keychain.
   * - keytar unavailable: reads from `process.env`; returns `null` for missing
   *   or empty values.
   */
  async get(service: string, account: string): Promise<string | null> {
    if (keytarAvailable && keytarModule) {
      return keytarModule.getPassword(service, account);
    }
    const value = process.env[envVarName(service, account)];
    return value !== undefined && value !== '' ? value : null;
  }

  /**
   * Remove a credential.
   *
   * - keytar available: calls `deletePassword` (no-op when not found).
   * - keytar unavailable: removes the key from `process.env`.
   *
   * Always removes the entry from the shadow map and invalidates the cache.
   */
  async delete(service: string, account: string): Promise<void> {
    if (keytarAvailable && keytarModule) {
      await keytarModule.deletePassword(service, account);
    } else {
      delete process.env[envVarName(service, account)];
    }
    this.shadowMap.delete(cacheKey(service, account));
    this.secretCache = null;
  }

  // -------------------------------------------------------------------------
  // Secret redaction
  // -------------------------------------------------------------------------

  /**
   * Replace every occurrence of any stored credential value in `text` with
   * `[REDACTED]`.
   *
   * The method builds a `Set<string>` of all current credential values on the
   * first invocation (or after a cache invalidation). Subsequent calls reuse
   * the cached set, keeping repeated redaction cheap.
   *
   * Empty strings are excluded to prevent over-redaction of normal text.
   * This method is intentionally synchronous so callers never need to await it.
   */
  scan(text: string): string {
    const secrets = this.buildSecretCache();
    if (secrets.size === 0) {
      return text;
    }

    let result = text;
    for (const secret of secrets) {
      // Replace all occurrences, not just the first.
      result = result.split(secret).join('[REDACTED]');
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Internal cache helpers
  // -------------------------------------------------------------------------

  /**
   * Return the cached secret set, rebuilding it when stale.
   *
   * Sources (combined):
   *   1. The in-memory shadow map (covers credentials set in this session for
   *      both backends).
   *   2. All `QA_AGENT_*` environment variables (covers env-var fallback
   *      credentials that were set before this process started, e.g., via a
   *      `.env` file).
   */
  private buildSecretCache(): Set<string> {
    if (this.secretCache !== null) {
      return this.secretCache;
    }

    const secrets = new Set<string>();

    // 1. Shadow map — covers keytar and env-var credentials set this session.
    for (const value of this.shadowMap.values()) {
      if (value !== '') {
        secrets.add(value);
      }
    }

    // 2. Env-var fallback — covers credentials set in the environment before
    //    this process started (e.g., shell exports, .env loaders).
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith('QA_AGENT_') && value && value !== '') {
        secrets.add(value);
      }
    }

    this.secretCache = secrets;
    return secrets;
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

/** Singleton instance shared by all agent sub-components. */
export const credentialStore = new CredentialStore();

export default credentialStore;
