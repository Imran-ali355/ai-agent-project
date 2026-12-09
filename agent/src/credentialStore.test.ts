/**
 * Smoke tests for CredentialStore.
 *
 * All tests use the env-var fallback path (keytar is not required).  Each test
 * creates a fresh CredentialStore instance so there is no shared state between
 * cases.  After each test the env var written by the store is cleaned up so
 * subsequent tests are not polluted.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CredentialStore } from './credentialStore.js';

// Deterministic service / account names that are unique to these tests.
const SVC = 'smoke-test-svc';
const ACC = 'smoke-test-acc';

// Derive the env-var name the store uses so we can clean it up.
// Rule: `QA_AGENT_` + `${service}_${account}`.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()
const ENV_KEY = `QA_AGENT_${`${SVC}_${ACC}`.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;

function cleanEnv() {
  delete process.env[ENV_KEY];
}

describe('CredentialStore — smoke tests (env-var fallback)', () => {
  let store: CredentialStore;

  beforeEach(() => {
    cleanEnv();
    store = new CredentialStore();
  });

  afterEach(() => {
    cleanEnv();
  });

  // ---------------------------------------------------------------------------
  // set + get round-trip
  // ---------------------------------------------------------------------------

  it('set() + get() round-trips a credential value', async () => {
    await store.set(SVC, ACC, 'my-secret-password');
    const result = await store.get(SVC, ACC);
    expect(result).toBe('my-secret-password');
  });

  // ---------------------------------------------------------------------------
  // delete removes the credential
  // ---------------------------------------------------------------------------

  it('delete() removes the credential so get() returns null afterwards', async () => {
    await store.set(SVC, ACC, 'temporary-password');
    await store.delete(SVC, ACC);
    const result = await store.get(SVC, ACC);
    expect(result).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // get() returns null for a credential that was never set
  // ---------------------------------------------------------------------------

  it('get() returns null when no credential has been stored', async () => {
    const result = await store.get(SVC, 'never-set-account');
    expect(result).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // scan() replaces a known credential value with [REDACTED]
  // ---------------------------------------------------------------------------

  it('scan() replaces a stored credential value with [REDACTED]', async () => {
    await store.set(SVC, ACC, 'super-secret');
    const redacted = store.scan('The password is super-secret, keep it safe.');
    expect(redacted).toBe('The password is [REDACTED], keep it safe.');
    expect(redacted).not.toContain('super-secret');
  });

  // ---------------------------------------------------------------------------
  // scan() leaves text unchanged when no credentials are stored
  // ---------------------------------------------------------------------------

  it('scan() returns text unchanged when no credentials are stored', () => {
    const text = 'Nothing sensitive here.';
    expect(store.scan(text)).toBe(text);
  });

  // ---------------------------------------------------------------------------
  // scan() replaces ALL occurrences, not just the first
  // ---------------------------------------------------------------------------

  it('scan() replaces all occurrences of the credential, not just the first', async () => {
    await store.set(SVC, ACC, 'tok123');
    const input = 'tok123 tok123 tok123';
    const result = store.scan(input);
    expect(result).toBe('[REDACTED] [REDACTED] [REDACTED]');
    expect(result).not.toContain('tok123');
  });

  // ---------------------------------------------------------------------------
  // scan() redacts multiple distinct credentials in one pass
  // ---------------------------------------------------------------------------

  it('scan() redacts multiple distinct credentials in a single call', async () => {
    const SVC2 = 'smoke-test-svc2';
    const ACC2 = 'smoke-test-acc2';
    const ENV_KEY2 = `QA_AGENT_${`${SVC2}_${ACC2}`.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;

    await store.set(SVC, ACC, 'alpha-secret');
    await store.set(SVC2, ACC2, 'beta-secret');

    const result = store.scan('alpha-secret and beta-secret are both here');
    expect(result).toBe('[REDACTED] and [REDACTED] are both here');

    // Cleanup the second env var
    delete process.env[ENV_KEY2];
  });
});
