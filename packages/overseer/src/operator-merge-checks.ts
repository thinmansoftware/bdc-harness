import { latestAttemptPerCheck, type RecheckCheckRun } from './pr-review-check-ingest';

interface ClassicCheck {
  readonly context: string;
  readonly app_id: number | null;
}

interface RulesetCheck {
  readonly context: string;
  readonly integration_id: number | null;
}

interface PolicyCheck {
  readonly context: string;
  readonly appId: number;
}

interface ExactHeadCheckRun extends RecheckCheckRun {
  readonly head_sha: string;
  readonly app?: RecheckCheckRun['app'] & { readonly id?: number };
}

interface OperatorMergeCheckEvidence {
  readonly head: string;
  // Readers must return null on incomplete or unreadable evidence, even when a page was received.
  readonly classic: readonly ClassicCheck[] | null;
  readonly activeRulesets: readonly RulesetCheck[] | null;
  readonly accountablePolicy: readonly PolicyCheck[] | null;
  readonly runs: readonly ExactHeadCheckRun[] | null;
}

export function verifyOperatorMergeChecks(
  input: OperatorMergeCheckEvidence
):
  | { readonly ok: true; readonly checks: readonly PolicyCheck[] }
  | { readonly ok: false; readonly reason: string } {
  if (!/^[a-f0-9]{40}$/.test(input.head)) return { ok: false, reason: 'invalid_head' };
  if (!input.classic || !input.activeRulesets || !input.accountablePolicy || !input.runs) {
    return { ok: false, reason: 'incomplete_required_check_evidence' };
  }

  const checkSources = [
    ...input.classic.map(({ context, app_id }) => ({ context, appId: app_id })),
    ...input.activeRulesets.map(({ context, integration_id }) => ({
      context,
      appId: integration_id,
    })),
    ...input.accountablePolicy,
  ];
  const producers = new Map<string, PolicyCheck>();
  for (const check of checkSources) {
    if (
      typeof check.context !== 'string' ||
      !check.context.trim() ||
      typeof check.appId !== 'number' ||
      !Number.isSafeInteger(check.appId) ||
      check.appId <= 0
    ) {
      return { ok: false, reason: 'invalid_required_check_or_producer' };
    }
    const name = check.context.trim().toLowerCase();
    const prior = producers.get(name);
    if (prior && prior.appId !== check.appId) {
      return { ok: false, reason: `conflicting_required_check_producer:${name}` };
    }
    producers.set(name, { context: check.context.trim(), appId: check.appId });
  }
  if (!producers.size) return { ok: false, reason: 'empty_required_check_inventory' };

  for (const [name, check] of producers) {
    const matches = latestAttemptPerCheck(
      input.runs.filter(
        run =>
          run.head_sha === input.head &&
          run.app?.id === check.appId &&
          run.name?.trim().toLowerCase() === name
      )
    );
    if (
      !matches.length ||
      matches.some(run => run.status !== 'completed' || run.conclusion !== 'success')
    ) {
      return { ok: false, reason: `required_check_not_green:${name}` };
    }
  }
  return { ok: true, checks: [...producers.values()] };
}
