import { createCredentialFreeBashRunner } from './credential-free-bash';
/**
 * WorkflowStore adapter -- bridges @archon/core DB modules to the
 * IWorkflowStore trait defined in @archon/workflows.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import type { WorkflowConfig, WorkflowDeps } from '@archon/workflows/deps';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import type { MergedConfig } from '../config/config-types';
import * as workflowDb from '../db/workflows';
import * as workflowEventDb from '../db/workflow-events';
import * as codebaseDb from '../db/codebases';
import * as envVarDb from '../db/env-vars';
import { getAgentProvider } from '@archon/providers';
import { loadConfig as loadMergedConfig } from '../config/config-loader';
import { createLogger } from '@archon/paths';
import { freezeWorkOrderSource } from './work-order-source';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertFrozenSpecAllowedForCode,
  assertPinnedSpecAllowedForCode,
  isCauldronForCodeOn,
} from './cauldron-for-code';

// Compile-time assertion: MergedConfig must remain a structural subtype of WorkflowConfig.
// If MergedConfig drifts from WorkflowConfig, this line becomes a type error.
const assertConfigCompat: WorkflowConfig = {} as MergedConfig;
void assertConfigCompat;

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('workflow.store-adapter');
  return cachedLog;
}

export function createWorkflowStore(): IWorkflowStore {
  return {
    createWorkflowRun: workflowDb.createWorkflowRun,
    activatePendingWorkflowRun: workflowDb.activatePendingWorkflowRun,
    getWorkflowRun: workflowDb.getWorkflowRun,
    getActiveWorkflowRunByPath: workflowDb.getActiveWorkflowRunByPath,
    findResumableRun: workflowDb.findResumableRun,
    failOrphanedRuns: workflowDb.failOrphanedRuns,
    listPendingWorkflowRunsBefore: workflowDb.listPendingWorkflowRunsBefore,
    listStaleRunningWorkflowRunsBefore: workflowDb.listStaleRunningWorkflowRunsBefore,
    orphanPendingWorkflowRun: workflowDb.orphanPendingWorkflowRun,
    failStaleRunningWorkflowRun: workflowDb.failStaleRunningWorkflowRun,
    resumeWorkflowRun: workflowDb.resumeWorkflowRun,
    updateWorkflowRun: workflowDb.updateWorkflowRun,
    updateWorkflowActivity: workflowDb.updateWorkflowActivity,
    // DB returns string | null; IWorkflowStore declares WorkflowRunStatus | null.
    // The remote_agent_workflow_runs.status column is constrained to valid enum values
    // in SQL, so this cast is safe as long as the column constraint matches WorkflowRunStatus.
    getWorkflowRunStatus: id =>
      workflowDb.getWorkflowRunStatus(id) as Promise<WorkflowRunStatus | null>,
    completeWorkflowRun: workflowDb.completeWorkflowRun,
    failWorkflowRun: workflowDb.failWorkflowRun,
    pauseWorkflowRun: workflowDb.pauseWorkflowRun,
    cancelWorkflowRun: workflowDb.cancelWorkflowRun,
    createRunAuthority: workflowDb.createRunAuthority,
    getRunAuthority: workflowDb.getRunAuthority,
    claimRunLease: workflowDb.claimRunLease,
    heartbeatRunLease: workflowDb.heartbeatRunLease,
    releaseRunLease: workflowDb.releaseRunLease,
    listExpiredRunLeases: workflowDb.listExpiredRunLeases,
    listUnreleasedTerminalRunLeases: workflowDb.listUnreleasedTerminalRunLeases,
    releaseTerminalRunLease: workflowDb.releaseTerminalRunLease,
    listWorkflowRunsByWorkingPath: workflowDb.listWorkflowRunsByWorkingPath,
    interruptExpiredRunLease: workflowDb.interruptExpiredRunLease,
    createProviderAttempt: workflowDb.createProviderAttempt,
    completeProviderAttempt: workflowDb.completeProviderAttempt,
    listProviderAttempts: workflowDb.listProviderAttempts,
    upsertRunOutcome: workflowDb.upsertRunOutcome,
    getRunOutcome: workflowDb.getRunOutcome,
    scheduleProviderWait: workflowDb.scheduleProviderWait,
    listDueProviderWaits: workflowDb.listDueProviderWaits,
    claimProviderWait: workflowDb.claimProviderWait,
    releaseProviderWaitClaim: workflowDb.releaseProviderWaitClaim,
    cancelProviderWaits: workflowDb.cancelProviderWaits,
    completeProviderWait: workflowDb.completeProviderWait,
    createSupervisorIncident: workflowDb.createSupervisorIncident,
    appendSupervisorObservation: workflowDb.appendSupervisorObservation,
    listSupervisorObservations: workflowDb.listSupervisorObservations,
    claimSupervisorRepairLease: workflowDb.claimSupervisorRepairLease,
    heartbeatSupervisorRepairLease: workflowDb.heartbeatSupervisorRepairLease,
    authorizeSupervisorMutation: workflowDb.authorizeSupervisorMutation,
    reserveSupervisorAction: workflowDb.reserveSupervisorAction,
    finalizeSupervisorAction: workflowDb.finalizeSupervisorAction,
    appendSupervisorAction: workflowDb.appendSupervisorAction,
    releaseSupervisorRepairLease: workflowDb.releaseSupervisorRepairLease,
    createWorkflowEvent: async (data): Promise<void> => {
      try {
        await workflowEventDb.createWorkflowEvent(data);
      } catch (err) {
        // Belt-and-suspenders: workflowEventDb.createWorkflowEvent already catches internally,
        // but this wrapper guarantees the IWorkflowStore non-throwing contract at the boundary.
        getLog().error(
          { err: err as Error, eventType: data.event_type, runId: data.workflow_run_id },
          'workflow_event_create_unexpected_throw'
        );
      }
    },
    createDurableWorkflowEvent: workflowEventDb.createDurableWorkflowEvent,
    listWorkflowEvents: workflowEventDb.listWorkflowEvents,
    getCompletedDagNodeOutputs: workflowEventDb.getCompletedDagNodeOutputs,
    getCodebase: codebaseDb.getCodebase,
    getCodebaseEnvVars: envVarDb.getCodebaseEnvVars,
  };
}

/**
 * Create the canonical WorkflowDeps for the workflow engine.
 * Single construction point -- avoids duplicating the wiring across callers.
 */
export function createWorkflowDeps(): WorkflowDeps {
  const store = createWorkflowStore();
  return {
    store,
    runCredentialFreeBashNode: createCredentialFreeBashRunner(store),
    getAgentProvider,
    loadConfig: loadMergedConfig,
    // bdc-xo#7161: a run the executor freezes itself (no dispatch-time source)
    // gets the same Cauldron-for-code check on its frozen spec bytes.
    freezeWorkOrderSource: async (
      policy,
      userMessage
    ): ReturnType<typeof freezeWorkOrderSource> => {
      const frozen = await freezeWorkOrderSource(policy, userMessage);
      assertFrozenSpecAllowedForCode(frozen);
      return frozen;
    },
    // bdc-xo#7161: a resume keeps its stored authority and skips the freeze, so
    // it gets the same check on the frozen spec bytes it is pinned to.
    checkResumeAuthority: async ({ woId, specHash, artifactsDir }): Promise<void> => {
      if (isCauldronForCodeOn()) return;
      const specBytes = await readFile(join(artifactsDir, 'authority', 'work-order.md')).catch(
        () => null
      );
      assertPinnedSpecAllowedForCode({ woId, specHash, specBytes });
    },
  };
}
