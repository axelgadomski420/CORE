import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from './providers.js';
import { advanceMission } from './missions.js';

/**
 * MissionWorkflow — the production step driver (Stage CF-2).
 *
 * One Workflow instance per mission (instance id = mission id, params
 * = { missionId }). The instance is a thin durable loop over the D1
 * engine: each `step.do` performs exactly one `advanceMission` (one
 * step attempt, checkpointed in D1 by the engine itself), so Workflow
 * step accounting and the D1 daily step budget describe the same
 * units. The Workflow holds NO mission state of its own — restart,
 * hibernation or replay re-reads mission_steps from D1.
 *
 * Approval: when the engine reports `waiting_approval`, the instance
 * parks in `step.waitForEvent('approval-decision')`. The API records
 * the decision in D1 first and then sends the event; events sent
 * before the instance reaches the wait are buffered by the platform
 * (official Workflows semantics), and after waking the loop simply
 * advances again — the engine reads the decision from D1, so the
 * event is a wake-up signal, not the decision channel. A 24 h wait
 * timeout is caught and re-entered (the engine still reports
 * waiting_approval), which keeps the wait effectively open-ended
 * without pretending the platform timeout does not exist.
 */
export class MissionWorkflow extends WorkflowEntrypoint<Env, { missionId: string }> {
  async run(event: Readonly<WorkflowEvent<{ missionId: string }>>, step: WorkflowStep): Promise<{ outcome: string }> {
    const missionId = event.payload.missionId;
    for (let i = 0; i < 1000; i++) {
      const outcome = await step.do(`advance-${i}`, async () => advanceMission(this.env, missionId));
      if (outcome === 'waiting_approval') {
        try {
          await step.waitForEvent(`approval-${i}`, { type: 'approval-decision', timeout: '24 hours' });
        } catch {
          // Timeout (or platform error): loop back — advanceMission
          // re-reads the decision from D1 and either proceeds or
          // parks again. The mission state stays honest either way.
        }
        continue;
      }
      if (outcome !== 'advanced') return { outcome };
    }
    return { outcome: 'driver_limit' };
  }
}
