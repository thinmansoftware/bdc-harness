import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { SqliteAdapter } from '../../packages/core/src/db/adapters/sqlite';
import type { StagingRequestView } from '../../packages/core/src/db/overseer-control-plane';
import { createStagingTurnApp } from '../../packages/server/src/routes/overseer-control-plane.routes';

const args = Bun.argv.slice(2);
if (args.join(' ') !== '--start-disposable --base-url http://localhost:3090') {
  throw new Error('expected --start-disposable --base-url http://localhost:3090');
}

const token = randomUUID();
const principals = ['smoke-shop', 'smoke-ce', 'smoke-pro', 'smoke-arc', 'smoke-executor'];
const credentialsJson = JSON.stringify(
  principals.map(principal => ({
    principal_id: principal,
    credential_id: principal,
    status: 'active',
    token_sha256: createHash('sha256').update(token).digest('hex'),
    roles: ['send'],
    send_as: [principal],
    receive_as: [],
  }))
);
const db = new SqliteAdapter(':memory:');
let checksBeforeStart = 0;
let idle = false;
const app = createStagingTurnApp({
  database: db,
  credentialsJson,
  authority: {
    coordinators: { 'smoke-shop': 6277, 'smoke-ce': 6803, 'smoke-pro': 1501, 'smoke-arc': 6436 },
    executors: { 'smoke-executor': 'smoke-shop' },
  },
  verifyStart: async () => {
    checksBeforeStart += 1;
    return true;
  },
  verifyIdle: async () => idle,
});
let listener: ReturnType<typeof Bun.serve> | undefined;

async function request(
  path: string,
  principal: string,
  status: number | readonly number[],
  body?: unknown
): Promise<StagingRequestView & { code?: string }> {
  const response = await fetch(`http://127.0.0.1:3090/api/overseer/staging${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      'x-dispatch-principal-id': principal,
      'x-dispatch-principal-token': token,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  assert.ok((typeof status === 'number' ? [status] : status).includes(response.status));
  return (await response.json()) as StagingRequestView & { code?: string };
}

try {
  // Bun fails the bind if 127.0.0.1:3090 is occupied. Begin no HTTP calls until it owns the port.
  listener = Bun.serve({ hostname: '127.0.0.1', port: 3090, reusePort: false, fetch: app.fetch });
  const lease = { keys: ['shopops-api-staging'], intent: 'proof', idempotency_key: 'first' };
  const race = { ...lease, keys: ['lspro-staging'], idempotency_key: 'simultaneous' };
  const racers = ['smoke-pro', 'smoke-arc'] as const;
  const raceResults = await Promise.all(
    racers.map(principal => request('/requests', principal, [201, 409], race))
  );
  const winnerIndex = raceResults.findIndex(row => row.state === 'granted');
  assert.notEqual(winnerIndex, -1);
  const loserIndex = 1 - winnerIndex;
  const firstRaceWinner = raceResults[winnerIndex];
  const raceLoser = raceResults[loserIndex];
  const winnerPrincipal = racers[winnerIndex];
  const loserPrincipal = racers[loserIndex];
  assert.ok(firstRaceWinner && raceLoser && winnerPrincipal && loserPrincipal);
  assert.equal(raceLoser.code, 'staging_target_busy');
  assert.equal(raceLoser.blocker?.product_issue, firstRaceWinner.product_issue);
  await request(`/turns/${firstRaceWinner.id}/release`, winnerPrincipal, 200, {
    fence: firstRaceWinner.fence,
  });
  const other = await request(`/requests/${raceLoser.id}`, loserPrincipal, 200);
  await request(`/turns/${other.id}/release`, loserPrincipal, 200, { fence: other.fence });

  const winner = await request('/requests', 'smoke-shop', 201, lease);
  const mixed = { ...lease, keys: ['shopops-api-staging', 'lspro-ce-staging'] };
  const [, waiter] = await Promise.all([
    request('/requests', 'smoke-shop', 201, lease),
    request('/requests', 'smoke-ce', 409, mixed),
  ]);
  assert.equal(waiter.code, 'staging_target_busy');
  assert.equal(waiter.blocker?.product_issue, 6277);
  assert.equal(waiter.blocker?.expires_at, winner.expires_at);
  assert.equal(
    (await db.query('SELECT * FROM overseer_staging_turns WHERE request_id=$1', [waiter.id]))
      .rowCount,
    0
  );
  assert.equal((await request(`/requests/${winner.id}`, 'smoke-shop', 200)).id, winner.id);
  assert.equal((await request('/requests', 'smoke-ce', 409, mixed)).id, waiter.id);
  await request('/requests', 'smoke-ce', 409, { ...mixed, intent: 'restart' });
  const trailing = await request('/requests', 'smoke-arc', 409, {
    ...lease,
    keys: ['lspro-ce-staging'],
  });
  assert.equal(trailing.blocker?.kind, 'queued');
  assert.equal(trailing.blocker?.product_issue, 6803);
  const disjoint = await request('/requests', 'smoke-pro', 201, {
    ...lease,
    keys: ['lspro-staging'],
  });
  await request(`/turns/${disjoint.id}/release`, 'smoke-pro', 200, { fence: disjoint.fence });
  await request('/requests', 'smoke-arc', 400, { ...lease, keys: ['production'] });
  await request('/requests', 'missing', 401, lease);
  await request('/requests', 'smoke-arc', 400, { ...lease, keys: ['unrecognized'] });
  const binding = { fence: winner.fence, operation_id: 'smoke-job' };
  await request(`/turns/${winner.id}/start`, 'smoke-shop', 403, binding);
  await request(`/turns/${winner.id}/start`, 'smoke-executor', 409, {
    ...binding,
    fence: winner.sequence + 1,
  });
  assert.equal(checksBeforeStart, 0);

  await request(`/turns/${winner.id}/start`, 'smoke-executor', 200, binding);
  await db.query('UPDATE overseer_staging_requests SET expires_at=$1 WHERE id=$2', [
    '2020-01-01T00:00:00.000Z',
    winner.id,
  ]);
  await request(`/turns/${winner.id}/complete`, 'smoke-executor', 409, binding);
  assert.equal((await request(`/requests/${waiter.id}`, 'smoke-ce', 200)).state, 'queued');
  idle = true;
  await request(`/turns/${winner.id}/complete`, 'smoke-executor', 200, binding);
  assert.equal((await request(`/requests/${waiter.id}`, 'smoke-ce', 200)).state, 'granted');
  await db.query('UPDATE overseer_staging_requests SET expires_at=$1 WHERE id=$2', [
    '2020-01-01T00:00:00.000Z',
    waiter.id,
  ]);
  assert.equal((await request(`/requests/${trailing.id}`, 'smoke-arc', 200)).state, 'granted');
  assert.equal((await request(`/requests/${waiter.id}`, 'smoke-ce', 200)).start_count, 0);
  assert.equal(checksBeforeStart, 1);

  console.log(
    'PASS readback, named contention, atomic refusal, queue order, replay, disjoint grant, release, idle expiry and uncertain-work containment'
  );
  console.log(
    '1 first grant, 1 named 409, 0 partial grants, 0 unauthorized starts, 0 grants during uncertain work'
  );
} finally {
  await listener?.stop(true);
  await db.close();
}
