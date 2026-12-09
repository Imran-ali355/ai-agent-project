/**
 * Tests for StateStore — atomic JSON read/write.
 *
 * Unit tests cover concrete behaviour; property-based tests verify the
 * atomic-write and round-trip contracts across arbitrary input.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { StateStore } from './StateStore.js';
import type { WorkflowState, ProjectConfig, TestCase, JiraMap, ActivityLogEntry } from '../types/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'state-store-test-'));
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

// Minimal valid WorkflowState fixture
function makeWorkflowState(override: Partial<WorkflowState> = {}): WorkflowState {
  return {
    schemaVersion: 1,
    currentPhase: 'CONFIG',
    steps: {} as WorkflowState['steps'],
    activeProjectKey: 'TEST',
    ...override,
  };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

describe('StateStore — unit tests', () => {
  let tmpDir: string;
  let store: StateStore;

  beforeEach(async () => {
    tmpDir = await makeTmpDir();
    store = new StateStore(tmpDir);
    await store.init();
  });

  afterEach(async () => {
    await rmDir(tmpDir);
  });

  // --- init -----------------------------------------------------------------

  it('init() creates the base directory', async () => {
    const freshDir = path.join(tmpDir, 'nested', 'state');
    const freshStore = new StateStore(freshDir);
    await freshStore.init();
    const stat = await fs.stat(freshDir);
    expect(stat.isDirectory()).toBe(true);
  });

  it('init() is idempotent — calling it twice does not throw', async () => {
    await expect(store.init()).resolves.toBeUndefined();
  });

  // --- read on missing file --------------------------------------------------

  it('read() returns null when the file does not exist', async () => {
    const result = await store.read('no-such-file.json');
    expect(result).toBeNull();
  });

  it('readWorkflow() returns null when workflow.json is missing', async () => {
    expect(await store.readWorkflow()).toBeNull();
  });

  it('readProjectConfig() returns null when project-config.json is missing', async () => {
    expect(await store.readProjectConfig()).toBeNull();
  });

  it('readTestCases() returns null when test-cases.json is missing', async () => {
    expect(await store.readTestCases()).toBeNull();
  });

  it('readJiraMap() returns null when jira-map.json is missing', async () => {
    expect(await store.readJiraMap()).toBeNull();
  });

  it('readActivityLog() returns null when activity-log.json is missing', async () => {
    expect(await store.readActivityLog()).toBeNull();
  });

  it('readCodeGen() returns null when code-gen.json is missing', async () => {
    expect(await store.readCodeGen()).toBeNull();
  });

  it('readGithub() returns null when github.json is missing', async () => {
    expect(await store.readGithub()).toBeNull();
  });

  it('readJenkins() returns null when jenkins.json is missing', async () => {
    expect(await store.readJenkins()).toBeNull();
  });

  // --- write + read round-trip -----------------------------------------------

  it('writeWorkflow / readWorkflow round-trips correctly', async () => {
    const state = makeWorkflowState();
    await store.writeWorkflow(state);
    const result = await store.readWorkflow();
    expect(result).toEqual(state);
  });

  it('writeProjectConfig / readProjectConfig round-trips correctly', async () => {
    const config: ProjectConfig = {
      schemaVersion: 1,
      projectKey: 'MYAPP',
      applicationUrl: 'https://staging.example.com',
      requirementsSource: 'https://docs.example.com/req',
      jiraProjectKey: 'MYAPP',
      jiraBaseUrl: 'https://myorg.atlassian.net',
      githubRepositoryUrl: 'https://github.com/org/repo',
      githubTargetBranch: 'main',
      jenkinsBaseUrl: 'http://localhost:8080',
      ollamaEndpoint: 'http://localhost:11434',
      ollamaModel: 'llama3.2',
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    };
    await store.writeProjectConfig(config);
    expect(await store.readProjectConfig()).toEqual(config);
  });

  it('writeTestCases / readTestCases round-trips an array', async () => {
    const cases: TestCase[] = [
      {
        id: 'TEST-TC-001',
        title: 'Login with valid credentials',
        preconditions: ['User exists'],
        testData: { username: 'admin', password: 'secret' },
        steps: [{ stepNumber: 1, action: 'Navigate to login', expectedResult: 'Login page shown' }],
        expectedResults: 'User is logged in',
        priority: 'Critical',
        requirementRef: 'REQ-1.1',
      },
    ];
    await store.writeTestCases(cases);
    expect(await store.readTestCases()).toEqual(cases);
  });

  it('writeJiraMap / readJiraMap round-trips correctly', async () => {
    const map: JiraMap = {
      schemaVersion: 1,
      entries: {
        'TEST-TC-001': {
          testCaseId: 'TEST-TC-001',
          issueKey: 'TEST-42',
          issueUrl: 'https://myorg.atlassian.net/browse/TEST-42',
          createdAt: '2024-01-01T00:00:00Z',
        },
      },
    };
    await store.writeJiraMap(map);
    expect(await store.readJiraMap()).toEqual(map);
  });

  it('writeActivityLog / readActivityLog round-trips an array', async () => {
    const entries: ActivityLogEntry[] = [
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        timestamp: '2024-01-01T00:00:00Z',
        phase: 'CONFIG',
        action: 'Config saved',
        status: 'success',
      },
    ];
    await store.writeActivityLog(entries);
    expect(await store.readActivityLog()).toEqual(entries);
  });

  // --- atomic write guarantees -----------------------------------------------

  it('write() removes the .tmp file after a successful write', async () => {
    await store.write('workflow.json', { test: true });
    const tmpPath = path.join(tmpDir, 'workflow.json.tmp');
    await expect(fs.access(tmpPath)).rejects.toThrow();
  });

  it('write() produces valid JSON on disk', async () => {
    const data = makeWorkflowState();
    await store.write('workflow.json', data);
    const raw = await fs.readFile(path.join(tmpDir, 'workflow.json'), 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
  });

  it('write() uses 2-space indentation', async () => {
    await store.write('workflow.json', { key: 'value' });
    const raw = await fs.readFile(path.join(tmpDir, 'workflow.json'), 'utf8');
    expect(raw).toContain('  "key"');
  });

  it('successive writes overwrite the previous value', async () => {
    await store.writeWorkflow(makeWorkflowState({ currentPhase: 'CONFIG' }));
    await store.writeWorkflow(makeWorkflowState({ currentPhase: 'TEST_GEN' }));
    const result = await store.readWorkflow();
    expect(result?.currentPhase).toBe('TEST_GEN');
  });

  // --- error propagation -----------------------------------------------------

  it('read() re-throws errors that are not ENOENT', async () => {
    // Write a file with invalid JSON so parse will throw
    await fs.writeFile(path.join(tmpDir, 'corrupt.json'), '{ not valid json', 'utf8');
    await expect(store.read('corrupt.json')).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Property-based tests
// ---------------------------------------------------------------------------

describe('StateStore — property-based tests', () => {
  /**
   * Property: write then read returns the original value for any serialisable object.
   *
   * Validates: Requirement 10.1 (completion status written immediately and correctly)
   */
  it('round-trip: write then read returns the original object for any JSON-serialisable value', async () => {
    const tmpDir = await makeTmpDir();
    const store = new StateStore(tmpDir);
    await store.init();

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            schemaVersion: fc.constant(1 as const),
            currentPhase: fc.constantFrom('CONFIG', 'TEST_GEN', 'JIRA', 'DONE' as const),
            steps: fc.constant({} as WorkflowState['steps']),
            activeProjectKey: fc.string({ minLength: 1, maxLength: 20 }).filter(s => s.trim().length > 0),
          }),
          async (data) => {
            const typedData = data as WorkflowState;
            await store.writeWorkflow(typedData);
            const result = await store.readWorkflow();
            expect(result).toEqual(typedData);
          }
        ),
        { numRuns: 100 }
      );
    } finally {
      await rmDir(tmpDir);
    }
  });

  /**
   * Property: after write, no .tmp file is left on disk.
   *
   * Validates: Requirement 10.1 (atomic, complete writes — no partial state)
   */
  it('atomicity: no .tmp file remains after a successful write', async () => {
    const tmpDir = await makeTmpDir();
    const store = new StateStore(tmpDir);
    await store.init();

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.string(), { minLength: 0, maxLength: 10 }),
          async (data) => {
            await store.writeTestCases(
              data.map((title, i) => ({
                id: `TC-${String(i).padStart(3, '0')}`,
                title,
                preconditions: [],
                testData: {},
                steps: [],
                expectedResults: '',
                priority: 'Medium' as const,
                requirementRef: 'REQ-1',
              }))
            );
            const tmpPath = path.join(tmpDir, 'test-cases.json.tmp');
            let tmpExists = false;
            try {
              await fs.access(tmpPath);
              tmpExists = true;
            } catch {
              tmpExists = false;
            }
            expect(tmpExists).toBe(false);
          }
        ),
        { numRuns: 50 }
      );
    } finally {
      await rmDir(tmpDir);
    }
  });

  /**
   * Property: reading a file that was never written returns null regardless
   * of what other files exist.
   *
   * Validates: Requirement 10.2 (skips steps not in state — read returns null
   * for absent files rather than throwing)
   */
  it('missing-file: read returns null for any filename that was never written', async () => {
    const tmpDir = await makeTmpDir();
    const store = new StateStore(tmpDir);
    await store.init();

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.string({ minLength: 1, maxLength: 30 }).filter(s => !s.includes('/') && !s.includes('\\')),
          async (name) => {
            const result = await store.read(`never-written-${name}.json`);
            expect(result).toBeNull();
          }
        ),
        { numRuns: 50 }
      );
    } finally {
      await rmDir(tmpDir);
    }
  });
});

// ---------------------------------------------------------------------------
// Property 5: State Recovery After Restart (atomic write crash simulation)
// ---------------------------------------------------------------------------
// Validates: Requirements 10.2, 10.3
//
// The StateStore atomic write sequence is:
//   1. fs.writeFile(tmpPath, json)   — writes new data to <file>.tmp
//   2. fs.rename(tmpPath, filePath)  — atomically replaces target with tmp
//
// If the process crashes between steps 1 and 2 (i.e. rename never runs),
// the target file retains its previous valid content — the `.tmp` file may
// be left on disk but reading the target still returns the previous state.
//
// We reproduce this scenario directly on the filesystem:
//   - Write previousState to `state.json` (simulates a completed prior write).
//   - Write newState JSON to `state.json.tmp` (simulates the first step of
//     an interrupted write — the rename never ran).
//   - Assert that reading `state.json` still returns previousState.
//
// This directly validates the core invariant without needing to intercept
// internal Node.js built-in function calls: the target file is never touched
// until rename succeeds, so a crash before rename leaves it intact.
//
// Note on JSON limitations: JSON.stringify/parse is lossy for a small set
// of JavaScript values: -0 serialises as "0" (round-trips as +0), NaN and
// Infinity become null.  We build an explicit arbitrary that excludes these
// edge cases so assertions can use deep equality without false failures.
// ---------------------------------------------------------------------------

/**
 * Arbitrary for JSON-safe leaf values: strings, safe integers (never -0),
 * booleans, and null.  All survive a JSON round-trip with deep equality.
 */
const jsonLeafArb: fc.Arbitrary<fc.JsonValue> = fc.oneof(
  fc.string(),
  fc.integer(),    // integers never produce -0
  fc.boolean(),
  fc.constant(null as fc.JsonValue)
);

/**
 * Recursive JSON-safe arbitrary limited to depth 3 and small collections.
 * Only generates values where deepEqual(JSON.parse(JSON.stringify(v)), v).
 */
const jsonSafeArb: fc.Arbitrary<fc.JsonValue> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    jsonLeafArb,
    fc.array(tie('value') as fc.Arbitrary<fc.JsonValue>, { maxLength: 5 }),
    fc.dictionary(
      fc.string({ minLength: 1, maxLength: 10 }),
      tie('value') as fc.Arbitrary<fc.JsonValue>,
      { maxKeys: 5 }
    )
  ),
})).value as fc.Arbitrary<fc.JsonValue>;

describe('StateStore — Property 5: State Recovery After Restart', () => {
  /**
   * Property: when only the .tmp file is written (rename never ran — crash
   * simulation), the target file retains its previous valid content.
   *
   * Validates: Requirements 10.2, 10.3
   */
  it(
    'crash mid-write: target file retains previous valid content when rename never ran',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          jsonSafeArb,
          jsonSafeArb,
          async (previousState, newState) => {
            // ----------------------------------------------------------------
            // Setup: fresh temp dir + store with the "previous" state on disk.
            // ----------------------------------------------------------------
            const dir = await makeTmpDir();
            const store = new StateStore(dir);
            await store.init();

            // Perform a full successful write — this is the last known-good state.
            await store.write('state.json', previousState);

            // Confirm the previous state round-trips correctly.
            const beforeCrash = await store.read<unknown>('state.json');
            expect(beforeCrash).toEqual(previousState);

            // ----------------------------------------------------------------
            // Simulate crash: manually write newState to the .tmp file without
            // executing the rename step.  This mirrors exactly what happens if
            // the process dies after writeFile but before fs.rename.
            // ----------------------------------------------------------------
            const tmpPath = path.join(dir, 'state.json.tmp');
            await fs.writeFile(tmpPath, JSON.stringify(newState, null, 2), 'utf8');

            // ----------------------------------------------------------------
            // Assert: the target file is untouched — it still holds previousState.
            // The .tmp file is irrelevant to what read() returns.
            // ----------------------------------------------------------------
            const afterCrash = await store.read<unknown>('state.json');
            expect(afterCrash).toEqual(previousState);

            // Verify the .tmp file actually exists (confirms our simulation is real).
            const tmpStat = await fs.stat(tmpPath);
            expect(tmpStat.isFile()).toBe(true);

            // ----------------------------------------------------------------
            // Verify recovery: a subsequent successful write overwrites the
            // target and clears the .tmp, restoring a clean state.
            // ----------------------------------------------------------------
            const recoveryState = { recovered: true };
            await store.write('state.json', recoveryState);

            const afterRecovery = await store.read<unknown>('state.json');
            expect(afterRecovery).toEqual(recoveryState);

            // .tmp must be gone after a successful write.
            let tmpExists = false;
            try { await fs.access(tmpPath); tmpExists = true; } catch { /* expected */ }
            expect(tmpExists).toBe(false);

            await rmDir(dir);
          }
        ),
        { numRuns: 100 }
      );
    },
    // 100 iterations × real FS I/O — allow generous wall-clock time.
    60_000
  );

  /**
   * Happy-path property: when no crash occurs, the target file contains
   * the new state after a successful write.
   *
   * Validates: Requirements 10.1, 10.2
   */
  it(
    'happy path: target file contains new content after a successful write',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          jsonSafeArb,
          jsonSafeArb,
          async (previousState, newState) => {
            const dir = await makeTmpDir();
            const store = new StateStore(dir);
            await store.init();

            await store.write('state.json', previousState);
            await store.write('state.json', newState);

            const result = await store.read<unknown>('state.json');
            expect(result).toEqual(newState);

            await rmDir(dir);
          }
        ),
        { numRuns: 100 }
      );
    },
    60_000
  );
});
