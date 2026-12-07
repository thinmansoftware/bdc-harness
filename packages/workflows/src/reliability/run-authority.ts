import { createHash } from 'crypto';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join } from 'path';

import type { IWorkflowStore } from '../store';
import { normalizeRepoSlug } from './run-branch-identity';
import type { RunAuthorityRecord } from './types';

export interface FrozenSpecSource {
  readonly woId: string;
  readonly specSource: string;
  readonly specRevision: string;
  readonly specBytes: Uint8Array;
}

export interface RunAuthorityDispatch extends FrozenSpecSource {
  readonly dispatchId: string;
  /** owner/repo this run targets, resolved at dispatch (canonical-stages runs). */
  readonly runRepo?: string;
  /** Run base resolved at dispatch by resolveRunBase. */
  readonly base?: string;
}

/** Remove http(s) URL userinfo (an embedded token) from a remote. ssh and scp forms are unchanged. */
export function stripRemoteUserinfo(remote: string): string {
  return remote.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1');
}

/**
 * Parse the WO's declared "Base branch:" from a frozen spec body.
 *
 * This is the SINGLE base-lane authority parser (WO-HARNESS-BASE-LANE-AUTHORITY-01):
 * both the dispatch path (orchestrator) and the executor resolve the declared base
 * through this one function so the isolation start-point, the pinned authority triple
 * (base_branch/base_sha/run_scope_sha), and the BASE_BRANCH env for downstream nodes
 * all agree on ONE lane by construction.
 *
 * The three accepted forms mirror, verbatim, the bash patterns already used by
 * bdc-feature-development.yaml's resolve-review-base node (declared-base logic from
 * #676), in priority order:
 *   1. plain header       "Base branch: <name>"
 *   2. markdown-bold       "**Base branch:** `<name>`"
 *   3. YAML field          "base_branch: <name>"
 * Returns undefined when the spec declares no base branch (caller keeps its default).
 */
export function parseDeclaredBaseBranch(
  spec: string | Uint8Array | undefined | null
): string | undefined {
  if (spec === undefined || spec === null) return undefined;
  const text = typeof spec === 'string' ? spec : Buffer.from(spec).toString('utf8');
  if (text.length === 0) return undefined;
  // 1. Plain header (case-sensitive, matching the YAML grep).
  const plain = /^Base branch:[ \t]*([A-Za-z0-9_./-]+)/m.exec(text);
  if (plain) return plain[1];
  // 2. Markdown-bold with backtick-wrapped value.
  const bold = /\*\*Base branch:\*\*[ \t]*`([A-Za-z0-9_./-]+)`/.exec(text);
  if (bold) return bold[1];
  // 3. YAML field.
  const yaml = /^base_branch:[ \t]*([A-Za-z0-9_./-]+)/m.exec(text);
  if (yaml) return yaml[1];
  return undefined;
}

const CANONICAL_STAGES_MARKER = /^[ \t]*<!--[ \t]*canonical-stages[ \t]*-->[ \t]*$/m;

function specToText(spec: string | Uint8Array | undefined | null): string {
  if (spec === undefined || spec === null) return '';
  return typeof spec === 'string' ? spec : Buffer.from(spec).toString('utf8');
}

/** True when the spec carries a `<!-- canonical-stages -->` line (WO-HARNESS-RUN-BASE-AUTHORITY-02). */
export function hasCanonicalStages(spec: string | Uint8Array | undefined | null): boolean {
  return CANONICAL_STAGES_MARKER.test(specToText(spec));
}

interface CanonicalStage {
  readonly repo: string;
  readonly targetBranch: string;
}

function parseCanonicalStages(text: string): CanonicalStage[] {
  const marker = CANONICAL_STAGES_MARKER.exec(text);
  if (!marker) return [];
  const rest = text.slice(marker.index + marker[0].length);
  const fence = /```ya?ml[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(rest);
  if (!fence) throw new Error('stage_plan_invalid: no stages block after canonical-stages marker');
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(fence[1]);
  } catch {
    throw new Error('stage_plan_invalid: stages block does not parse');
  }
  const stages = (parsed as { stages?: unknown } | null)?.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error('stage_plan_invalid: empty stages');
  }
  return stages.map(stage => {
    const record = (stage ?? {}) as { repo?: unknown; target_branch?: unknown };
    if (typeof record.repo !== 'string' || typeof record.target_branch !== 'string') {
      throw new Error('stage_plan_invalid: stage repo or target_branch missing');
    }
    return { repo: record.repo, targetBranch: record.target_branch.trim() };
  });
}

/**
 * The run base for one run (WO-HARNESS-RUN-BASE-AUTHORITY-02).
 * With a canonical-stages block: the target_branch of the stage whose repo
 * normalizes to runRepo. Without one: parseDeclaredBaseBranch, unchanged.
 */
export function resolveRunBase(
  spec: string | Uint8Array | undefined | null,
  runRepo: string | undefined | null
): string | undefined {
  const text = specToText(spec);
  if (!hasCanonicalStages(text)) return parseDeclaredBaseBranch(spec);
  const repo = normalizeRepoSlug(runRepo);
  if (!repo?.includes('/')) throw new Error('run_repo_unresolved');
  const branches = new Set(
    parseCanonicalStages(text)
      .filter(stage => normalizeRepoSlug(stage.repo) === repo)
      .map(stage => stage.targetBranch)
  );
  if (branches.size === 0) throw new Error('stage_repo_unmatched');
  if (branches.size > 1) throw new Error('declared_base_ambiguous');
  const [base] = branches;
  if (!base) throw new Error('stage_plan_invalid: empty target_branch');
  return base;
}

export interface RunAuthorityInput extends Omit<RunAuthorityRecord, 'specHash'> {
  readonly specBytes: Uint8Array;
}

const REQUIRED_TEXT_FIELDS = [
  'runId',
  'dispatchId',
  'woId',
  'specSource',
  'specRevision',
  'workflowName',
  'codebaseId',
  'canonicalRemote',
  'baseBranch',
  'baseSha',
  'runScopeSha',
  'headBranch',
  'worktreePath',
  'workflowRevision',
  'bundleRevision',
  'engineRevision',
  'createdAt',
] as const satisfies readonly (keyof RunAuthorityInput)[];

function assertAuthorityInput(input: RunAuthorityInput): void {
  for (const field of REQUIRED_TEXT_FIELDS) {
    const value = input[field];
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`scope_authority_missing: ${field}`);
    }
  }
  if (input.specBytes.byteLength === 0) {
    throw new Error('scope_authority_missing: specBytes');
  }
}

export function buildRunAuthority(input: RunAuthorityInput): RunAuthorityRecord {
  assertAuthorityInput(input);
  const { specBytes, ...authority } = input;
  return {
    ...authority,
    specHash: `sha256:${createHash('sha256').update(specBytes).digest('hex')}`,
  };
}

function authoritiesEqual(left: RunAuthorityRecord, right: RunAuthorityRecord): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function ensureArtifact(path: string, expected: Uint8Array, name: string): Promise<void> {
  try {
    const existing = await readFile(path);
    if (!existing.equals(Buffer.from(expected))) {
      throw new Error(`authority_conflict: artifact ${name} drifted`);
    }
    return;
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== 'ENOENT') throw error;
  }

  try {
    await writeFile(path, expected, { flag: 'wx' });
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== 'EEXIST') throw error;
    const existing = await readFile(path);
    if (!existing.equals(Buffer.from(expected))) {
      throw new Error(`authority_conflict: artifact ${name} drifted`);
    }
  }
}

export async function persistRunAuthority(
  store: IWorkflowStore,
  artifactsDir: string,
  input: RunAuthorityInput
): Promise<RunAuthorityRecord> {
  const authority = buildRunAuthority(input);
  const existing = await store.getRunAuthority(authority.runId);
  if (existing && !authoritiesEqual(existing, authority)) {
    throw new Error(`authority_conflict: run ${authority.runId}`);
  }

  const authorityDir = join(artifactsDir, 'authority');
  await mkdir(authorityDir, { recursive: true });
  await ensureArtifact(join(authorityDir, 'work-order.md'), input.specBytes, 'work-order.md');
  const manifestBytes = Buffer.from(`${JSON.stringify(authority, null, 2)}\n`, 'utf8');
  await ensureArtifact(
    join(authorityDir, 'run-authority.json'),
    manifestBytes,
    'run-authority.json'
  );
  await store.createRunAuthority(authority);
  return authority;
}
