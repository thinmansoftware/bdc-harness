import { reduceRunOutcome } from './outcome-reducer';
import { stripRemoteUserinfo } from './run-authority';
import type { IWorkflowStore, WorkflowEventRecord } from '../store';
import type {
  ExecutionState,
  RecoveryState,
  RouteState,
  RunAuthorityRecord,
  RunOutcome,
  ValidationState,
} from './types';

export type GitChangeStatus = 'A' | 'M' | 'D' | 'R';

export interface GitChangeEvidence {
  readonly status: GitChangeStatus;
  readonly path: string;
  readonly previousPath?: string;
}

export interface GitEvidence {
  readonly headSha: string;
  readonly headBranch: string;
  readonly originRemote: string;
  readonly mergeBaseSha: string;
  readonly behindBy: number;
  readonly changes: readonly GitChangeEvidence[];
}

export interface RequiredCheckEvidence {
  readonly name: string;
  readonly state: 'passed' | 'failed' | 'indeterminate';
}

export interface PullRequestEvidence {
  readonly url: string;
  readonly number: number;
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
  readonly draft: boolean;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly files: readonly string[];
  readonly requiredChecks: readonly RequiredCheckEvidence[];
}

export interface GateEvidence {
  readonly id: string;
  readonly required: boolean;
  readonly state: ValidationState;
  readonly evidence?: string;
}

export interface MechanicalEvidenceInput {
  readonly authority: RunAuthorityRecord;
  readonly executionState: ExecutionState;
  readonly recoveryState: RecoveryState;
  readonly routeState: RouteState;
  readonly git: GitEvidence;
  readonly pullRequest: PullRequestEvidence | null;
  readonly gates: readonly GateEvidence[];
  readonly verifiedNoop?: boolean;
  readonly acceptAdvancedBase?: boolean;
  readonly repairScopeReanchored?: boolean;
  readonly repairLeaseSha?: string;
  readonly repairPullNumber?: number;
}

export interface CollectedMechanicalEvidence extends MechanicalEvidenceInput {
  readonly scopeValid: boolean;
  readonly pullRequestReady: boolean;
  readonly outcome: RunOutcome;
}

export interface EvidenceCommandResult {
  readonly stdout: string;
  readonly stderr?: string;
}

export type EvidenceCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string
) => Promise<EvidenceCommandResult>;

export interface RuntimeEvidenceRequest {
  readonly runId: string;
  readonly cwd: string;
  readonly executionState: ExecutionState;
  readonly recoveryState: RecoveryState;
  readonly routeState: RouteState;
  readonly requiredGateIds: readonly string[];
}

function normalizedPaths(paths: readonly string[]): readonly string[] {
  return [...new Set(paths.map(path => path.trim()).filter(Boolean))].sort();
}

function pathsEqual(left: readonly string[], right: readonly string[]): boolean {
  const normalizedLeft = normalizedPaths(left);
  const normalizedRight = normalizedPaths(right);
  return (
    normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index])
  );
}

function normalizedRemote(remote: string): string {
  // Compare sanitized identities: a stored authority may hold the origin with its
  // https userinfo removed (WO-HARNESS-RUN-BASE-AUTHORITY-02).
  return stripRemoteUserinfo(remote)
    .trim()
    .replace(/\/?\.git$/i, '')
    .replace(/\/$/, '')
    .toLowerCase();
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function requiredGateState(gates: readonly GateEvidence[]): ValidationState {
  const required = gates.filter(gate => gate.required);
  if (required.length === 0) return 'not_run';
  if (required.some(gate => gate.state === 'failed')) return 'failed';
  if (required.some(gate => gate.state === 'indeterminate' || gate.state === 'not_run')) {
    return 'indeterminate';
  }
  return 'passed';
}

function repositoryFromRemote(remote: string): string {
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote.trim());
  if (!match?.[1]) throw new Error('scope_authority_missing: GitHub canonicalRemote');
  return match[1];
}

function pullRequestIdentityMatches(
  pullRequest: PullRequestEvidence,
  canonicalRemote: string
): boolean {
  try {
    const expectedRepository = repositoryFromRemote(canonicalRemote).toLowerCase();
    const url = new URL(pullRequest.url);
    const match = /^\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]*)\/?$/.exec(url.pathname);
    return (
      url.protocol === 'https:' &&
      url.hostname.toLowerCase() === 'github.com' &&
      match?.[1]?.toLowerCase() === expectedRepository &&
      Number(match[2]) === pullRequest.number
    );
  } catch {
    return false;
  }
}

export function parseGitNameStatus(output: string): readonly GitChangeEvidence[] {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const fields = line.split('\t');
      const rawStatus = fields[0] ?? '';
      const status = rawStatus[0] as GitChangeStatus | undefined;
      if (!status || !['A', 'M', 'D', 'R'].includes(status)) {
        throw new Error(`gate_scope_mismatch: unsupported git status ${rawStatus}`);
      }
      if (status === 'R') {
        const previousPath = fields[1];
        const path = fields[2];
        if (!previousPath || !path) throw new Error('gate_scope_mismatch: invalid rename');
        return { status, previousPath, path };
      }
      const path = fields[1];
      if (!path) throw new Error(`gate_scope_mismatch: missing path for ${rawStatus}`);
      return { status, path };
    });
}

function gateFromEvents(gateId: string, events: readonly WorkflowEventRecord[]): GateEvidence {
  const event = [...events]
    .reverse()
    .find(candidate => candidate.step_name === gateId && candidate.event_type.startsWith('node_'));
  if (!event || event.event_type === 'node_skipped') {
    return { id: gateId, required: true, state: 'indeterminate' };
  }
  if (event.event_type === 'node_failed') {
    return { id: gateId, required: true, state: 'failed' };
  }
  const gateResult = event.data.gate_result;
  if (typeof gateResult === 'object' && gateResult !== null) {
    const record = gateResult as Record<string, unknown>;
    if (record.outcome === 'fail' || record.passed === false) {
      return { id: gateId, required: true, state: 'failed' };
    }
    if (record.outcome !== 'pass' && record.passed !== true) {
      return { id: gateId, required: true, state: 'indeterminate' };
    }
  }
  const nodeOutput = event.data.node_output;
  if (
    typeof nodeOutput === 'string' &&
    /"status"\s*:\s*"BLOCKED"|NEEDS_REVISION|VALIDATION:\s*(?:FAIL|BLOCKED)/i.test(nodeOutput)
  ) {
    return { id: gateId, required: true, state: 'failed', evidence: nodeOutput };
  }
  return {
    id: gateId,
    required: true,
    state: 'passed',
    ...(typeof nodeOutput === 'string' && nodeOutput.trim()
      ? { evidence: nodeOutput.trim().slice(0, 500) }
      : {}),
  };
}

function parsePullRequest(json: string): PullRequestEvidence | null {
  if (!json.trim()) return null;
  const value = JSON.parse(json) as Record<string, unknown>;
  if (typeof value.url !== 'string' || typeof value.number !== 'number') return null;
  const files = Array.isArray(value.files)
    ? value.files
        .map(file =>
          typeof file === 'object' && file !== null ? (file as Record<string, unknown>).path : null
        )
        .filter((path): path is string => typeof path === 'string')
    : [];
  const rollup = Array.isArray(value.statusCheckRollup) ? value.statusCheckRollup : [];
  const requiredChecks = rollup.map((check, index): RequiredCheckEvidence => {
    const record =
      typeof check === 'object' && check !== null ? (check as Record<string, unknown>) : {};
    const conclusion = stringField(
      record.conclusion ?? record.state ?? record.status
    ).toUpperCase();
    const state = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion)
      ? 'passed'
      : ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED'].includes(conclusion)
        ? 'failed'
        : 'indeterminate';
    const name = stringField(record.name ?? record.context) || `check-${String(index + 1)}`;
    return { name, state };
  });
  return {
    url: value.url,
    number: value.number,
    state: value.state === 'MERGED' || value.state === 'CLOSED' ? value.state : 'OPEN',
    draft: value.isDraft === true,
    baseRef: stringField(value.baseRefName),
    headRef: stringField(value.headRefName),
    headSha: stringField(value.headRefOid),
    files,
    requiredChecks,
  };
}

const REPAIR_TARGET_RAW_LINE = /^REPAIR_TARGET=(.*)$/;
const REPAIR_LEASE_RAW_LINE = /^REPAIR_TARGET_LEASE_SHA=(.*)$/;
const REPAIR_TARGET_VALUE = /^#([1-9][0-9]*)$/;
const REPAIR_LEASE_VALUE = /^[0-9a-fA-F]{40}$/;

// Latest checkout-repair-target completion in this run. Whole lines only.
// The final REPAIR_TARGET= and REPAIR_TARGET_LEASE_SHA= lines control
// authorization. A final REPAIR_TARGET=none, a missing lease, or a final
// lease that is not 40 hex clears an earlier valid pair and yields null.
// REPAIR_TARGET_UPSTREAM= and REPAIR_TARGET_BRANCH= are not targets.
function parseRepairReanchor(
  events: readonly WorkflowEventRecord[]
): { readonly leaseSha: string; readonly pullNumber: number } | null {
  const event = [...events].reverse().find(candidate => {
    return (
      candidate.step_name === 'checkout-repair-target' && candidate.event_type === 'node_completed'
    );
  });
  if (!event) return null;
  const nodeOutput = event.data.node_output;
  if (typeof nodeOutput !== 'string') return null;
  let pullNumber: number | null = null;
  let leaseSha: string | null = null;
  for (const line of nodeOutput.split(/\r?\n/)) {
    const targetRaw = REPAIR_TARGET_RAW_LINE.exec(line);
    if (targetRaw) {
      const targetValue = REPAIR_TARGET_VALUE.exec(targetRaw[1] ?? '');
      const parsed = targetValue?.[1] === undefined ? Number.NaN : Number(targetValue[1]);
      pullNumber = Number.isSafeInteger(parsed) ? parsed : null;
    }
    const leaseRaw = REPAIR_LEASE_RAW_LINE.exec(line);
    if (leaseRaw) {
      const leaseValue = leaseRaw[1] ?? '';
      leaseSha = REPAIR_LEASE_VALUE.test(leaseValue) ? leaseValue : null;
    }
  }
  if (pullNumber === null || leaseSha === null) return null;
  return { leaseSha, pullNumber };
}

async function gitAncestor(
  git: (args: readonly string[]) => Promise<string>,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

// Authority-branch lookup misses when the lane pushes HEAD under a different
// ref. Accept exactly one open PR at that sha on the authority base, then
// re-fetch it with pr view. Zero, several, or any error yields null.
async function lookupPullRequestByHeadSha(
  run: EvidenceCommandRunner,
  cwd: string,
  repository: string,
  headSha: string,
  baseBranch: string
): Promise<PullRequestEvidence | null> {
  try {
    const result = await run('gh', ['api', `repos/${repository}/commits/${headSha}/pulls`], cwd);
    const parsed: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(parsed)) return null;
    const matches = parsed.filter(entry => {
      if (typeof entry !== 'object' || entry === null) return false;
      const record = entry as Record<string, unknown>;
      const state = record.state;
      if (typeof state !== 'string' || state.toLowerCase() !== 'open') return false;
      const head = record.head;
      const base = record.base;
      if (typeof head !== 'object' || head === null) return false;
      if (typeof base !== 'object' || base === null) return false;
      const headRecord = head as Record<string, unknown>;
      const baseRecord = base as Record<string, unknown>;
      if (headRecord.sha !== headSha || baseRecord.ref !== baseBranch) return false;
      const number = record.number;
      return typeof number === 'number' && Number.isInteger(number) && number > 0;
    });
    if (matches.length !== 1) return null;
    const only = matches[0];
    if (typeof only !== 'object' || only === null) return null;
    const number = (only as Record<string, unknown>).number;
    if (typeof number !== 'number') return null;
    const view = await run(
      'gh',
      [
        'pr',
        'view',
        String(number),
        '--repo',
        repository,
        '--json',
        'url,number,state,isDraft,baseRefName,headRefName,headRefOid,files,statusCheckRollup',
      ],
      cwd
    );
    return parsePullRequest(view.stdout);
  } catch {
    return null;
  }
}

export async function collectRuntimeEvidence(
  store: Pick<IWorkflowStore, 'getRunAuthority' | 'listWorkflowEvents'>,
  run: EvidenceCommandRunner,
  request: RuntimeEvidenceRequest
): Promise<CollectedMechanicalEvidence> {
  const authority = await store.getRunAuthority(request.runId);
  if (!authority) throw new Error('scope_authority_missing: persisted run authority');
  const git = async (args: readonly string[]): Promise<string> =>
    (await run('git', ['-C', request.cwd, ...args], request.cwd)).stdout.trim();
  const headSha = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
  const headBranch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const originRemote = await git(['remote', 'get-url', 'origin']);
  // Base-lane authority merge-base with squash tolerance
  // (WO-HARNESS-BASE-LANE-AUTHORITY-01). The pinned authority.baseSha can become
  // unreachable after the base branch is squash-merged and gc-pruned (a ROUTINE
  // event that must never fail a run). Fall back to the authority's base BRANCH
  // lane (origin/<baseBranch>), which shares true history with HEAD, before giving
  // up. A genuinely disjoint lane has no merge-base with HEAD. Normalize that
  // git failure to gate_scope_mismatch before any diff. The fallback does not
  // consult repair events.
  //
  // When the pinned base is reachable but origin has moved forward
  // (WO-HARNESS-MANIFEST-STALE-BASE-DIFF-01), file changes and merge ancestors
  // follow that live lane merge-base only if the frozen run scope is an ancestor
  // of it. A disjoint or rewritten scope fails closed before any diff.
  //
  // Repair re-anchor (WO-HARNESS-REPAIR-SCOPE-AFTER-DEV-MERGE-01) is an internal
  // gate with no new callable surface. The authority row is not written. If the
  // ancestor check fails, re-anchor only from this run's own checkout-repair-target
  // node_completed output (REPAIR_TARGET=#<digits> and REPAIR_TARGET_LEASE_SHA).
  // Accept it only when the run scope equals the authority base, the lease SHA is
  // still an ancestor of HEAD, and the lane merge-base is an ancestor of the
  // authority base, meaning the repair branch forked from the same lane. Do not
  // read agent-writable artifacts or the environment.
  let pinnedMergeBase = '';
  try {
    pinnedMergeBase = await git(['merge-base', authority.baseSha, headSha]);
  } catch {
    pinnedMergeBase = '';
  }
  const events = await store.listWorkflowEvents(request.runId);
  const originRef = `refs/remotes/origin/${authority.baseBranch}`;
  const baseLaneScopeMismatch =
    'gate_scope_mismatch: run scope is not an ancestor of the base-lane merge-base';
  // HEAD disjoint from the base lane makes `git merge-base` exit non-zero with
  // a raw git error. Callers require the exact gate_scope_mismatch string.
  const originLaneMergeBase = async (): Promise<string> => {
    try {
      return await git(['merge-base', originRef, headSha]);
    } catch {
      throw new Error(baseLaneScopeMismatch);
    }
  };
  let mergeBaseSha = '';
  let acceptAdvancedBase = false;
  let repairScopeReanchored = false;
  let repairLeaseSha = '';
  let repairPullNumber = 0;
  if (!pinnedMergeBase) {
    mergeBaseSha = await originLaneMergeBase();
  } else {
    const laneMergeBase = await originLaneMergeBase();
    let runScopeIsAncestor = false;
    try {
      await git(['merge-base', '--is-ancestor', authority.runScopeSha, laneMergeBase]);
      runScopeIsAncestor = true;
    } catch {
      // The frozen run scope does not sit on the live lane merge-base.
    }
    if (runScopeIsAncestor) {
      mergeBaseSha = laneMergeBase;
      if (laneMergeBase !== authority.baseSha) {
        acceptAdvancedBase = true;
      }
    } else {
      const repair = parseRepairReanchor(events);
      const reanchored =
        authority.runScopeSha === authority.baseSha &&
        repair !== null &&
        (await gitAncestor(git, repair.leaseSha, headSha)) &&
        (await gitAncestor(git, laneMergeBase, authority.baseSha));
      if (!reanchored || repair === null) {
        throw new Error(baseLaneScopeMismatch);
      }
      mergeBaseSha = laneMergeBase;
      repairScopeReanchored = true;
      repairLeaseSha = repair.leaseSha;
      repairPullNumber = repair.pullNumber;
    }
  }
  const behindRaw = await git(['rev-list', '--count', `${headSha}..${originRef}`]);
  if (!/^\d+$/.test(behindRaw)) throw new Error('gate_scope_mismatch: invalid behind count');
  const changes = parseGitNameStatus(
    await git(['diff', '--name-status', `${mergeBaseSha}..${headSha}`])
  );
  const repository = repositoryFromRemote(authority.canonicalRemote);
  let pullRequest: PullRequestEvidence | null = null;
  try {
    const result = await run(
      'gh',
      [
        'pr',
        'view',
        authority.headBranch,
        '--repo',
        repository,
        '--json',
        'url,number,state,isDraft,baseRefName,headRefName,headRefOid,files,statusCheckRollup',
      ],
      request.cwd
    );
    pullRequest = parsePullRequest(result.stdout);
  } catch {
    pullRequest = null;
  }
  if (pullRequest === null) {
    pullRequest = await lookupPullRequestByHeadSha(
      run,
      request.cwd,
      repository,
      headSha,
      authority.baseBranch
    );
  }
  const gates = request.requiredGateIds.map(id => gateFromEvents(id, events));
  return collectMechanicalEvidence({
    authority,
    executionState: request.executionState,
    recoveryState: request.recoveryState,
    routeState: request.routeState,
    git: {
      headSha,
      headBranch,
      originRemote,
      mergeBaseSha,
      behindBy: Number.parseInt(behindRaw, 10),
      changes,
    },
    pullRequest,
    gates,
    ...(acceptAdvancedBase ? { acceptAdvancedBase: true } : {}),
    ...(repairScopeReanchored
      ? {
          repairScopeReanchored: true,
          repairLeaseSha,
          repairPullNumber,
        }
      : {}),
  });
}

export function collectMechanicalEvidence(
  input: MechanicalEvidenceInput
): CollectedMechanicalEvidence {
  const diffPaths = input.git.changes.map(change => change.path);
  const pullRequest = input.pullRequest;
  const prCorroborates =
    pullRequest !== null &&
    pullRequest.baseRef === input.authority.baseBranch &&
    pullRequest.headSha === input.git.headSha &&
    pullRequestIdentityMatches(pullRequest, input.authority.canonicalRemote) &&
    pathsEqual(pullRequest.files, diffPaths);
  const scopeValid =
    (input.git.mergeBaseSha === input.authority.baseSha ||
      input.acceptAdvancedBase === true ||
      input.repairScopeReanchored === true) &&
    normalizedRemote(input.git.originRemote) ===
      normalizedRemote(input.authority.canonicalRemote) &&
    (input.git.headBranch === input.authority.headBranch || prCorroborates) &&
    (pullRequest === null || prCorroborates);
  const requiredChecksPassed =
    pullRequest?.requiredChecks.every(check => check.state === 'passed') ?? false;
  const pullRequestReady =
    pullRequest !== null &&
    scopeValid &&
    pullRequest.state === 'OPEN' &&
    !pullRequest.draft &&
    requiredChecksPassed;
  const gateState = requiredGateState(input.gates);
  const validationState: ValidationState = !scopeValid
    ? input.executionState === 'running'
      ? 'indeterminate'
      : 'failed'
    : gateState;
  const validationReason = !scopeValid
    ? 'gate_scope_mismatch'
    : validationState === 'failed'
      ? 'gate_failed'
      : validationState === 'indeterminate'
        ? 'gate_indeterminate'
        : validationState === 'not_run'
          ? 'gate_not_run'
          : undefined;
  const evidenceRefs = [
    `authority:${input.authority.runId}`,
    `git:${input.git.mergeBaseSha}...${input.git.headSha}`,
    ...(pullRequest ? [`pr:${String(pullRequest.number)}`] : []),
    ...input.gates.map(gate => `gate:${gate.id}:${gate.state}`),
  ];
  const outcome = reduceRunOutcome({
    executionState: input.executionState,
    deliverable: {
      worktreeChanges: input.git.changes.length > 0,
      commitSha: input.git.headSha,
      pushed: pullRequest !== null,
      pullRequest: pullRequest
        ? { open: pullRequest.state === 'OPEN', ready: pullRequestReady }
        : undefined,
    },
    validation: {
      required: true,
      state: validationState,
      ...(validationReason ? { reasonCode: validationReason } : {}),
    },
    recoveryState: input.recoveryState,
    routeState: input.routeState,
    requirements: { deliverable: 'pr_ready' },
    verifiedNoop: input.verifiedNoop,
    evidenceRefs,
  });

  return { ...input, scopeValid, pullRequestReady, outcome };
}

function listOrNone(values: readonly string[]): string {
  return values.length > 0 ? values.join(', ') : 'none';
}

function manifestLineValue(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function renderManifestV2(evidence: CollectedMechanicalEvidence): string {
  const created = evidence.git.changes
    .filter(change => change.status === 'A')
    .map(change => change.path);
  const modified = evidence.git.changes
    .filter(change => change.status !== 'A')
    .map(change => (change.status === 'D' ? `${change.path} (deleted)` : change.path));
  const validationLabel =
    evidence.outcome.validationState === 'passed'
      ? 'PASS'
      : evidence.outcome.validationState === 'failed'
        ? 'FAIL'
        : evidence.outcome.validationState.toUpperCase();
  const runtimeEvidence = evidence.gates
    .filter(gate => gate.required && gate.evidence)
    .map(gate => `${gate.id}=${manifestLineValue(gate.evidence ?? '')}`);

  return [
    `WO: ${evidence.authority.woId}`,
    `Builder: Smart Cauldron (${evidence.authority.workflowName})`,
    `Files created: ${listOrNone(created)}`,
    `Files modified: ${listOrNone(modified)}`,
    'Tests: N/A (required gates are reported separately)',
    `PRs: ${evidence.pullRequest && evidence.scopeValid ? evidence.pullRequest.url : `N/A (${evidence.outcome.deliverableState})`}`,
    `Merge ancestors: ${evidence.git.mergeBaseSha}...${evidence.git.headSha} (behind_by=${String(evidence.git.behindBy)})`,
    ...(evidence.repairScopeReanchored === true &&
    evidence.repairLeaseSha &&
    typeof evidence.repairPullNumber === 'number'
      ? [
          `Scope: repair re-anchored to lease ${evidence.repairLeaseSha} (PR #${String(evidence.repairPullNumber)})`,
        ]
      : []),
    'Grep assertions: N/A (no declared mechanical assertions)',
    `Runtime verification: ${runtimeEvidence.length > 0 ? runtimeEvidence.join('; ') : 'N/A (no runtime gate evidence)'}`,
    `VALIDATION: ${validationLabel}`,
    `OUTCOME: execution=${evidence.outcome.executionState}; deliverable=${evidence.outcome.deliverableState}; validation=${evidence.outcome.validationState}; recovery=${evidence.outcome.recoveryState}; route=${evidence.outcome.routeState}; reason=${evidence.outcome.primaryReason}`,
  ].join('\n');
}
