import { readFile } from 'node:fs/promises';
import { BUNDLED_GIT_COMMIT } from '@archon/paths';
import { BUNDLED_WORKFLOWS } from '../defaults/bundled-defaults';
import { parseWorkflow } from '../loader';
import type { WorkflowDefinition } from '../schemas';
import { hashWorkflowDefinition } from './runtime-revisions';

export const UNBOUND_PHASE1 = 'lane_unbound_phase1: retired until bound by a later WO';
export const PHASE_ADMISSION_PATH = '/.archon/github-write-boundary.json';

export function validateGitHubWriteAdmission(
  value: unknown,
  activeSha: string,
  modelEnv: Record<string, string> = {}
): void {
  if (
    Object.keys(modelEnv).some(key =>
      /GITHUB_WRITE_BOUNDARY|GITHUB_WRITE_PHASE|PHASE1_ADMISSION|ARCHON_RUNTIME_IMAGE_REVISION/.test(
        key.toUpperCase()
      )
    )
  ) {
    throw new Error('github_write_phase_model_override');
  }
  if (!value || typeof value !== 'object') throw new Error('github_write_phase_missing');
  const record = value as Record<string, unknown>;
  if (!/^[0-9a-f]{40}$/.test(activeSha) || record.build_sha !== activeSha) {
    throw new Error('github_write_phase_stale');
  }
  if (record.phase !== 1) throw new Error('github_write_phase_not_admitted');
}

export async function assertGitHubWriteAdmission(
  workflow: WorkflowDefinition,
  modelEnv: Record<string, string> = {},
  server: { read: () => Promise<unknown>; activeSha: string } = {
    read: async () => JSON.parse(await readFile(PHASE_ADMISSION_PATH, 'utf8')) as unknown,
    activeSha: process.env.ARCHON_RUNTIME_IMAGE_REVISION ?? BUNDLED_GIT_COMMIT,
  }
): Promise<void> {
  if (!workflow.name.startsWith('bdc-feature-development')) return;
  if (workflow.name !== 'bdc-feature-development') throw new Error(UNBOUND_PHASE1);
  let admission: unknown;
  try {
    admission = await server.read();
  } catch {
    throw new Error('github_write_phase_missing_or_invalid');
  }
  validateGitHubWriteAdmission(admission, server.activeSha, modelEnv);
  if (['on', 'shadow'].includes(process.env.OVERSEER_OWNER_ROUTING ?? 'off')) {
    throw new Error('github_write_phase1_owner_routing_must_be_off');
  }
  const expected = parseWorkflow(
    BUNDLED_WORKFLOWS['bdc-feature-development'] ?? '',
    'bdc-feature-development.yaml'
  );
  if (
    !expected.workflow ||
    hashWorkflowDefinition(expected.workflow) !== hashWorkflowDefinition(workflow)
  ) {
    throw new Error('github_write_workflow_binding_mismatch');
  }
}
