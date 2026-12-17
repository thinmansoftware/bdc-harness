import { expect, test } from 'bun:test';
import { verifyOperatorMergeChecks } from './operator-merge-checks';

const head = 'a'.repeat(40);
const appId = 15368;
const run = (name: string, conclusion = 'success') => ({
  head_sha: head,
  name,
  app: { id: appId, slug: 'github-actions' },
  status: 'completed',
  conclusion,
});

const evidence = {
  head,
  classic: [
    { context: 'Gitleaks', app_id: appId },
    { context: 'spec-council-clearance', app_id: appId },
  ],
  activeRulesets: [
    { context: 'Gitleaks', integration_id: appId },
    { context: 'spec-council-clearance', integration_id: appId },
    { context: 'source-size-cap', integration_id: appId },
  ],
  accountablePolicy: [{ context: 'policy-check', appId }],
  runs: [
    run('Gitleaks'),
    run('spec-council-clearance'),
    run('source-size-cap'),
    run('policy-check'),
  ],
};

test('requires the full union, including ruleset-only and accountable-policy checks', () => {
  const verified = verifyOperatorMergeChecks(evidence);
  expect(verified.ok && verified.checks.map(check => check.context)).toEqual([
    'Gitleaks',
    'spec-council-clearance',
    'source-size-cap',
    'policy-check',
  ]);
  expect(
    verifyOperatorMergeChecks({
      ...evidence,
      runs: [...evidence.runs.slice(0, 2), run('source-size-cap', 'failure'), run('policy-check')],
    })
  ).toEqual({ ok: false, reason: 'required_check_not_green:source-size-cap' });
  expect(verifyOperatorMergeChecks({ ...evidence, runs: evidence.runs.slice(0, 3) })).toEqual({
    ok: false,
    reason: 'required_check_not_green:policy-check',
  });
});

test('fails closed on incomplete evidence and conflicting producers', () => {
  for (const name of ['classic', 'activeRulesets', 'accountablePolicy', 'runs'] as const) {
    expect(verifyOperatorMergeChecks({ ...evidence, [name]: null })).toEqual({
      ok: false,
      reason: 'incomplete_required_check_evidence',
    });
  }
  expect(
    verifyOperatorMergeChecks({
      ...evidence,
      accountablePolicy: [{ context: 'Gitleaks', appId: 7 }],
    })
  ).toEqual({ ok: false, reason: 'conflicting_required_check_producer:gitleaks' });
});

test('same-name checks from another producer or head cannot replace the required run', () => {
  expect(
    verifyOperatorMergeChecks({
      ...evidence,
      runs: [
        run('Gitleaks'),
        run('spec-council-clearance'),
        { ...run('source-size-cap'), app: { id: 7, slug: 'different-app' } },
        { ...run('source-size-cap'), head_sha: 'b'.repeat(40) },
        run('policy-check'),
      ],
    })
  ).toEqual({ ok: false, reason: 'required_check_not_green:source-size-cap' });
});
