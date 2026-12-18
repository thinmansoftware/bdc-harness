import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { DutyOfficerStaleIssue } from './duty-officer-clock';
import type { WorkerAlarmIssueComment } from './worker-heartbeat-alarm';
import { readCodexPlanClaim, runCodexPlanWatch } from './codex-plan-watch';

// Fixture secrets: fake values that must never surface in a body or log line.
const FIXTURE_ACCESS = 'fixture-access-token-7538-AAAA';
const FIXTURE_REFRESH = 'fixture-refresh-token-7538-RRRR';
const FIXTURE_SIG = 'fixture-signature-7538-SSSS';

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(plan: unknown): string {
  return [
    b64url({ alg: 'RS256', typ: 'JWT' }),
    b64url({
      email: 'fixture@example.invalid',
      'https://api.openai.com/auth': {
        chatgpt_plan_type: plan,
        chatgpt_account_id: 'acct-fixture',
      },
    }),
    FIXTURE_SIG,
  ].join('.');
}

let dir: string;
let authPath: string;

function writeSignIn(plan: unknown): string {
  const token = idToken(plan);
  writeFileSync(
    authPath,
    JSON.stringify({
      OPENAI_API_KEY: null,
      tokens: {
        id_token: token,
        access_token: FIXTURE_ACCESS,
        refresh_token: FIXTURE_REFRESH,
        account_id: 'acct-fixture',
      },
      last_refresh: '2026-12-14T00:00:00Z',
    })
  );
  return token;
}

function harness(): {
  posted: { issue: DutyOfficerStaleIssue; body: string }[];
  logLines: string[];
  run: () => ReturnType<typeof runCodexPlanWatch>;
} {
  const comments: WorkerAlarmIssueComment[] = [];
  const posted: { issue: DutyOfficerStaleIssue; body: string }[] = [];
  const logLines: string[] = [];
  let clock = Date.parse('2026-12-14T16:00:00Z');
  return {
    posted,
    logLines,
    run: () =>
      runCodexPlanWatch({
        authFilePath: authPath,
        listIssueComments: async () => comments.slice(),
        postComment: async (issue, body) => {
          posted.push({ issue, body });
          clock += 60_000;
          comments.push({ body, created_at: new Date(clock).toISOString() });
        },
        logLine: (fields, msg) => {
          logLines.push(`${msg} ${JSON.stringify(fields)}`);
        },
      }),
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codex-plan-watch-'));
  authPath = join(dir, 'auth.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('codex plan watch (bdc-xo#7538)', () => {
  test('plan claim pro: no alert', async () => {
    writeSignIn('pro');
    const h = harness();
    const result = await h.run();
    expect(result.plan).toBe('pro');
    expect(h.posted).toHaveLength(0);
  });

  test('plan claim free: exactly one alert body on #4108; a repeat run posts no second alert', async () => {
    writeSignIn('pro');
    const h = harness();
    await h.run();
    writeSignIn('free');
    await h.run();
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].issue).toEqual({ owner: 'thinmansoftware', repo: 'bdc-xo', number: 4108 });
    const visible = h.posted[0].body
      .split('\n')
      .filter(line => !line.startsWith('<!-- codex-plan-watch:'))
      .join('\n');
    expect(visible).toBe('Codex plan claim reads free (was pro)');

    await h.run();
    await h.run();
    expect(h.posted).toHaveLength(1);
  });

  test('no token value appears in the alert body or the log line', async () => {
    const token = writeSignIn('free');
    const h = harness();
    await h.run();
    expect(h.posted).toHaveLength(1);
    expect(h.logLines).toHaveLength(1);
    expect(h.logLines[0]).toContain('"plan":"free"');
    const secrets = [FIXTURE_ACCESS, FIXTURE_REFRESH, FIXTURE_SIG, token, ...token.split('.')];
    for (const out of [h.posted[0].body, h.logLines[0]]) {
      for (const secret of secrets) expect(out).not.toContain(secret);
    }
  });

  test('a plan claim carrying a token-like value is reported as unrecognized, never echoed', async () => {
    writeSignIn(FIXTURE_REFRESH);
    const h = harness();
    const result = await h.run();
    expect(result.plan).toBe('unrecognized');
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].body).not.toContain(FIXTURE_REFRESH);
    expect(h.logLines.join('\n')).not.toContain(FIXTURE_REFRESH);
  });

  test('the sign-in file is read only: bytes unchanged after a run', async () => {
    writeSignIn('free');
    const before = readFileSync(authPath, 'utf-8');
    await harness().run();
    expect(readFileSync(authPath, 'utf-8')).toBe(before);
  });

  test('missing or unparseable sign-in reads as a non-pro label without throwing', () => {
    expect(readCodexPlanClaim(join(dir, 'absent.json'))).toBe('missing');
    writeFileSync(authPath, `{"tokens":{"id_token":"${FIXTURE_ACCESS}"`);
    expect(readCodexPlanClaim(authPath)).toBe('unreadable');
  });
});
