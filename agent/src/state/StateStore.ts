/**
 * StateStore — atomic JSON persistence for all workflow state files.
 *
 * All files live under `baseDir` (defaults to `.kiro-state/` in the working
 * directory). Every write is atomic: data is serialised to a `.tmp` file first,
 * then `fs.rename` moves it over the target so the target is never partially
 * written.
 *
 * Requirements: 10.1 (write completion status immediately), 10.5 (store in .kiro-state/)
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type {
  WorkflowState,
  ProjectConfig,
  TestCase,
  JiraMap,
  ActivityLogEntry,
  CodeGenState,
  GitHubState,
  JenkinsState,
} from '../types/index.js';

export class StateStore {
  private readonly baseDir: string;

  constructor(baseDir: string = path.join(process.cwd(), '.kiro-state')) {
    this.baseDir = baseDir;
  }

  // ---------------------------------------------------------------------------
  // Initialisation
  // ---------------------------------------------------------------------------

  /**
   * Ensure the base directory exists. Safe to call multiple times.
   */
  async init(): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true });
  }

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  /**
   * Read and parse a JSON file inside `baseDir`.
   * Returns `null` when the file does not exist (ENOENT).
   * Re-throws all other errors (permissions, corrupt JSON, etc.).
   */
  async read<T>(filename: string): Promise<T | null> {
    const filePath = path.join(this.baseDir, filename);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch (err: unknown) {
      if (isEnoent(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Atomically write `data` as pretty-printed JSON to `filename` inside
   * `baseDir`. The write goes to `<filename>.tmp` first; only after that
   * succeeds does `fs.rename` move it over the target.
   *
   * On Windows, `fs.rename` over an existing file can fail with EPERM or
   * EEXIST. In that case the target is unlinked first and the rename
   * is retried, which still provides a near-atomic replacement (the brief
   * window where the target is absent is orders of magnitude shorter than
   * any realistic I/O interval).
   */
  async write<T>(filename: string, data: T): Promise<void> {
    const filePath = path.join(this.baseDir, filename);
    const tmpPath = `${filePath}.tmp`;
    const json = JSON.stringify(data, null, 2);
    await fs.writeFile(tmpPath, json, 'utf8');
    try {
      await fs.rename(tmpPath, filePath);
    } catch (err: unknown) {
      if (isWindowsRenameError(err)) {
        // Remove the existing destination so the rename can succeed.
        try { await fs.unlink(filePath); } catch { /* ignore if already gone */ }
        await fs.rename(tmpPath, filePath);
      } else {
        throw err;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Typed read methods
  // ---------------------------------------------------------------------------

  readWorkflow(): Promise<WorkflowState | null> {
    return this.read<WorkflowState>('workflow.json');
  }

  readProjectConfig(): Promise<ProjectConfig | null> {
    return this.read<ProjectConfig>('project-config.json');
  }

  readTestCases(): Promise<TestCase[] | null> {
    return this.read<TestCase[]>('test-cases.json');
  }

  readJiraMap(): Promise<JiraMap | null> {
    return this.read<JiraMap>('jira-map.json');
  }

  readCodeGen(): Promise<CodeGenState | null> {
    return this.read<CodeGenState>('code-gen.json');
  }

  readGithub(): Promise<GitHubState | null> {
    return this.read<GitHubState>('github.json');
  }

  readJenkins(): Promise<JenkinsState | null> {
    return this.read<JenkinsState>('jenkins.json');
  }

  readActivityLog(): Promise<ActivityLogEntry[] | null> {
    return this.read<ActivityLogEntry[]>('activity-log.json');
  }

  // ---------------------------------------------------------------------------
  // Typed write methods
  // ---------------------------------------------------------------------------

  writeWorkflow(data: WorkflowState): Promise<void> {
    return this.write('workflow.json', data);
  }

  writeProjectConfig(data: ProjectConfig): Promise<void> {
    return this.write('project-config.json', data);
  }

  writeTestCases(data: TestCase[]): Promise<void> {
    return this.write('test-cases.json', data);
  }

  writeJiraMap(data: JiraMap): Promise<void> {
    return this.write('jira-map.json', data);
  }

  writeCodeGen(data: CodeGenState): Promise<void> {
    return this.write('code-gen.json', data);
  }

  writeGithub(data: GitHubState): Promise<void> {
    return this.write('github.json', data);
  }

  writeJenkins(data: JenkinsState): Promise<void> {
    return this.write('jenkins.json', data);
  }

  writeActivityLog(data: ActivityLogEntry[]): Promise<void> {
    return this.write('activity-log.json', data);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Returns true for the Windows-specific error codes that occur when
 * `fs.rename` tries to overwrite an existing file.
 */
function isWindowsRenameError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EEXIST';
}

export default StateStore;
