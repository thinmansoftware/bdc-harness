import type { Context } from 'hono';
import type { BoardPrincipal } from '@archon/core/db/board-authority';
import {
  executeOperatorMerge,
  operatorMergeAuthorityBody,
  operatorMergeTarget,
  recordOperatorMergeAuthority,
  type OperatorMergeCapture,
  type OperatorMergeDependencies,
  type OperatorMergePolicy,
} from '../operator-merge-manager';

export const OPERATOR_MERGE_PATH = '/api/overseer/merge-manager/execute';
export const OPERATOR_MERGE_AUTHORITY_PATH = '/api/overseer/merge-manager/authority';

export function createOperatorMergeHandler(
  authenticate: (context: Context) => Promise<BoardPrincipal>,
  deps: OperatorMergeDependencies
): (context: Context) => Promise<Response> {
  return async context => {
    let principal: BoardPrincipal;
    try {
      principal = await authenticate(context);
    } catch {
      return context.json({ status: 'refused', reason: 'principal_unauthorized' }, 401);
    }
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ status: 'refused', reason: 'invalid_target' }, 400);
    }
    const parsed = operatorMergeTarget.safeParse(body);
    if (!parsed.success) return context.json({ status: 'refused', reason: 'invalid_target' }, 400);
    const result = await executeOperatorMerge(parsed.data, principal, deps, () =>
      authenticate(context)
    );
    if (result.status === 'merged') return context.json(result, 200);
    return context.json(result, result.status === 'refused' ? 409 : 503);
  };
}

export function createOperatorMergeAuthorityHandler(
  authenticate: (context: Context) => Promise<BoardPrincipal>,
  policies: () => readonly OperatorMergePolicy[],
  capture: OperatorMergeCapture
): (context: Context) => Promise<Response> {
  return async context => {
    let principal: BoardPrincipal;
    try {
      principal = await authenticate(context);
    } catch {
      return context.json({ status: 'refused', reason: 'principal_unauthorized' }, 401);
    }
    const leaseId = context.req.header('x-xo-lease-id')?.trim();
    const holderId = context.req.header('x-xo-holder-id')?.trim();
    const holderToken = context.req.header('x-xo-holder-token')?.trim();
    const fence = Number(context.req.header('x-xo-fencing-token'));
    if (!leaseId || !holderId || !holderToken || !Number.isSafeInteger(fence) || fence < 1) {
      return context.json({ status: 'refused', reason: 'xo_lease_proof_required' }, 403);
    }
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ status: 'refused', reason: 'invalid_authority_request' }, 400);
    }
    const parsed = operatorMergeAuthorityBody.safeParse(body);
    if (!parsed.success)
      return context.json({ status: 'refused', reason: 'invalid_authority_request' }, 400);
    const result = await recordOperatorMergeAuthority(
      parsed.data,
      principal,
      {
        lease_id: leaseId,
        holder_id: holderId,
        holder_token: holderToken,
        fencing_token: fence,
      },
      policies,
      capture
    );
    return context.json(result, result.status === 'refused' ? 409 : 201);
  };
}
