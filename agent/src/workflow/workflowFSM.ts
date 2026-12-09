/**
 * workflowFSM.ts — Finite State Machine for the QA Automation Agent workflow.
 *
 * Responsibilities:
 *   1. Define the explicit transition table for all ten phases.
 *   2. Load `WorkflowState` from StateStore on construction; initialise fresh
 *      state when none exists.
 *   3. Validate every requested transition against the table before allowing it.
 *   4. Persist updated state to StateStore after every mutation.
 *   5. Provide step-status helpers (`markStepRunning`, `markStepComplete`, etc.).
 *   6. `resume()` — find and set `currentPhase` to the first incomplete phase.
 *   7. Emit typed EventEmitter events: 'phase_changed', 'step_status_changed'.
 *
 * Requirements: 10.2, 10.3
 */

import EventEmitter from 'events';
import type { PhaseId, StepRecord, WorkflowState } from '../types/index.js';
import type StateStore from '../state/StateStore.js';

// ---------------------------------------------------------------------------
// Transition table
// ---------------------------------------------------------------------------

/**
 * Complete FSM transition table.
 *
 * Maps each source phase to the set of phases it may legally move to.
 * Derived directly from the state diagram in design.md:
 *
 *   [*]           --> CONFIG        : start (no existing state)
 *   CONFIG        --> TEST_GEN      : config saved
 *   CONFIG        --> CONFIG        : load existing / startup resume (self-transition)
 *   TEST_GEN      --> JIRA          : cases generated
 *   JIRA          --> GATE_CODEGEN  : all tickets created
 *   GATE_CODEGEN  --> CODEGEN       : user approves
 *   GATE_CODEGEN  --> TEST_GEN      : user rejects (re-edit)
 *   CODEGEN       --> GATE_GITHUB   : code generated + tests run
 *   GATE_GITHUB   --> GITHUB        : user approves
 *   GATE_GITHUB   --> CODEGEN       : user rejects (re-generate)
 *   GITHUB        --> JENKINS       : push complete
 *   JENKINS       --> MONITOR       : pipeline triggered
 *   MONITOR       --> DONE          : build complete
 */
export const TRANSITION_TABLE: Readonly<Record<PhaseId, readonly PhaseId[]>> = {
  CONFIG:       ['TEST_GEN', 'CONFIG'],
  TEST_GEN:     ['JIRA'],
  JIRA:         ['GATE_CODEGEN'],
  GATE_CODEGEN: ['CODEGEN', 'TEST_GEN'],
  CODEGEN:      ['GATE_GITHUB'],
  GATE_GITHUB:  ['GITHUB', 'CODEGEN'],
  GITHUB:       ['JENKINS'],
  JENKINS:      ['MONITOR'],
  MONITOR:      ['DONE'],
  DONE:         [],
} as const;

/** Ordered list of all phases — used by `resume()` to find the first incomplete phase. */
const PHASE_ORDER: readonly PhaseId[] = [
  'CONFIG',
  'TEST_GEN',
  'JIRA',
  'GATE_CODEGEN',
  'CODEGEN',
  'GATE_GITHUB',
  'GITHUB',
  'JENKINS',
  'MONITOR',
  'DONE',
] as const;

// ---------------------------------------------------------------------------
// Event payloads
// ---------------------------------------------------------------------------

/** Emitted when the FSM moves to a new phase. */
export interface PhaseChangedEvent {
  from: PhaseId;
  to: PhaseId;
  timestamp: string; // ISO 8601
}

/** Emitted whenever a step's status field changes. */
export interface StepStatusChangedEvent {
  phase: PhaseId;
  previousStatus: StepRecord['status'];
  newStatus: StepRecord['status'];
  timestamp: string; // ISO 8601
}

// ---------------------------------------------------------------------------
// Default state factory
// ---------------------------------------------------------------------------

/**
 * Build a fresh `WorkflowState` with every phase set to `pending` and
 * `currentPhase` set to `CONFIG`.
 */
function buildFreshState(activeProjectKey = ''): WorkflowState {
  const steps = {} as Record<PhaseId, StepRecord>;
  for (const phase of PHASE_ORDER) {
    steps[phase] = { phase, status: 'pending' };
  }
  return {
    schemaVersion: 1,
    currentPhase: 'CONFIG',
    steps,
    activeProjectKey,
  };
}

// ---------------------------------------------------------------------------
// WorkflowFSM
// ---------------------------------------------------------------------------

/**
 * Finite state machine for the QA Automation Agent workflow.
 *
 * Usage:
 *   const fsm = new WorkflowFSM(stateStore);
 *   await fsm.load();      // load or initialise state from disk
 *   await fsm.resume();    // position currentPhase at first incomplete phase
 *
 * EventEmitter events (typed via overloaded `on`):
 *   'phase_changed'        — PhaseChangedEvent
 *   'step_status_changed'  — StepStatusChangedEvent
 */
export class WorkflowFSM extends EventEmitter {
  private readonly stateStore: StateStore;
  private state!: WorkflowState; // initialised in load()
  private loaded = false;

  constructor(stateStore: StateStore) {
    super();
    this.stateStore = stateStore;
  }

  // -------------------------------------------------------------------------
  // Typed EventEmitter overloads
  // -------------------------------------------------------------------------

  emit(event: 'phase_changed', payload: PhaseChangedEvent): boolean;
  emit(event: 'step_status_changed', payload: StepStatusChangedEvent): boolean;
  emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }

  on(event: 'phase_changed', listener: (payload: PhaseChangedEvent) => void): this;
  on(event: 'step_status_changed', listener: (payload: StepStatusChangedEvent) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  // -------------------------------------------------------------------------
  // Initialisation
  // -------------------------------------------------------------------------

  /**
   * Load `WorkflowState` from StateStore, or initialise fresh state if
   * no persisted state is found.
   *
   * Must be called once before any other method.
   *
   * Requirements: 10.2
   */
  async load(): Promise<void> {
    const persisted = await this.stateStore.readWorkflow();
    if (persisted) {
      this.state = persisted;
    } else {
      this.state = buildFreshState();
      await this.stateStore.writeWorkflow(this.state);
    }
    this.loaded = true;
  }

  // -------------------------------------------------------------------------
  // State accessors
  // -------------------------------------------------------------------------

  /** Returns the current active phase. */
  getCurrentPhase(): PhaseId {
    this.assertLoaded();
    return this.state.currentPhase;
  }

  /** Returns the full WorkflowState snapshot (shallow copy). */
  getState(): WorkflowState {
    this.assertLoaded();
    return { ...this.state, steps: { ...this.state.steps } };
  }

  /** Returns the StepRecord for the given phase. */
  getStepRecord(phase: PhaseId): StepRecord {
    this.assertLoaded();
    return { ...this.state.steps[phase] };
  }

  // -------------------------------------------------------------------------
  // Transition logic
  // -------------------------------------------------------------------------

  /**
   * Returns `true` when transitioning from the current phase to `to` is a
   * valid move according to the transition table.
   */
  canTransition(to: PhaseId): boolean {
    this.assertLoaded();
    const allowed = TRANSITION_TABLE[this.state.currentPhase];
    return allowed.includes(to);
  }

  /**
   * Perform a phase transition.
   *
   * Validates the move against the transition table, updates `currentPhase`,
   * persists the new state, and emits a `phase_changed` event.
   *
   * @throws {Error} when the transition is not allowed by the table.
   *
   * Requirements: 10.2
   */
  async transition(to: PhaseId): Promise<void> {
    this.assertLoaded();
    if (!this.canTransition(to)) {
      throw new Error(
        `Invalid FSM transition: ${this.state.currentPhase} → ${to}. ` +
        `Allowed from ${this.state.currentPhase}: [${TRANSITION_TABLE[this.state.currentPhase].join(', ')}]`,
      );
    }

    const from = this.state.currentPhase;
    const timestamp = new Date().toISOString();

    this.state.currentPhase = to;
    await this.stateStore.writeWorkflow(this.state);

    this.emit('phase_changed', { from, to, timestamp });
  }

  // -------------------------------------------------------------------------
  // Step-status helpers
  // -------------------------------------------------------------------------

  /**
   * Mark a step as `running` and record `startedAt`.
   * Persists the updated state to disk.
   */
  async markStepRunning(phase: PhaseId): Promise<void> {
    await this.updateStepStatus(phase, 'running', (step) => {
      step.startedAt = new Date().toISOString();
      delete step.error;
    });
  }

  /**
   * Mark a step as `complete` and record `completedAt`.
   * Persists the updated state to disk.
   */
  async markStepComplete(phase: PhaseId): Promise<void> {
    await this.updateStepStatus(phase, 'complete', (step) => {
      step.completedAt = new Date().toISOString();
      delete step.error;
    });
  }

  /**
   * Mark a step as `failed`, record the error message.
   * Persists the updated state to disk.
   *
   * The agent never crashes on a step failure — it enters `failed` state
   * and waits for user action (retry/cancel).
   */
  async markStepFailed(phase: PhaseId, error: string): Promise<void> {
    await this.updateStepStatus(phase, 'failed', (step) => {
      step.error = error;
      step.completedAt = new Date().toISOString();
    });
  }

  /**
   * Mark a step as `waiting_approval`.
   * Used by gate phases (`GATE_CODEGEN`, `GATE_GITHUB`) while blocking
   * FSM progression pending a user decision.
   * Persists the updated state to disk.
   */
  async markStepWaitingApproval(phase: PhaseId): Promise<void> {
    await this.updateStepStatus(phase, 'waiting_approval');
  }

  // -------------------------------------------------------------------------
  // Resume logic
  // -------------------------------------------------------------------------

  /**
   * Resume from the first phase that is NOT yet `complete`.
   *
   * Iterates `PHASE_ORDER` and positions `currentPhase` at the first phase
   * whose `StepRecord.status` is not `'complete'`. If every phase is
   * complete, `currentPhase` is set to `'DONE'`.
   *
   * Does NOT modify any `StepRecord` — only `currentPhase` is updated.
   * Persists the new `currentPhase` to disk.
   *
   * Requirements: 10.2, 10.3
   */
  async resume(): Promise<void> {
    this.assertLoaded();

    const firstIncomplete = PHASE_ORDER.find(
      (phase) => this.state.steps[phase].status !== 'complete',
    );

    const targetPhase: PhaseId = firstIncomplete ?? 'DONE';

    if (targetPhase === this.state.currentPhase) {
      // Already positioned correctly — no write needed.
      return;
    }

    const from = this.state.currentPhase;
    const timestamp = new Date().toISOString();

    this.state.currentPhase = targetPhase;
    await this.stateStore.writeWorkflow(this.state);

    this.emit('phase_changed', { from, to: targetPhase, timestamp });
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Update a step's status, run an optional mutation callback, persist to
   * disk, and emit `step_status_changed`.
   */
  private async updateStepStatus(
    phase: PhaseId,
    newStatus: StepRecord['status'],
    mutate?: (step: StepRecord) => void,
  ): Promise<void> {
    this.assertLoaded();

    const step = this.state.steps[phase];
    const previousStatus = step.status;

    step.status = newStatus;
    if (mutate) {
      mutate(step);
    }

    await this.stateStore.writeWorkflow(this.state);

    const timestamp = new Date().toISOString();
    this.emit('step_status_changed', { phase, previousStatus, newStatus, timestamp });
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new Error(
        'WorkflowFSM.load() must be called before using the FSM.',
      );
    }
  }
}

export default WorkflowFSM;
