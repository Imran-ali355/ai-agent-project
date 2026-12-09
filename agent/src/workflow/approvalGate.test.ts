/**
 * approvalGate.test.ts — Unit tests for ApprovalGateManager.
 *
 * Tests cover:
 *   - enterGate: FSM step marked waiting_approval; gate record created; event emitted
 *   - resolveGate: approve → FSM transitions to downstream phase; gate marked approved
 *   - resolveGate: reject  → FSM transitions to upstream phase; gate marked rejected
 *   - resolveGate without prior enterGate throws
 *   - isApproved: returns false before resolution, true only after approval
 *   - assertApproved: does not throw after approval, throws otherwise
 *   - gate_pending event shape
 *   - gate_resolved event shape
 *
 * Requirements: 4.1, 4.2, 4.3, 4.4, 6.2, 6.5
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ApprovalGateManager } from './approvalGate.js';
import type WorkflowFSM from './workflowFSM.js';
import type { GatePendingEvent, GateResolvedEvent } from './approvalGate.js';

// ---------------------------------------------------------------------------
// Mock FSM
// ---------------------------------------------------------------------------

/**
 * Minimal WorkflowFSM mock. Only the methods called by ApprovalGateManager
 * need to be present.
 */
function makeMockFSM() {
  return {
    markStepWaitingApproval: vi.fn().mockResolvedValue(undefined),
    transition: vi.fn().mockResolvedValue(undefined),
  } as unknown as WorkflowFSM;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SUMMARY = ['10 test cases', 'Jira tickets created'];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ApprovalGateManager', () => {
  let fsm: ReturnType<typeof makeMockFSM>;
  let manager: ApprovalGateManager;

  beforeEach(() => {
    fsm = makeMockFSM();
    manager = new ApprovalGateManager(fsm);
  });

  // -------------------------------------------------------------------------
  // enterGate
  // -------------------------------------------------------------------------

  describe('enterGate', () => {
    it('marks the FSM step as waiting_approval', async () => {
      // Kick off enterGate but do not await — it blocks until resolved.
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      // Resolve immediately so the test does not hang.
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(fsm.markStepWaitingApproval).toHaveBeenCalledWith('GATE_CODEGEN');
    });

    it('records the gate in memory with status pending', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      // Gate should be pending before resolution.
      const gate = manager.getGate('GATE_CODEGEN');
      expect(gate).toBeDefined();
      expect(gate?.status).toBe('pending');
      expect(gate?.gateId).toBe('GATE_CODEGEN');
      expect(gate?.summaryItems).toEqual(SUMMARY);

      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
    });

    it('sets the correct prompt for GATE_CODEGEN', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      expect(manager.getGate('GATE_CODEGEN')?.prompt).toBe(
        'May I generate automation code for these test cases?',
      );
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
    });

    it('sets the correct prompt for GATE_GITHUB', async () => {
      const gatePromise = manager.enterGate('GATE_GITHUB', SUMMARY);
      expect(manager.getGate('GATE_GITHUB')?.prompt).toBe(
        'May I push these changes to GitHub?',
      );
      await manager.resolveGate('GATE_GITHUB', 'approve');
      await gatePromise;
    });

    it('emits gate_pending with gateId, prompt, and summaryItems', async () => {
      const received: GatePendingEvent[] = [];
      manager.on('gate_pending', (e) => received.push(e));

      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        gateId: 'GATE_CODEGEN',
        prompt: 'May I generate automation code for these test cases?',
        summaryItems: SUMMARY,
      });
    });

    it('reports isPending as true while awaiting resolution', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      expect(manager.isPending('GATE_CODEGEN')).toBe(true);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
      expect(manager.isPending('GATE_CODEGEN')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // resolveGate — approve
  // -------------------------------------------------------------------------

  describe('resolveGate — approve', () => {
    it('transitions the FSM to CODEGEN when GATE_CODEGEN is approved', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(fsm.transition).toHaveBeenCalledWith('CODEGEN');
    });

    it('transitions the FSM to GITHUB when GATE_GITHUB is approved', async () => {
      const gatePromise = manager.enterGate('GATE_GITHUB', SUMMARY);
      await manager.resolveGate('GATE_GITHUB', 'approve');
      await gatePromise;

      expect(fsm.transition).toHaveBeenCalledWith('GITHUB');
    });

    it('updates gate status to approved', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(manager.getGate('GATE_CODEGEN')?.status).toBe('approved');
    });

    it('records resolvedAt timestamp', async () => {
      const before = new Date().toISOString();
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
      const after = new Date().toISOString();

      const resolvedAt = manager.getGate('GATE_CODEGEN')?.resolvedAt;
      expect(resolvedAt).toBeDefined();
      expect(resolvedAt! >= before).toBe(true);
      expect(resolvedAt! <= after).toBe(true);
    });

    it('emits gate_resolved with correct payload on approval', async () => {
      const received: GateResolvedEvent[] = [];
      manager.on('gate_resolved', (e) => received.push(e));

      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(received).toHaveLength(1);
      expect(received[0].gateId).toBe('GATE_CODEGEN');
      expect(received[0].decision).toBe('approve');
      expect(received[0].nextPhase).toBe('CODEGEN');
      expect(typeof received[0].resolvedAt).toBe('string');
    });

    it('resolves the enterGate Promise with "approve"', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      const decision = await gatePromise;
      expect(decision).toBe('approve');
    });
  });

  // -------------------------------------------------------------------------
  // resolveGate — reject
  // -------------------------------------------------------------------------

  describe('resolveGate — reject', () => {
    it('transitions the FSM to TEST_GEN when GATE_CODEGEN is rejected', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      await gatePromise;

      expect(fsm.transition).toHaveBeenCalledWith('TEST_GEN');
    });

    it('transitions the FSM to CODEGEN when GATE_GITHUB is rejected', async () => {
      const gatePromise = manager.enterGate('GATE_GITHUB', SUMMARY);
      await manager.resolveGate('GATE_GITHUB', 'reject');
      await gatePromise;

      expect(fsm.transition).toHaveBeenCalledWith('CODEGEN');
    });

    it('updates gate status to rejected', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      await gatePromise;

      expect(manager.getGate('GATE_CODEGEN')?.status).toBe('rejected');
    });

    it('emits gate_resolved with correct payload on rejection', async () => {
      const received: GateResolvedEvent[] = [];
      manager.on('gate_resolved', (e) => received.push(e));

      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      await gatePromise;

      expect(received).toHaveLength(1);
      expect(received[0].gateId).toBe('GATE_CODEGEN');
      expect(received[0].decision).toBe('reject');
      expect(received[0].nextPhase).toBe('TEST_GEN');
    });

    it('resolves the enterGate Promise with "reject"', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      const decision = await gatePromise;
      expect(decision).toBe('reject');
    });
  });

  // -------------------------------------------------------------------------
  // Error cases
  // -------------------------------------------------------------------------

  describe('error cases', () => {
    it('throws when resolveGate is called without a prior enterGate', async () => {
      await expect(
        manager.resolveGate('GATE_CODEGEN', 'approve'),
      ).rejects.toThrow(/No pending gate for 'GATE_CODEGEN'/);
    });

    it('throws when resolveGate is called twice for the same gate', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      // Second call — pending entry has been cleaned up.
      await expect(
        manager.resolveGate('GATE_CODEGEN', 'approve'),
      ).rejects.toThrow(/No pending gate for 'GATE_CODEGEN'/);
    });
  });

  // -------------------------------------------------------------------------
  // isApproved
  // -------------------------------------------------------------------------

  describe('isApproved', () => {
    it('returns false when the gate has not been entered', () => {
      expect(manager.isApproved('GATE_CODEGEN')).toBe(false);
    });

    it('returns false while the gate is pending', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      expect(manager.isApproved('GATE_CODEGEN')).toBe(false);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
    });

    it('returns false after rejection', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      await gatePromise;
      expect(manager.isApproved('GATE_CODEGEN')).toBe(false);
    });

    it('returns true after approval', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
      expect(manager.isApproved('GATE_CODEGEN')).toBe(true);
    });

    it('tracks each gate independently', async () => {
      const p1 = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await p1;

      // GATE_GITHUB has not been entered yet.
      expect(manager.isApproved('GATE_CODEGEN')).toBe(true);
      expect(manager.isApproved('GATE_GITHUB')).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // assertApproved
  // -------------------------------------------------------------------------

  describe('assertApproved', () => {
    it('does not throw after the gate is approved', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;

      expect(() => manager.assertApproved('GATE_CODEGEN')).not.toThrow();
    });

    it('throws when the gate has not been entered', () => {
      expect(() => manager.assertApproved('GATE_CODEGEN')).toThrow(
        /Gate 'GATE_CODEGEN' has not been approved/,
      );
    });

    it('throws while the gate is pending', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      expect(() => manager.assertApproved('GATE_CODEGEN')).toThrow(
        /Gate 'GATE_CODEGEN' has not been approved/,
      );
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await gatePromise;
    });

    it('throws after the gate is rejected', async () => {
      const gatePromise = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'reject');
      await gatePromise;

      expect(() => manager.assertApproved('GATE_CODEGEN')).toThrow(
        /Gate 'GATE_CODEGEN' has not been approved/,
      );
    });

    it('throws for GATE_GITHUB when GATE_CODEGEN is approved but GATE_GITHUB is not', async () => {
      const p1 = manager.enterGate('GATE_CODEGEN', SUMMARY);
      await manager.resolveGate('GATE_CODEGEN', 'approve');
      await p1;

      expect(() => manager.assertApproved('GATE_GITHUB')).toThrow(
        /Gate 'GATE_GITHUB' has not been approved/,
      );
    });
  });
});
