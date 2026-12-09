/**
 * approvalGate.ts — Approval gate management for the QA Automation Agent FSM.
 *
 * Responsibilities:
 *   1. Enter a gate phase: set FSM step to `waiting_approval`, persist the
 *      ApprovalGate record into WorkflowState, emit `gate_pending`.
 *   2. Resolve a gate: record decision + timestamp, advance or retreat the FSM,
 *      and emit `gate_resolved`.
 *   3. Enforce exclusivity: expose `isApproved(gateId)` and `assertApproved(gateId)`
 *      so the Code Generator and GitHub Client can verify gate status before executing.
 *
 * Requirements: 4.1, 4.2, 4.3, 4.4, 6.2, 6.5
 */

import EventEmitter from 'events';
import type { GateId, ApprovalGate, PhaseId, WorkflowState } from '../types/index.js';
import type WorkflowFSM from './workflowFSM.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Human-readable prompts displayed to the user for each gate. */
const GATE_PROMPTS: Record<GateId, string> = {
  GATE_CODEGEN: 'May I generate automation code for these test cases?',
  GATE_GITHUB:  'May I push these changes to GitHub?',
};

/**
 * Upstream phases the FSM returns to when a gate is rejected.
 *
 * GATE_CODEGEN rejected → TEST_GEN  (re-edit test cases)
 * GATE_GITHUB  rejected → CODEGEN   (re-generate code)
 */
const REJECTION_TARGETS: Record<GateId, PhaseId> = {
  GATE_CODEGEN: 'TEST_GEN',
  GATE_GITHUB:  'CODEGEN',
};

/** Downstream phases the FSM advances to when a gate is approved. */
const APPROVAL_TARGETS: Record<GateId, PhaseId> = {
  GATE_CODEGEN: 'CODEGEN',
  GATE_GITHUB:  'GITHUB',
};

// ---------------------------------------------------------------------------
// Event payloads
// ---------------------------------------------------------------------------

/** Emitted when a gate enters `waiting_approval` state. */
export interface GatePendingEvent {
  gateId: GateId;
  prompt: string;
  summaryItems: string[];
}

/** Emitted when a gate is resolved (approved or rejected). */
export interface GateResolvedEvent {
  gateId: GateId;
  decision: 'approve' | 'reject';
  resolvedAt: string; // ISO 8601
  nextPhase: PhaseId;
}

// ---------------------------------------------------------------------------
// ApprovalGateManager
// ---------------------------------------------------------------------------

/**
 * Manages the two approval gates (`GATE_CODEGEN` and `GATE_GITHUB`).
 *
 * Usage:
 *   const manager = new ApprovalGateManager(fsm);
 *
 *   // Inside the GATE_CODEGEN phase handler:
 *   await manager.enterGate('GATE_CODEGEN', summaryItems);
 *
 *   // From the WebSocket / REST handler (triggered by user action):
 *   await manager.resolveGate('GATE_CODEGEN', 'approve');
 *
 *   // Inside the Code Generator — guard before executing:
 *   manager.assertApproved('GATE_CODEGEN');
 *
 * EventEmitter events:
 *   'gate_pending'   — GatePendingEvent   (shape consumed by WebSocket server)
 *   'gate_resolved'  — GateResolvedEvent
 */
export class ApprovalGateManager extends EventEmitter {
  private readonly fsm: WorkflowFSM;

  /**
   * In-memory gate records, keyed by GateId.
   * Populated when `enterGate` is called; updated when `resolveGate` is called.
   */
  private readonly gates: Map<GateId, ApprovalGate> = new Map();

  /**
   * Pending resolve callbacks, keyed by GateId.
   * Each callback is created by `enterGate` and invoked by `resolveGate`.
   */
  private readonly pending: Map<GateId, (decision: 'approve' | 'reject') => void> = new Map();

  constructor(fsm: WorkflowFSM) {
    super();
    this.fsm = fsm;
  }

  // -------------------------------------------------------------------------
  // Typed EventEmitter overloads
  // -------------------------------------------------------------------------

  emit(event: 'gate_pending',  payload: GatePendingEvent):  boolean;
  emit(event: 'gate_resolved', payload: GateResolvedEvent): boolean;
  emit(event: string, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }

  on(event: 'gate_pending',  listener: (payload: GatePendingEvent)  => void): this;
  on(event: 'gate_resolved', listener: (payload: GateResolvedEvent) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  // -------------------------------------------------------------------------
  // Core gate operations
  // -------------------------------------------------------------------------

  /**
   * Enter a gate phase.
   *
   * Actions performed (in order):
   *   1. Mark the FSM step as `waiting_approval`.
   *   2. Build and store an `ApprovalGate` record with `status: 'pending'`.
   *   3. Emit a `gate_pending` event (picked up by the WebSocket server to
   *      broadcast to all connected dashboard clients).
   *   4. Return a Promise that resolves when `resolveGate` is called for
   *      this gateId.  The FSM phase transition is performed inside
   *      `resolveGate`; callers simply await this Promise and then continue
   *      with the post-gate phase logic (or handle the rejection case).
   *
   * @param gateId      - Which gate to enter.
   * @param summaryItems - Human-readable summary lines shown to the user.
   * @returns A Promise that resolves to the user's decision once the gate
   *          is resolved.
   *
   * Requirements: 4.1, 4.2, 6.2
   */
  enterGate(gateId: GateId, summaryItems: string[]): Promise<'approve' | 'reject'> {
    // 1. Build and store the in-memory gate record synchronously so that
    //    resolveGate can find it even if called before the first async step
    //    completes.
    const gate: ApprovalGate = {
      gateId,
      prompt: GATE_PROMPTS[gateId],
      status: 'pending',
      resolvedBy: 'user',
      summaryItems,
    };
    this.gates.set(gateId, gate);

    // 2. Build the resolution Promise synchronously so that resolveGate has
    //    a callback to invoke regardless of when the async FSM write finishes.
    const waitForDecision = new Promise<'approve' | 'reject'>((resolve) => {
      this.pending.set(gateId, resolve);
    });

    // 3. Run async FSM + event work in the background; errors propagate via
    //    the rejected promise returned from this async IIFE but do not block
    //    the caller from registering via resolveGate.
    const asyncSetup = (async () => {
      // Mark FSM step as waiting_approval and persist to disk.
      await this.fsm.markStepWaitingApproval(gateId);

      // Emit gate_pending — the WebSocket server subscribes to this event
      // and broadcasts it to all dashboard clients.
      this.emit('gate_pending', {
        gateId,
        prompt: gate.prompt,
        summaryItems: gate.summaryItems,
      });
    })();

    // Return a Promise that settles when BOTH the setup AND the user
    // decision have been received.
    return asyncSetup.then(() => waitForDecision);
  }

  /**
   * Resolve a pending gate with the user's decision.
   *
   * Actions performed (in order):
   *   1. Retrieve and update the in-memory gate record (status, resolvedAt).
   *   2. Advance or retreat the FSM:
   *      - approve → transition to the downstream phase.
   *      - reject  → transition to the upstream editing phase.
   *   3. Emit a `gate_resolved` event.
   *   4. Fulfil the Promise returned by `enterGate`.
   *
   * @throws {Error} when no gate is currently pending for `gateId`.
   *
   * Requirements: 4.3, 4.4, 6.5
   */
  async resolveGate(gateId: GateId, decision: 'approve' | 'reject'): Promise<void> {
    const resolve = this.pending.get(gateId);
    if (!resolve) {
      throw new Error(
        `No pending gate for '${gateId}'. Call enterGate before resolveGate.`,
      );
    }

    const gate = this.gates.get(gateId);
    if (!gate) {
      // Should never happen when pending is set, but guard defensively.
      throw new Error(`Gate record missing for '${gateId}'.`);
    }

    const resolvedAt = new Date().toISOString();

    // 1. Update the in-memory record.
    gate.status    = decision === 'approve' ? 'approved' : 'rejected';
    gate.resolvedAt = resolvedAt;

    // 2. Transition the FSM.
    const nextPhase: PhaseId =
      decision === 'approve'
        ? APPROVAL_TARGETS[gateId]
        : REJECTION_TARGETS[gateId];

    await this.fsm.transition(nextPhase);

    // 3. Emit gate_resolved.
    this.emit('gate_resolved', { gateId, decision, resolvedAt, nextPhase });

    // 4. Clean up and fulfil the awaited Promise.
    this.pending.delete(gateId);
    resolve(decision);
  }

  // -------------------------------------------------------------------------
  // Exclusivity guards
  // -------------------------------------------------------------------------

  /**
   * Returns `true` only when the gate has been resolved to `'approved'`.
   *
   * Used by callers that need a non-throwing check (e.g. conditional logic).
   *
   * Requirements: 4.4, 6.5
   */
  isApproved(gateId: GateId): boolean {
    const gate = this.gates.get(gateId);
    return gate?.status === 'approved';
  }

  /**
   * Throws an `Error` if the gate has not been approved.
   *
   * Called by the Code Generator before generating any files (`GATE_CODEGEN`)
   * and by the GitHub Client before performing any git operation (`GATE_GITHUB`).
   *
   * Requirements: 4.4, 6.5
   */
  assertApproved(gateId: GateId): void {
    if (!this.isApproved(gateId)) {
      const gate = this.gates.get(gateId);
      const statusDesc = gate ? `status is '${gate.status}'` : 'has not been entered yet';
      throw new Error(
        `Gate '${gateId}' has not been approved — ${statusDesc}. ` +
        `The operation is blocked until the user approves this gate.`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Inspection helpers (useful for testing and the REST API)
  // -------------------------------------------------------------------------

  /**
   * Returns the current in-memory gate record for `gateId`, or `undefined`
   * if the gate has not been entered yet this session.
   */
  getGate(gateId: GateId): ApprovalGate | undefined {
    return this.gates.get(gateId);
  }

  /**
   * Returns `true` when a gate has been entered but not yet resolved.
   */
  isPending(gateId: GateId): boolean {
    return this.pending.has(gateId);
  }
}

export default ApprovalGateManager;
