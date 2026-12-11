import { createHash } from 'node:crypto';
// Persisted fixture reused from overseer service.test.ts; no authorization functions are mocked.
import { getDatabase } from '@archon/core/db/connection';
import type { M31ActionPermit } from '@archon/overseer/m31-substrate';
const POLICY_DIGEST = 'a'.repeat(64);
const VERIFIER_DIGEST = 'b'.repeat(64);
export async function seedPersistentPermit(
  suffix: string,
  actionKind: 'MERGE' | 'STAGING_MUTATION',
  capability: 'merge' | 'escalation'
): Promise<M31ActionPermit> {
  const db = getDatabase();
  const now = Date.now();
  const createdAt = new Date(now - 30_000).toISOString();
  const expiresAt = new Date(now + 300_000).toISOString();
  const snapshotId = `snapshot-${suffix}`;
  const proposalId = `proposal-${suffix}`;
  const executionId = `execution-${suffix}`;
  const canonicalCapability = `overseer.m31.${actionKind.toLowerCase()}`;

  await db.query(
    `INSERT INTO overseer_m31_snapshots (
      snapshot_id, schema_version, repository, capture_started_at, capture_completed_at,
      operator_actor, operator_model, read_only_query_method, base_branch, base_sha,
      artifact_path, git_object_format, evidence_git_blob, mutation_attempted,
      mutation_succeeded, fusion_calls_attempted, fusion_calls_succeeded
    ) VALUES ($1, 'v1', $2, $3, $3, 'test', 'test', 'unit-test', 'dev', $4,
      $5, 'sha1', $6, 0, 0, 0, 0)`,
    [
      snapshotId,
      'thinmansoftware/bdc-harness',
      createdAt,
      'a'.repeat(40),
      `artifacts/${suffix}.json`,
      createHash('sha1').update(suffix).digest('hex'),
    ]
  );
  await db.query(
    `INSERT INTO overseer_m31_action_proposals (
      proposal_id, repository, pr_number, head_sha, base_branch, base_sha,
      snapshot_id, evidence_path, evidence_git_blob, action_kind,
      action_parameters_json, actor, created_at, expires_at, execution_id,
      capability, policy_digest, verifier_registry_digest
    ) VALUES ($1, $2, 42, $3, 'dev', $4, $5, $6, $7, $8, '{}', 'test',
      $9, $10, $11, $12, $13, $14)`,
    [
      proposalId,
      'thinmansoftware/bdc-harness',
      'c'.repeat(40),
      'a'.repeat(40),
      snapshotId,
      `artifacts/${suffix}.json`,
      createHash('sha1').update(suffix).digest('hex'),
      actionKind,
      createdAt,
      expiresAt,
      executionId,
      canonicalCapability,
      POLICY_DIGEST,
      VERIFIER_DIGEST,
    ]
  );
  await db.query(
    `UPDATE overseer_capability_state
     SET action_enabled = 1, circuit_state = 'closed', circuit_reason = NULL,
       circuit_opened_at = NULL, policy_digest = $1, verifier_registry_digest = $2,
       updated_at = $3, updated_by = 'test'
     WHERE capability = $4`,
    [POLICY_DIGEST, VERIFIER_DIGEST, createdAt, capability]
  );

  return {
    permit_id: `permit-${suffix}`,
    proposal_id: proposalId,
    execution_id: executionId,
    repository: 'thinmansoftware/bdc-harness',
    pr_number: 42,
    head_sha: 'c'.repeat(40),
    base_branch: 'dev',
    base_sha: 'a'.repeat(40),
    snapshot_id: snapshotId,
    action_kind: actionKind,
    capability: canonicalCapability,
    issued_at: new Date(now - 1_000).toISOString(),
    valid_until: new Date(now + 60_000).toISOString(),
  };
}
