import { BUNDLED_WORKFLOWS } from '@archon/workflows/defaults';
import type { CanaryPlan, CanaryReduction } from './types';
import { staticOnlyVerdict } from './layer3-policy';

/** Shipped feature lanes, derived from bundled keys. Not a bare startsWith. */
const SHIPPED_FEATURE_LANE_NAME = /^bdc-feature-development(-[a-z0-9-]+)?$/;

const shippedFeatureLaneNames = Object.keys(BUNDLED_WORKFLOWS)
  .filter(name => SHIPPED_FEATURE_LANE_NAME.test(name))
  .sort();

export function reduceCanaryPlan(plan: CanaryPlan, level: 0 | 1 = 1): CanaryReduction {
  const failed: { reason: string; evidence: string }[] = [];
  const blocked: { reason: string; evidence: string }[] = [];

  if (plan.snapshot.codebase.canonicalRemote !== plan.manifest.environment.canonicalRemote) {
    failed.push({ reason: 'canonical_remote_mismatch', evidence: 'snapshot:codebase' });
  }
  if (plan.snapshot.codebase.baseBranch !== plan.manifest.environment.baseBranch) {
    failed.push({ reason: 'base_branch_mismatch', evidence: 'snapshot:codebase' });
  }
  for (const route of plan.directRoutes) {
    if (route.matches.length === 0) {
      failed.push({ reason: 'lane_missing', evidence: `workflow:${route.lane}` });
    } else if (route.matches.length > 1) {
      failed.push({ reason: 'lane_duplicate', evidence: `workflow:${route.lane}` });
    }
    if (route.matches.some(workflow => workflow.capabilityIssues.length > 0)) {
      failed.push({ reason: 'capability_mismatch', evidence: `workflow:${route.lane}` });
    }
  }
  if (plan.snapshot.loaderErrors.length > 0) {
    failed.push({ reason: 'workflow_loader_error', evidence: 'snapshot:loaderErrors' });
  }
  if (level === 1) {
    for (const route of plan.conductorRoutes) {
      if (route.tier !== route.expectedTier || route.workflowName !== route.expectedWorkflow) {
        failed.push({ reason: 'conductor_route_mismatch', evidence: `probe:${route.probeId}` });
      }
    }
  }
  // Provenance only. Byte-identical global or project YAML still fails, and a
  // renamed override cannot hide a missing shipped name. Runs at both levels.
  for (const name of shippedFeatureLaneNames) {
    const sources = plan.snapshot.workflows
      .filter(workflow => workflow.name === name)
      .map(workflow => workflow.source);
    const onlySource = sources[0];
    if (sources.length === 1 && onlySource === 'bundled') continue;
    const evidence =
      sources.length === 0
        ? `workflow:${name}:missing`
        : sources.length === 1
          ? `workflow:${name}:source:${onlySource}`
          : `workflow:${name}:sources:${sources.join(',')}`;
    failed.push({ reason: 'bundled_lane_override', evidence });
  }
  if (!plan.snapshot.revisions.runtimeImageRevision?.trim()) {
    blocked.push({
      reason: 'runtime_image_revision_missing',
      evidence: 'snapshot:revisions',
    });
  }
  if (plan.snapshot.drain.mode === 'draining') {
    blocked.push({ reason: 'cauldron_draining', evidence: 'snapshot:drain' });
  }

  const findings = failed.length > 0 ? failed : blocked;
  return {
    verdict: failed.length > 0 ? 'failed' : blocked.length > 0 ? 'blocked' : staticOnlyVerdict(),
    reasonCodes: [...new Set(findings.map(finding => finding.reason))],
    evidenceRefs: [...new Set(findings.map(finding => finding.evidence))],
    reasonClass: failed.length > 0 || blocked.length > 0 ? 'infra' : 'static',
  };
}
