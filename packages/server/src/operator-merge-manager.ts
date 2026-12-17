import { createHash, randomUUID } from 'node:crypto';
import { getDatabase } from '@archon/core/db/connection';
import { canonicalJsonV2 } from '@archon/core/db/m31-target-v2';
import type { BoardPrincipal } from '@archon/core/db/board-authority';
import { authorizeCurrentXoLease, type LeaseProof } from '@archon/core/db/board-scope-approvals';
import { mergeHoldReason } from '@archon/overseer/merge-holds';
import type { OperatorMergeGateDecision } from '@archon/overseer';
import { verifyOperatorMergeChecks } from '@archon/overseer/operator-merge-checks';
import { z } from '@hono/zod-openapi';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const MAX_AUTHORIZATION_MS = 10 * 60 * 1000;
export const operatorMergeTarget = z
  .object({
    repository: z.string().regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
    base: z.string().min(1).max(255),
    pr: z.number().int().positive().safe(),
    head: sha,
  })
  .strict();
export type OperatorMergeTarget = z.infer<typeof operatorMergeTarget>;
type CheckEvidence = Parameters<typeof verifyOperatorMergeChecks>[0];

export interface OperatorMergePolicy {
  readonly version: 1;
  readonly repository: string;
  readonly base: string;
  readonly policyRevision: string;
  readonly principalId: string;
  readonly authorityPrincipalId: string;
  readonly operatorLogin: string;
  readonly operatorGitHubUserId: number;
  readonly expiresAt: string;
  readonly controlsDigest: string;
  readonly designationReceipt: string;
  readonly xoReceipt: string;
  readonly policyReceipt: string;
  readonly minimumApprovals: number;
  readonly checks: NonNullable<CheckEvidence['accountablePolicy']>;
  readonly reviewerBot: { readonly userId: number; readonly login: string };
}

const authorizationSchema = z
  .object({
    target: operatorMergeTarget,
    policyRevision: sha,
    baseSha: sha,
    governanceRevision: sha,
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    readinessReceipts: z.array(z.string().trim().min(1)).nonempty(),
    appReviewId: z.number().int().positive().safe(),
  })
  .strict();
export type OperatorMergeAuthorization = z.infer<typeof authorizationSchema>;
export type OperatorMergeGrant = OperatorMergePolicy & {
  readonly authorization: OperatorMergeAuthorization;
};

// Only versioned, reviewed Harness source may supply production grants. In particular,
// request data, the candidate PR tree, labels and GitHub comments never populate this registry.
export const OPERATOR_MERGE_POLICIES: readonly OperatorMergePolicy[] = Object.freeze([]);

export interface OperatorMergeEvidence {
  readonly target: OperatorMergeTarget;
  readonly baseSha: string;
  readonly author: string;
  readonly authorId: number;
  readonly ready: boolean;
  readonly draft: boolean;
  readonly autoMergeOff: boolean;
  readonly title: string;
  readonly labels: readonly string[];
  readonly governanceRevision: string;
  readonly controlsDigest: string;
  readonly approvalMinimum: number;
  readonly qualifiedAppReview: boolean;
  readonly reviewConflict: boolean;
  readonly additionalHold: boolean;
  readonly reviews: readonly {
    readonly id: number;
    readonly login: string;
    readonly head: string;
    readonly state: string;
    readonly submittedAt: string;
    readonly userId: number;
    readonly userType: string;
  }[];
  readonly ci: Omit<CheckEvidence, 'head' | 'accountablePolicy'>;
}

type MergeOutcome =
  | { readonly status: 'merged'; readonly mergeSha: string }
  | { readonly status: 'refused' | 'indeterminate'; readonly reason: string };
type AuditDetails = Record<string, unknown>;

export interface OperatorMergeDependencies {
  readonly policies: () => readonly OperatorMergePolicy[];
  readonly authorize: (
    policy: OperatorMergePolicy,
    target: OperatorMergeTarget
  ) => Promise<OperatorMergeAuthorization | null>;
  readonly read: (grant: OperatorMergeGrant) => Promise<OperatorMergeEvidence>;
  readonly reserve: (key: string, actor: BoardPrincipal, details: AuditDetails) => Promise<boolean>;
  readonly record: (key: string, actor: BoardPrincipal, details: AuditDetails) => Promise<boolean>;
  readonly write: (
    grant: OperatorMergeGrant,
    stillAuthorized: () => Promise<boolean>,
    verifyAtWrite: () => Promise<OperatorMergeGateDecision>
  ) => Promise<MergeOutcome>;
  readonly now?: () => number;
}

function targetKey(target: OperatorMergeTarget): string {
  return [target.repository, target.base, target.pr, target.head].join(':');
}

function supportedBase(target: OperatorMergeTarget): boolean {
  // These are the known non-deploying bases supported by this entry point.
  // Other bases, including staging refs that auto-promote, require a separate source change.
  return (
    (target.repository === 'thinmansoftware/bdc-harness' && target.base === 'dev') ||
    (target.repository === 'thinmansoftware/bdc-xo' && target.base === 'main')
  );
}

function findPolicy(
  policies: readonly OperatorMergePolicy[],
  target: OperatorMergeTarget,
  now: number
): OperatorMergePolicy | undefined {
  const exact = policies.filter(
    policy => policy.repository === target.repository && policy.base === target.base
  );
  const grant = exact[0];
  if (!grant || exact.length !== 1) return;
  if (
    grant.version !== 1 ||
    !(Date.parse(grant.expiresAt) > now) ||
    !sha.safeParse(grant.policyRevision).success ||
    !/^[a-f0-9]{64}$/.test(grant.controlsDigest) ||
    !grant.operatorLogin.trim() ||
    !Number.isSafeInteger(grant.operatorGitHubUserId) ||
    grant.operatorGitHubUserId < 1 ||
    !grant.authorityPrincipalId.trim() ||
    !grant.principalId.trim() ||
    grant.principalId === grant.authorityPrincipalId ||
    !grant.designationReceipt.trim() ||
    !grant.xoReceipt.trim() ||
    !grant.policyReceipt.trim() ||
    !Number.isSafeInteger(grant.minimumApprovals) ||
    grant.minimumApprovals < 1 ||
    !grant.checks.length ||
    !Number.isSafeInteger(grant.reviewerBot.userId) ||
    grant.reviewerBot.userId < 1 ||
    !grant.reviewerBot.login.trim()
  )
    return;
  return grant;
}

type EvidenceDecision =
  | {
      readonly ok: true;
      readonly checks: NonNullable<CheckEvidence['accountablePolicy']>;
      readonly reviewIds: number[];
      readonly evidenceDigest: string;
    }
  | { readonly ok: false; readonly reason: string };

function checkEvidence(
  grant: OperatorMergeGrant,
  evidence: OperatorMergeEvidence
): EvidenceDecision {
  const authorization = grant.authorization;
  if (
    targetKey(evidence.target) !== targetKey(authorization.target) ||
    evidence.baseSha !== authorization.baseSha ||
    evidence.governanceRevision !== authorization.governanceRevision ||
    evidence.controlsDigest !== grant.controlsDigest
  )
    return { ok: false as const, reason: 'target_or_policy_drift' };
  if (
    !evidence.ready ||
    !evidence.autoMergeOff ||
    evidence.additionalHold ||
    mergeHoldReason(evidence, { failClosed: true })
  )
    return { ok: false as const, reason: 'held_or_not_ready' };

  const author = evidence.author.trim().toLowerCase();
  const operator = grant.operatorLogin.trim().toLowerCase();
  if (
    !author ||
    author === operator ||
    evidence.authorId === grant.operatorGitHubUserId ||
    !evidence.qualifiedAppReview ||
    evidence.reviewConflict
  ) {
    return { ok: false as const, reason: 'independent_review_unverified' };
  }
  const currentReviews = new Map<string, OperatorMergeEvidence['reviews'][number]>();
  for (const review of evidence.reviews) {
    const login = review.login.toLowerCase();
    if (review.head === authorization.target.head && review.state !== 'COMMENTED') {
      const at = Date.parse(review.submittedAt);
      if (!Number.isFinite(at)) return { ok: false, reason: 'independent_review_unverified' };
      const current = currentReviews.get(login);
      const previousAt = current ? Date.parse(current.submittedAt) : -Infinity;
      if (at > previousAt || (at === previousAt && review.id > (current?.id ?? 0))) {
        currentReviews.set(login, review);
      }
    }
  }
  const app = currentReviews.get(grant.reviewerBot.login.toLowerCase());
  const independent = [...currentReviews.entries()].filter(
    ([login, review]) =>
      login !== author &&
      login !== operator &&
      review.userId !== evidence.authorId &&
      review.userId !== grant.operatorGitHubUserId &&
      review.state === 'APPROVED' &&
      (review.userType === 'User' || review === app)
  );
  if (
    !Number.isSafeInteger(evidence.approvalMinimum) ||
    evidence.approvalMinimum < 0 ||
    [...currentReviews.values()].some(review => review.state === 'CHANGES_REQUESTED') ||
    app?.id !== authorization.appReviewId ||
    app.userId !== grant.reviewerBot.userId ||
    app.userType !== 'Bot' ||
    !independent.some(([, review]) => review === app) ||
    new Set(independent.map(([, review]) => review.userId)).size <
      Math.max(evidence.approvalMinimum, grant.minimumApprovals)
  )
    return { ok: false as const, reason: 'independent_review_unverified' };

  const checks = verifyOperatorMergeChecks({
    ...evidence.ci,
    head: authorization.target.head,
    accountablePolicy: grant.checks,
  });
  return checks.ok
    ? {
        ok: true as const,
        checks: checks.checks,
        reviewIds: independent.map(([, review]) => review.id),
        evidenceDigest: createHash('sha256').update(canonicalJsonV2(evidence)).digest('hex'),
      }
    : checks;
}

export async function executeOperatorMerge(
  target: OperatorMergeTarget,
  principal: BoardPrincipal,
  deps: OperatorMergeDependencies,
  authenticateAgain: () => Promise<BoardPrincipal>
): Promise<MergeOutcome> {
  if (!operatorMergeTarget.safeParse(target).success || !supportedBase(target)) {
    return { status: 'refused', reason: 'unsupported_target' };
  }
  const now = deps.now ?? Date.now;
  const policy = findPolicy(deps.policies(), target, now());
  if (policy?.principalId !== principal.principal_id) {
    return { status: 'refused', reason: 'designation_unavailable' };
  }
  const selectedPolicy = policy;
  async function currentAuthorization(): Promise<OperatorMergeAuthorization | null> {
    const result = authorizationSchema.safeParse(await deps.authorize(selectedPolicy, target));
    if (
      !result.success ||
      targetKey(result.data.target) !== targetKey(target) ||
      result.data.policyRevision !== selectedPolicy.policyRevision ||
      Date.parse(result.data.issuedAt) > now() ||
      Date.parse(result.data.expiresAt) - Date.parse(result.data.issuedAt) > MAX_AUTHORIZATION_MS ||
      !(Date.parse(result.data.expiresAt) > now())
    ) {
      return null;
    }
    return result.data;
  }
  let authorization: OperatorMergeAuthorization | null;
  try {
    authorization = await currentAuthorization();
  } catch {
    return { status: 'refused', reason: 'required_evidence_unavailable' };
  }
  if (!authorization) return { status: 'refused', reason: 'change_authorization_unavailable' };
  const grant: OperatorMergeGrant = { ...policy, authorization };
  const grantDigestInput = canonicalJsonV2(grant);
  const stillAuthorized = async (): Promise<boolean> => {
    const authenticated = await authenticateAgain();
    if (
      authenticated.principal_id !== principal.principal_id ||
      authenticated.seat_id !== principal.seat_id
    )
      return false;
    const current = findPolicy(deps.policies(), target, now());
    const receipt = await currentAuthorization();
    return (
      current !== undefined &&
      receipt !== null &&
      canonicalJsonV2({ ...current, authorization: receipt }) === grantDigestInput
    );
  };
  const key = `operator-merge:${targetKey(target)}`;
  const binding = {
    target,
    governanceRevision: authorization.governanceRevision,
    baseSha: authorization.baseSha,
    controlsDigest: grant.controlsDigest,
    designationReceipt: grant.designationReceipt,
    xoReceipt: grant.xoReceipt,
    policyReceipt: grant.policyReceipt,
    readinessReceipts: authorization.readinessReceipts,
    policyRevision: policy.policyRevision,
    issuedAt: authorization.issuedAt,
    expiresAt: authorization.expiresAt,
  };
  let reserved = false;
  let writeStarted = false;
  let outcome: MergeOutcome;
  try {
    const initial = checkEvidence(grant, await deps.read(grant));
    if (!initial.ok) return { status: 'refused', reason: initial.reason };
    if (!(await stillAuthorized())) return { status: 'refused', reason: 'designation_changed' };
    reserved = await deps.reserve(key, principal, { ...binding, ...initial, phase: 'reserved' });
    if (!reserved) return { status: 'refused', reason: 'already_consumed' };
    const final = checkEvidence(grant, await deps.read(grant));
    if (!final.ok) {
      outcome = { status: 'refused', reason: final.reason };
    } else if (canonicalJsonV2(final) !== canonicalJsonV2(initial)) {
      outcome = { status: 'refused', reason: 'review_or_check_evidence_changed' };
    } else if (
      !(await deps.record(`${key}:verified`, principal, {
        ...binding,
        ...final,
        phase: 'verified',
      }))
    ) {
      outcome = { status: 'refused', reason: 'final_evidence_not_recorded' };
    } else if (!(await stillAuthorized())) {
      outcome = { status: 'refused', reason: 'designation_changed' };
    } else {
      writeStarted = true;
      outcome = await deps.write(grant, stillAuthorized, async () => {
        try {
          const latest = checkEvidence(grant, await deps.read(grant));
          if (!latest.ok) return latest;
          if (canonicalJsonV2(latest) !== canonicalJsonV2(final)) {
            return { ok: false, reason: 'review_or_check_evidence_changed' };
          }
          return (await stillAuthorized())
            ? { ok: true }
            : { ok: false, reason: 'designation_changed' };
        } catch {
          return { ok: false, reason: 'required_evidence_unavailable' };
        }
      });
    }
  } catch {
    outcome = writeStarted
      ? { status: 'indeterminate', reason: 'write_outcome_unknown' }
      : { status: 'refused', reason: 'required_evidence_unavailable' };
  }
  if (reserved) {
    try {
      if (
        !(await deps.record(`${key}:outcome`, principal, {
          ...binding,
          ...outcome,
          phase: 'outcome',
        }))
      ) {
        return { status: 'indeterminate', reason: 'outcome_audit_unavailable' };
      }
    } catch {
      return { status: 'indeterminate', reason: 'outcome_audit_unavailable' };
    }
  }
  return outcome;
}

/** The unique board subject index arbitrates across workers and works on SQLite and PostgreSQL. */
export async function appendOperatorMergeEvent(
  key: string,
  principal: BoardPrincipal,
  details: AuditDetails
): Promise<boolean> {
  const kind =
    details.phase === 'reserved'
      ? 'operator_merge_reserved'
      : details.phase === 'verified'
        ? 'operator_merge_verified'
        : details.phase === 'outcome'
          ? 'operator_merge_outcome'
          : null;
  if (!kind || !key.startsWith('operator-merge:')) throw new Error('invalid_operator_merge_event');
  const result = await getDatabase().query(
    `INSERT INTO board_audit_events (id, event_type, subject_key, actor_principal_id, actor_seat_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING`,
    [randomUUID(), kind, key, principal.principal_id, principal.seat_id, JSON.stringify(details)]
  );
  return result.rowCount === 1;
}

/** Only the trusted board recorder, never the execution endpoint, can place authority rows. */
export async function readOperatorMergeAuthorization(
  policy: OperatorMergePolicy,
  target: OperatorMergeTarget
): Promise<OperatorMergeAuthorization | null> {
  const subject = `operator-merge-authority:${targetKey(target)}`;
  const result = await getDatabase().query<{ event_type: string; details: unknown }>(
    `SELECT event_type, details FROM board_audit_events
      WHERE event_type IN ('operator_merge_authorized', 'operator_merge_revoked')
        AND actor_seat_id = 'xo' AND xo_lease_id IS NOT NULL AND xo_fencing_token IS NOT NULL
        AND actor_principal_id = $1 AND subject_key = $2`,
    [policy.authorityPrincipalId, subject]
  );
  if (result.rows.length !== 1 || result.rows[0]?.event_type !== 'operator_merge_authorized') {
    return null;
  }
  const details = result.rows[0].details;
  return authorizationSchema.parse(typeof details === 'string' ? JSON.parse(details) : details);
}

export const operatorMergeAuthorityBody = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('record'),
      target: operatorMergeTarget,
      appReviewId: z.number().int().positive().safe(),
      readinessReceipts: z
        .array(
          z
            .string()
            .regex(
              /^https:\/\/github\.com\/thinmansoftware\/bdc-xo\/issues\/4108#issuecomment-[1-9][0-9]*$/
            )
        )
        .min(1)
        .max(12),
    })
    .strict(),
  z.object({ action: z.literal('revoke'), target: operatorMergeTarget }).strict(),
]);

type AuthorityBody = z.infer<typeof operatorMergeAuthorityBody>;
type AuthorityResult =
  | { status: 'recorded' | 'revoked'; receiptId: string }
  | { status: 'refused'; reason: string };
export type OperatorMergeCapture = (
  target: OperatorMergeTarget,
  reviewId: number
) => Promise<OperatorMergeEvidence>;

/** This recorder can attest an exact change under a pre-reviewed designation, never elect one. */
export async function recordOperatorMergeAuthority(
  body: AuthorityBody,
  principal: BoardPrincipal,
  proof: LeaseProof & { lease_id: string },
  policies: () => readonly OperatorMergePolicy[],
  capture: OperatorMergeCapture
): Promise<AuthorityResult> {
  const policy = supportedBase(body.target)
    ? findPolicy(policies(), body.target, Date.now())
    : undefined;
  if (
    !policy ||
    principal.seat_id !== 'xo' ||
    policy.authorityPrincipalId !== principal.principal_id
  ) {
    return { status: 'refused', reason: 'authority_not_designated' };
  }
  const db = getDatabase();
  async function currentLease(
    query: Parameters<Parameters<typeof db.withTransaction>[0]>[0]
  ): Promise<{
    lease: NonNullable<Awaited<ReturnType<typeof authorizeCurrentXoLease>>['lease']>;
    at: string;
  } | null> {
    const auth = await authorizeCurrentXoLease(query, db, principal, proof);
    return auth.valid && auth.lease?.seat_id === 'xo' && auth.lease.lease_id === proof.lease_id
      ? { lease: auth.lease, at: auth.at }
      : null;
  }
  try {
    if (!(await db.withTransaction(currentLease, { immediate: true }))) {
      return { status: 'refused', reason: 'xo_lease_not_current' };
    }
    const evidence = body.action === 'record' ? await capture(body.target, body.appReviewId) : null;
    return await db.withTransaction(
      async query => {
        const current = await currentLease(query);
        if (!current) return { status: 'refused', reason: 'xo_lease_not_current' };
        const reviewed = findPolicy(policies(), body.target, Date.parse(current.at));
        if (!reviewed || canonicalJsonV2(reviewed) !== canonicalJsonV2(policy)) {
          return { status: 'refused', reason: 'designation_changed' };
        }
        const subject = `operator-merge-authority:${targetKey(body.target)}`;
        const prior = await query<{ event_type: string }>(
          `SELECT event_type FROM board_audit_events
          WHERE event_type IN ('operator_merge_authorized', 'operator_merge_revoked')
            AND subject_key = $1`,
          [subject]
        );
        const exists = prior.rows.some(row => row.event_type === 'operator_merge_authorized');
        const revoked = prior.rows.some(row => row.event_type === 'operator_merge_revoked');
        if (revoked || (body.action === 'record' ? exists : !exists)) {
          return { status: 'refused', reason: 'authority_record_conflict' };
        }
        let details: OperatorMergeAuthorization | { target: OperatorMergeTarget };
        if (body.action === 'record' && evidence) {
          const expires = new Date(
            Math.min(
              Date.parse(current.at) + MAX_AUTHORIZATION_MS,
              Date.parse(current.lease.expires_at),
              Date.parse(policy.expiresAt)
            )
          ).toISOString();
          const authorization = authorizationSchema.parse({
            target: body.target,
            baseSha: evidence.baseSha,
            governanceRevision: evidence.governanceRevision,
            policyRevision: policy.policyRevision,
            appReviewId: body.appReviewId,
            readinessReceipts: body.readinessReceipts,
            issuedAt: current.at,
            expiresAt: expires,
          });
          const verified = checkEvidence({ ...policy, authorization }, evidence);
          if (!verified.ok) return { status: 'refused', reason: verified.reason };
          details = authorization;
        } else {
          details = { target: body.target };
        }
        const id = randomUUID();
        const insert = await query(
          `INSERT INTO board_audit_events
          (id, event_type, subject_key, actor_principal_id, actor_seat_id, xo_lease_id, xo_fencing_token, details, created_at)
         VALUES ($1,$2,$3,$4,'xo',$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
          [
            id,
            body.action === 'record' ? 'operator_merge_authorized' : 'operator_merge_revoked',
            subject,
            principal.principal_id,
            current.lease.lease_id,
            current.lease.fencing_token,
            JSON.stringify(details),
            current.at,
          ]
        );
        return insert.rowCount === 1
          ? { status: body.action === 'record' ? 'recorded' : 'revoked', receiptId: id }
          : { status: 'refused', reason: 'authority_record_conflict' };
      },
      { immediate: true }
    );
  } catch {
    return { status: 'refused', reason: 'authority_evidence_unavailable' };
  }
}
