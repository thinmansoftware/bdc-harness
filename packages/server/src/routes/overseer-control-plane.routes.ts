import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { IDatabase } from '@archon/core/db/adapters/types';
import {
  authenticateDispatchPrincipal,
  DispatchPrincipalAuthError,
  type DispatchPrincipalCredential,
} from '@archon/core/db/dispatch-sender-authority';
import {
  completeStagingOperation,
  readStagingRequest,
  releaseStagingTurn,
  renewStagingTurn,
  STAGING_SERVICE_KEYS,
  startStagingTurn,
  submitStagingRequest,
  type StagingCoordinator,
  type StagingOperationBinding,
  type StagingRequestView,
} from '@archon/core/db/overseer-control-plane';
import type {
  acquireRepositoryMutationLease,
  admitOverseerParent,
  assertIndependentVerifier,
  heartbeatOverseerParent,
  heartbeatRepositoryMutationLease,
  linkOverseerChild,
  listOverseerControlEvents,
  markFusionBudgetCallStarted,
  reconcileExpiredParentCommitments,
  reconcileFusionBudget,
  registerVerifierRegistry,
  releaseFusionBudgetReservation,
  releaseOverseerParent,
  releaseRepositoryMutationLease,
  reserveFusionBudget,
  transitionOverseerChildState,
  transitionOverseerParentState,
} from '@archon/core/db/overseer-control-plane';
import {
  childLinkSchema,
  childTransitionSchema,
  fusionIdentitySchema,
  fusionReconcileSchema,
  fusionReleaseSchema,
  fusionReserveSchema,
  overseerControlEventsQuerySchema,
  overseerControlPlaneResponseSchema,
  parentAdmitSchema,
  parentHeartbeatSchema,
  parentReleaseSchema,
  parentTransitionSchema,
  reconcileExpiredParentsSchema,
  repositoryLeaseAcquireSchema,
  repositoryLeaseFenceSchema,
  verifierAssertionSchema,
  verifierRegistryRegisterSchema,
} from './schemas/overseer-control-plane.schemas';

const STAGING_PREFIX = '/api/overseer/staging';
const stagingText = z.string().trim().min(1).max(128);
const stagingRequestSchema = z
  .object({
    keys: z.array(z.enum(STAGING_SERVICE_KEYS)).min(1).max(STAGING_SERVICE_KEYS.length),
    intent: z.enum(['proof', 'restart']),
    idempotency_key: stagingText,
    run_id: stagingText.optional(),
  })
  .strict();
const stagingFenceSchema = z.object({ fence: z.number().int().positive() }).strict();
const stagingOperationSchema = stagingFenceSchema.extend({ operation_id: stagingText }).strict();
const stagingStartSchema = stagingOperationSchema
  .extend({
    announcement_id: z.number().int().positive().optional(),
  })
  .strict();
const stagingAuthoritySchema = z
  .object({
    coordinators: z.record(
      z.string(),
      z.union([z.literal(6277), z.literal(6803), z.literal(1501), z.literal(6436)])
    ),
    executors: z.record(z.string(), stagingText),
  })
  .strict();
type StagingAuthority = z.infer<typeof stagingAuthoritySchema>;

export interface StagingTurnRouteDeps {
  readonly database?: IDatabase;
  readonly credentialsJson?: string;
  readonly authority?: StagingAuthority;
  readonly verifyRunLink?: (owner: StagingCoordinator, runId: string) => Promise<boolean>;
  readonly verifyStart?: (
    binding: StagingOperationBinding,
    request: StagingRequestView,
    announcementId: number | undefined
  ) => Promise<boolean>;
  readonly verifyIdle?: (
    binding: StagingOperationBinding,
    request: StagingRequestView
  ) => Promise<boolean>;
}

export function isStagingTurnRoute(method: string, path: string): boolean {
  return (
    (method === 'GET' && /^\/api\/overseer\/staging\/requests\/[^/]+$/.test(path)) ||
    (method === 'POST' &&
      (path === `${STAGING_PREFIX}/requests` ||
        /^\/api\/overseer\/staging\/turns\/[^/]+\/(start|renew|release|complete)$/.test(path)))
  );
}

function stagingOwner(
  c: Context,
  deps: StagingTurnRouteDeps,
  role: 'coordinator' | 'executor'
): { owner: StagingCoordinator; principal: string } | Response {
  let credential: DispatchPrincipalCredential;
  try {
    credential = authenticateDispatchPrincipal({
      principal_id: c.req.header('x-dispatch-principal-id'),
      token: c.req.header('x-dispatch-principal-token'),
      credentialsJson: deps.credentialsJson,
      require_send_role: false,
    });
  } catch (error) {
    if (error instanceof DispatchPrincipalAuthError) {
      return c.json({ code: error.code }, error.httpStatus);
    }
    return c.json({ code: 'staging_principal_unavailable' }, 500);
  }
  if (credential.status !== 'active') return c.json({ code: 'staging_principal_forbidden' }, 403);

  const raw = process.env.OVERSEER_STAGING_AUTHORITY_JSON;
  const authority = stagingAuthoritySchema.safeParse(
    deps.authority ?? (raw ? parseStagingJson(raw) : { coordinators: {}, executors: {} })
  );
  if (!authority.success) return c.json({ code: 'staging_authority_unavailable' }, 503);
  const { coordinators, executors } = authority.data;
  const principal = credential.principal_id;
  const isExecutor = Object.hasOwn(executors, principal);
  const ownerId = role === 'executor' && isExecutor ? executors[principal] : principal;
  const issue = Object.hasOwn(coordinators, ownerId) ? coordinators[ownerId] : undefined;
  if (
    !issue ||
    (role === 'coordinator' && isExecutor) ||
    (role === 'executor' && (!isExecutor || Object.hasOwn(coordinators, principal)))
  ) {
    return c.json({ code: 'staging_principal_forbidden' }, 403);
  }
  return { owner: { principal: ownerId, product_issue: issue }, principal };
}

function parseStagingJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function stagingError(c: Context, error: unknown): Response {
  const code = error instanceof Error ? error.message : '';
  switch (code) {
    case 'staging_request_not_found':
      return c.json({ code }, 404);
    case 'staging_request_invalid':
    case 'staging_operation_binding_invalid':
      return c.json({ code }, 400);
    case 'staging_request_replay_mismatch':
    case 'staging_turn_stale':
    case 'staging_operation_already_started':
    case 'staging_operation_not_idle':
    case 'staging_operation_receipt_mismatch':
    case 'staging_restart_announcement_required':
      return c.json({ code }, 409);
    default:
      return c.json({ code: 'staging_store_unavailable' }, 503);
  }
}

/** Mount only the authenticated staging routes. No general control-plane actions. */
export function registerStagingTurnRoutes(app: OpenAPIHono, deps: StagingTurnRouteDeps = {}): void {
  app.post(`${STAGING_PREFIX}/requests`, async c => {
    const auth = stagingOwner(c, deps, 'coordinator');
    if (auth instanceof Response) return auth;
    const input = stagingRequestSchema.safeParse(parseStagingJson(await c.req.text()));
    if (!input.success) return c.json({ code: 'staging_request_invalid' }, 400);
    try {
      const { run_id: run } = input.data;
      if (run && !(await deps.verifyRunLink?.(auth.owner, run))) {
        return c.json({ code: 'staging_run_link_forbidden' }, 403);
      }
      const request = await submitStagingRequest(auth.owner, input.data, deps.database);
      if (request.state === 'queued') {
        return c.json({ ...request, code: 'staging_target_busy' }, 409);
      }
      return c.json(request, request.state === 'granted' ? 201 : 200);
    } catch (error) {
      return stagingError(c, error);
    }
  });

  app.get(`${STAGING_PREFIX}/requests/:id`, async c => {
    const auth = stagingOwner(c, deps, 'coordinator');
    if (auth instanceof Response) return auth;
    try {
      return c.json(await readStagingRequest(auth.owner, c.req.param('id'), deps.database));
    } catch (error) {
      return stagingError(c, error);
    }
  });

  for (const action of ['start', 'renew', 'release', 'complete'] as const) {
    app.post(`${STAGING_PREFIX}/turns/:id/${action}`, async c => {
      const auth = stagingOwner(
        c,
        deps,
        action === 'start' || action === 'complete' ? 'executor' : 'coordinator'
      );
      if (auth instanceof Response) return auth;
      const id = c.req.param('id');
      const body = parseStagingJson(await c.req.text());
      try {
        if (action === 'renew' || action === 'release') {
          const input = stagingFenceSchema.safeParse(body);
          if (!input.success) return c.json({ code: 'staging_request_invalid' }, 400);
          if (action === 'renew') {
            return c.json(await renewStagingTurn(auth.owner, id, input.data.fence, deps.database));
          }
          await releaseStagingTurn(auth.owner, id, input.data.fence, deps.database);
          return c.json({ state: 'released' });
        }

        const input = stagingStartSchema.safeParse(body);
        if (!input.success || (action === 'complete' && input.data.announcement_id !== undefined)) {
          return c.json({ code: 'staging_request_invalid' }, 400);
        }
        const { announcement_id: announcement, ...operation } = input.data;
        const binding = { request_id: id, executor: auth.principal, ...operation };
        const request = await readStagingRequest(auth.owner, id, deps.database);
        if (action === 'complete') {
          if (!deps.verifyIdle) return c.json({ code: 'staging_executor_unavailable' }, 503);
          if (!(await deps.verifyIdle(binding, request))) {
            return c.json({ code: 'staging_operation_not_idle' }, 409);
          }
          await completeStagingOperation(binding, deps.database);
          return c.json({ state: 'released' });
        }

        if (request.fence !== binding.fence) return c.json({ code: 'staging_turn_stale' }, 409);
        if (request.start_count !== 0)
          return c.json({ code: 'staging_operation_already_started' }, 409);
        if (request.intent === 'restart' && announcement === undefined) {
          return c.json({ code: 'staging_restart_announcement_required' }, 409);
        }
        if (!deps.verifyStart) return c.json({ code: 'staging_executor_unavailable' }, 503);
        if (!(await deps.verifyStart(binding, request, announcement))) {
          return c.json({ code: 'staging_executor_start_unverified' }, 409);
        }
        return c.json(
          await startStagingTurn(
            auth.owner,
            { ...binding, announcement_id: announcement },
            deps.database
          )
        );
      } catch (error) {
        return stagingError(c, error);
      }
    });
  }
}

export function createStagingTurnApp(deps: StagingTurnRouteDeps): OpenAPIHono {
  const app = new OpenAPIHono();
  registerStagingTurnRoutes(app, deps);
  return app;
}

export interface OverseerControlPlanePrincipal {
  readonly actor: string;
  readonly provider: string;
  readonly model_family: string;
}

export interface OverseerControlPlaneRouteDeps {
  readonly authenticatePrincipal: (context: Context) => Promise<OverseerControlPlanePrincipal>;
  readonly admitOverseerParent: typeof admitOverseerParent;
  readonly heartbeatOverseerParent: typeof heartbeatOverseerParent;
  readonly transitionOverseerParentState: typeof transitionOverseerParentState;
  readonly linkOverseerChild: typeof linkOverseerChild;
  readonly transitionOverseerChildState: typeof transitionOverseerChildState;
  readonly releaseOverseerParent: typeof releaseOverseerParent;
  readonly reconcileExpiredParentCommitments: typeof reconcileExpiredParentCommitments;
  readonly acquireRepositoryMutationLease: typeof acquireRepositoryMutationLease;
  readonly heartbeatRepositoryMutationLease: typeof heartbeatRepositoryMutationLease;
  readonly releaseRepositoryMutationLease: typeof releaseRepositoryMutationLease;
  readonly registerVerifierRegistry: typeof registerVerifierRegistry;
  readonly assertIndependentVerifier: typeof assertIndependentVerifier;
  readonly reserveFusionBudget: typeof reserveFusionBudget;
  readonly markFusionBudgetCallStarted: typeof markFusionBudgetCallStarted;
  readonly reconcileFusionBudget: typeof reconcileFusionBudget;
  readonly releaseFusionBudgetReservation: typeof releaseFusionBudgetReservation;
  readonly listOverseerControlEvents: typeof listOverseerControlEvents;
}

type TypedResult =
  | { readonly ok: true; readonly value: unknown; readonly created?: boolean }
  | { readonly ok: false; readonly code: string };

const response = {
  description: 'Overseer control-plane result',
  content: { 'application/json': { schema: overseerControlPlaneResponseSchema } },
} as const;

const responses = {
  200: response,
  201: response,
  400: response,
  401: response,
  404: response,
  409: response,
  500: response,
} as const;

function postRoute(path: string, schema: z.ZodTypeAny): unknown {
  return createRoute({
    method: 'post',
    path,
    request: { body: { content: { 'application/json': { schema } } } },
    responses,
  });
}

const route = {
  parentAdmit: postRoute('/internal/overseer/control-plane/parents/admit', parentAdmitSchema),
  parentHeartbeat: postRoute(
    '/internal/overseer/control-plane/parents/heartbeat',
    parentHeartbeatSchema
  ),
  parentTransition: postRoute(
    '/internal/overseer/control-plane/parents/transition',
    parentTransitionSchema
  ),
  childLink: postRoute('/internal/overseer/control-plane/parents/children/link', childLinkSchema),
  childTransition: postRoute(
    '/internal/overseer/control-plane/parents/children/transition',
    childTransitionSchema
  ),
  parentRelease: postRoute('/internal/overseer/control-plane/parents/release', parentReleaseSchema),
  reconcileExpired: postRoute(
    '/internal/overseer/control-plane/parents/reconcile-expired',
    reconcileExpiredParentsSchema
  ),
  repositoryAcquire: postRoute(
    '/internal/overseer/control-plane/repository-leases/acquire',
    repositoryLeaseAcquireSchema
  ),
  repositoryHeartbeat: postRoute(
    '/internal/overseer/control-plane/repository-leases/heartbeat',
    repositoryLeaseFenceSchema
  ),
  repositoryRelease: postRoute(
    '/internal/overseer/control-plane/repository-leases/release',
    repositoryLeaseFenceSchema
  ),
  registryRegister: postRoute(
    '/internal/overseer/control-plane/verifier-registries/register',
    verifierRegistryRegisterSchema
  ),
  verifierAssert: postRoute(
    '/internal/overseer/control-plane/verifiers/assert-independent',
    verifierAssertionSchema
  ),
  fusionReserve: postRoute('/internal/overseer/control-plane/fusion/reserve', fusionReserveSchema),
  fusionStarted: postRoute(
    '/internal/overseer/control-plane/fusion/mark-started',
    fusionIdentitySchema
  ),
  fusionReconcile: postRoute(
    '/internal/overseer/control-plane/fusion/reconcile',
    fusionReconcileSchema
  ),
  fusionRelease: postRoute('/internal/overseer/control-plane/fusion/release', fusionReleaseSchema),
  events: createRoute({
    method: 'get',
    path: '/internal/overseer/control-plane/events',
    request: { query: overseerControlEventsQuerySchema },
    responses,
  }),
} as const;

const missingCodes = new Set([
  'parent_not_found',
  'child_not_found',
  'lease_not_found',
  'verifier_registry_missing',
  'budget_reservation_not_found',
]);

function typedStatus(result: TypedResult, createStatus: 200 | 201): 200 | 201 | 404 | 409 {
  if (result.ok) return result.created === false ? 200 : createStatus;
  return missingCodes.has(result.code) ? 404 : 409;
}

function unknownField(error: z.ZodError): boolean {
  return error.issues.some(issue => issue.code === 'unrecognized_keys');
}

function validationHook(
  result: { readonly success: boolean; readonly error?: z.ZodError },
  context: Context
): Response | undefined {
  if (result.success || !result.error) return;
  return context.json(
    {
      ok: false,
      error: { code: unknownField(result.error) ? 'unknown_field' : 'invalid_request' },
    },
    400
  );
}

async function authenticate(
  context: Context,
  principals: WeakMap<Request, OverseerControlPlanePrincipal>
): Promise<OverseerControlPlanePrincipal | Response> {
  const principal = principals.get(context.req.raw);
  return principal ?? context.json({ ok: false, error: { code: 'unauthorized' } }, 401);
}

function registerBodyRoute(
  app: OpenAPIHono,
  definition: unknown,
  schema: z.ZodTypeAny,
  createStatus: 200 | 201,
  principals: WeakMap<Request, OverseerControlPlanePrincipal>,
  operation: (body: unknown, principal: OverseerControlPlanePrincipal) => Promise<TypedResult>
): void {
  app.openapi(
    definition as never,
    (async (context: Context) => {
      const principal = await authenticate(context, principals);
      if (principal instanceof Response) return principal;
      let raw: unknown;
      try {
        raw = await context.req.json();
      } catch {
        return context.json({ ok: false, error: { code: 'invalid_request' } }, 400);
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        return context.json(
          {
            ok: false,
            error: { code: unknownField(parsed.error) ? 'unknown_field' : 'invalid_request' },
          },
          400
        );
      }
      try {
        const result = await operation(parsed.data, principal);
        const status = typedStatus(result, createStatus);
        return result.ok
          ? context.json({ ok: true, data: result.value }, status as never)
          : context.json({ ok: false, error: { code: result.code } }, status as never);
      } catch {
        return context.json({ ok: false, error: { code: 'internal_error' } }, 500);
      }
    }) as never,
    validationHook as never
  );
}

export function registerOverseerControlPlaneRoutes(
  app: OpenAPIHono,
  dependencies: OverseerControlPlaneRouteDeps
): void {
  const principals = new WeakMap<Request, OverseerControlPlanePrincipal>();
  app.use('/internal/overseer/control-plane/*', async (context, next) => {
    try {
      principals.set(context.req.raw, await dependencies.authenticatePrincipal(context));
      await next();
      return undefined;
    } catch {
      return context.json({ ok: false, error: { code: 'unauthorized' } }, 401);
    }
  });

  registerBodyRoute(app, route.parentAdmit, parentAdmitSchema, 201, principals, body =>
    dependencies.admitOverseerParent(body as never)
  );
  registerBodyRoute(app, route.parentHeartbeat, parentHeartbeatSchema, 200, principals, body =>
    dependencies.heartbeatOverseerParent(body as never)
  );
  registerBodyRoute(app, route.parentTransition, parentTransitionSchema, 200, principals, body =>
    dependencies.transitionOverseerParentState(body as never)
  );
  registerBodyRoute(app, route.childLink, childLinkSchema, 201, principals, body =>
    dependencies.linkOverseerChild(body as never)
  );
  registerBodyRoute(app, route.childTransition, childTransitionSchema, 200, principals, body =>
    dependencies.transitionOverseerChildState(body as never)
  );
  registerBodyRoute(app, route.parentRelease, parentReleaseSchema, 200, principals, body =>
    dependencies.releaseOverseerParent(body as never)
  );
  registerBodyRoute(
    app,
    route.reconcileExpired,
    reconcileExpiredParentsSchema,
    200,
    principals,
    () => dependencies.reconcileExpiredParentCommitments()
  );
  registerBodyRoute(
    app,
    route.repositoryAcquire,
    repositoryLeaseAcquireSchema,
    201,
    principals,
    body => dependencies.acquireRepositoryMutationLease(body as never)
  );
  registerBodyRoute(
    app,
    route.repositoryHeartbeat,
    repositoryLeaseFenceSchema,
    200,
    principals,
    body => dependencies.heartbeatRepositoryMutationLease(body as never)
  );
  registerBodyRoute(
    app,
    route.repositoryRelease,
    repositoryLeaseFenceSchema,
    200,
    principals,
    body => dependencies.releaseRepositoryMutationLease(body as never)
  );
  registerBodyRoute(
    app,
    route.registryRegister,
    verifierRegistryRegisterSchema,
    201,
    principals,
    body => dependencies.registerVerifierRegistry(body as never)
  );
  registerBodyRoute(
    app,
    route.verifierAssert,
    verifierAssertionSchema,
    200,
    principals,
    (body, principal) =>
      dependencies.assertIndependentVerifier({
        ...(body as {
          registry_digest: string;
          verifier_id: string;
          required_role: 'REVIEWER' | 'RED_TEAM' | 'FUSION' | 'MERGE_STEWARD';
        }),
        operator_provider: principal.provider,
        operator_model_family: principal.model_family,
      })
  );
  registerBodyRoute(app, route.fusionReserve, fusionReserveSchema, 201, principals, body =>
    dependencies.reserveFusionBudget(body as never)
  );
  registerBodyRoute(app, route.fusionStarted, fusionIdentitySchema, 200, principals, body =>
    dependencies.markFusionBudgetCallStarted(body as never)
  );
  registerBodyRoute(app, route.fusionReconcile, fusionReconcileSchema, 200, principals, body =>
    dependencies.reconcileFusionBudget(body as never)
  );
  registerBodyRoute(app, route.fusionRelease, fusionReleaseSchema, 200, principals, body =>
    dependencies.releaseFusionBudgetReservation(body as never)
  );

  app.openapi(
    route.events,
    (async (context: Context) => {
      const principal = await authenticate(context, principals);
      if (principal instanceof Response) return principal;
      const parsed = overseerControlEventsQuerySchema.safeParse(context.req.query());
      if (!parsed.success) {
        return context.json(
          {
            ok: false,
            error: { code: unknownField(parsed.error) ? 'unknown_field' : 'invalid_request' },
          },
          400
        );
      }
      try {
        return context.json(
          { ok: true, data: await dependencies.listOverseerControlEvents(parsed.data) },
          200
        );
      } catch {
        return context.json({ ok: false, error: { code: 'internal_error' } }, 500);
      }
    }) as never,
    validationHook as never
  );
}
