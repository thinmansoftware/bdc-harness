import { expect, test } from 'bun:test';
import { buildCanaryPlan } from './planner';
import { reduceCanaryPlan } from './reducer';
import { baseSnapshot, manifest, snapshot } from './test-fixtures';

const sevenLanes = baseSnapshot.workflows.slice(0, 7);
const duplicateLane = [...baseSnapshot.workflows, baseSnapshot.workflows[0]!];
const loaderError = {
  filename: 'broken.yaml',
  error: 'invalid',
  errorType: 'validation_error' as const,
};
const badCapabilityLane = {
  ...baseSnapshot.workflows[0]!,
  capabilityIssues: ['provider_execution_capability_mismatch'],
};

test.each([
  ['missing lane', snapshot({ workflows: sevenLanes }), 'failed', 'lane_missing'],
  ['duplicate lane', snapshot({ workflows: duplicateLane }), 'failed', 'lane_duplicate'],
  ['loader error', snapshot({ loaderErrors: [loaderError] }), 'failed', 'workflow_loader_error'],
  [
    'capability mismatch',
    snapshot({ workflows: [badCapabilityLane, ...baseSnapshot.workflows.slice(1)] }),
    'failed',
    'capability_mismatch',
  ],
  [
    'wrong remote',
    snapshot({ codebase: { ...baseSnapshot.codebase, canonicalRemote: 'other/repo' } }),
    'failed',
    'canonical_remote_mismatch',
  ],
  [
    'unknown image',
    snapshot({ revisions: { ...baseSnapshot.revisions, runtimeImageRevision: null } }),
    'blocked',
    'runtime_image_revision_missing',
  ],
  [
    'empty image revision',
    snapshot({ revisions: { ...baseSnapshot.revisions, runtimeImageRevision: '' } }),
    'blocked',
    'runtime_image_revision_missing',
  ],
  [
    'draining',
    snapshot({ drain: { ...baseSnapshot.drain, mode: 'draining' } }),
    'blocked',
    'cauldron_draining',
  ],
] as const)('%s', (_name, input, verdict, reason) => {
  const report = reduceCanaryPlan(buildCanaryPlan(manifest, input));
  expect(report.verdict).toBe(verdict);
  expect(report.reasonCodes).toContain(reason);
  expect(report.evidenceRefs.length).toBeGreaterThan(0);
});

test('reports static_only for a complete clean snapshot without probe evidence', () => {
  const result = reduceCanaryPlan(buildCanaryPlan(manifest, baseSnapshot));
  expect(result).toEqual({
    verdict: 'static_only',
    reasonCodes: [],
    evidenceRefs: [],
    reasonClass: 'static',
  });
});

test('failed takes precedence over blocked', () => {
  const input = snapshot({
    workflows: sevenLanes,
    revisions: { ...baseSnapshot.revisions, runtimeImageRevision: null },
  });
  expect(reduceCanaryPlan(buildCanaryPlan(manifest, input)).verdict).toBe('failed');
});

test('Level 0 ignores conductor routing while Level 1 evaluates it', () => {
  const input = snapshot({ ladder: { tiers: [] } });
  const plan = buildCanaryPlan(manifest, input);
  expect(reduceCanaryPlan(plan, 0).verdict).toBe('static_only');
  expect(reduceCanaryPlan(plan, 1).reasonCodes).toContain('conductor_route_mismatch');
});

function withWorkflow(
  name: string,
  patch: Partial<(typeof baseSnapshot.workflows)[number]>
): ReturnType<typeof snapshot> {
  return snapshot({
    workflows: baseSnapshot.workflows.map(workflow =>
      workflow.name === name ? { ...workflow, ...patch } : workflow
    ),
  });
}

test.each([0, 1] as const)('level %d fails a global override of a shipped feature lane', level => {
  const result = reduceCanaryPlan(
    buildCanaryPlan(manifest, withWorkflow('bdc-feature-development', { source: 'global' })),
    level
  );
  expect(result.verdict).toBe('failed');
  expect(result.reasonCodes).toEqual(['bundled_lane_override']);
  expect(result.evidenceRefs).toEqual(['workflow:bdc-feature-development:source:global']);
});

test.each([0, 1] as const)(
  'level %d fails a project override of non-manifest bdc-feature-development-cursor',
  level => {
    const input = withWorkflow('bdc-feature-development-cursor', { source: 'project' });
    const cursor = input.workflows.find(
      workflow => workflow.name === 'bdc-feature-development-cursor'
    );
    expect(cursor?.revision).toBe('sha256:bdc-feature-development-cursor');
    const result = reduceCanaryPlan(buildCanaryPlan(manifest, input), level);
    expect(result.verdict).toBe('failed');
    expect(result.reasonCodes).toEqual(['bundled_lane_override']);
    expect(result.evidenceRefs).toEqual(['workflow:bdc-feature-development-cursor:source:project']);
  }
);

test.each([0, 1] as const)('level %d fails when a shipped feature lane name is missing', level => {
  const result = reduceCanaryPlan(
    buildCanaryPlan(
      manifest,
      snapshot({
        workflows: baseSnapshot.workflows.filter(
          workflow => workflow.name !== 'bdc-feature-development-astra'
        ),
      })
    ),
    level
  );
  expect(result.verdict).toBe('failed');
  expect(result.reasonCodes).toEqual(['bundled_lane_override']);
  expect(result.evidenceRefs).toEqual(['workflow:bdc-feature-development-astra:missing']);
});

test.each([0, 1] as const)(
  'level %d fails duplicate shipped-lane rows and records every source',
  level => {
    const cursor = baseSnapshot.workflows.find(
      workflow => workflow.name === 'bdc-feature-development-cursor'
    );
    expect(cursor).toBeDefined();
    const result = reduceCanaryPlan(
      buildCanaryPlan(
        manifest,
        snapshot({
          workflows: [...baseSnapshot.workflows, { ...cursor!, source: 'project' }],
        })
      ),
      level
    );
    expect(result.verdict).toBe('failed');
    expect(result.reasonCodes).toEqual(['bundled_lane_override']);
    expect(result.evidenceRefs).toEqual([
      'workflow:bdc-feature-development-cursor:sources:bundled,project',
    ]);
  }
);

test.each([0, 1] as const)(
  'level %d accepts bundled shipped lanes and an unrelated project workflow',
  level => {
    const result = reduceCanaryPlan(buildCanaryPlan(manifest, baseSnapshot), level);
    expect(result.verdict).toBe('static_only');
    expect(result.reasonCodes).not.toContain('bundled_lane_override');
    expect(
      baseSnapshot.workflows.find(workflow => workflow.name === 'bdc-multi-stage-development')
        ?.source
    ).toBe('project');
  }
);
