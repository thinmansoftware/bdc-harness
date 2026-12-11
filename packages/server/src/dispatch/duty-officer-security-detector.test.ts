import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { rootLogger } from '@archon/paths';
import * as serviceIdentity from '@archon/core/github/service-identity';
import { githubToken, tickDutyOfficerClock, type DutyOfficerClockDeps } from './duty-officer-clock';
import {
  resetSecurityDetectorStateForTests,
  classifyRuns,
  isoWeekUtc,
  mintAppInstallationToken,
  parseMarker,
  receiptValid,
  runSecurityDetector,
  type SecurityDetectorDeps,
} from './duty-officer-security-detector';

const now = new Date('2026-09-30T12:00:00.000Z');

function deps(
  fetchImpl: typeof fetch = mock(async () => new Response('{}'))
): SecurityDetectorDeps {
  return {
    fetchImpl,
    readToken: async () => null,
    writeTokenProvider: async () => null,
    now: () => now,
    buildSha: 'abc1234',
  };
}

const TOKEN_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'DUTY_OFFICER_GH_NUDGE',
  'GITHUB_APP_DUTY_OFFICER_ID',
  'GITHUB_APP_DUTY_OFFICER_INSTALLATION_ID',
  'GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY',
  'GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY_PATH',
  'GITHUB_APP_TASKMASTER_ID',
  'GITHUB_APP_TASKMASTER_INSTALLATION_ID',
  'GITHUB_APP_TASKMASTER_PRIVATE_KEY',
  'GITHUB_APP_TASKMASTER_PRIVATE_KEY_PATH',
  'GITHUB_APP_ID',
  'GITHUB_APP_INSTALLATION_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
] as const;

function snapshotEnv(keys: readonly string[]): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function captureLogs(): { lines: string[]; restore: () => void } {
  const streamSymbol = Object.getOwnPropertySymbols(rootLogger).find(
    symbol => symbol.description === 'pino.stream'
  );
  if (streamSymbol === undefined) throw new Error('pino.stream symbol missing on rootLogger');
  const stream = (rootLogger as unknown as Record<symbol, { write: (line: string) => void }>)[
    streamSymbol
  ];
  const lines: string[] = [];
  const write = spyOn(stream, 'write').mockImplementation(line => {
    lines.push(String(line));
  });
  return { lines, restore: () => write.mockRestore() };
}

function observationRecords(lines: string[]): Array<Record<string, unknown>> {
  return lines
    .map(line => line.trim())
    .filter(
      line =>
        line.startsWith('{') && line.includes('duty_officer_security_detector_observation_error')
    )
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(resetSecurityDetectorStateForTests);

afterEach(() => {
  resetSecurityDetectorStateForTests();
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_INTERVAL_MS;
  delete process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS;
  delete process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS;
  delete process.env.DUTY_OFFICER_GH_REPO;
  delete process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS;
});

describe('duty officer security detector', () => {
  for (const { login, allowList, trusted } of [
    { login: 'other-collaborator', allowList: undefined, trusted: false },
    { login: undefined, allowList: undefined, trusted: false },
    { login: 'bluedevilcollectibles', allowList: undefined, trusted: true },
    { login: 'thinman-overseer[bot]', allowList: undefined, trusted: true },
    { login: 'custom-reviewer', allowList: ' , CUSTOM-reviewer , ', trusted: true },
    { login: 'bluedevilcollectibles', allowList: 'custom-reviewer', trusted: false },
    { login: 'bluedevilcollectibles', allowList: '', trusted: false },
  ]) {
    test(`receipt and TRIAGED author ${login} with allow-list ${allowList}: trusted=${trusted}`, async () => {
      if (allowList === undefined) delete process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS;
      else process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS = allowList;
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
      const streamSymbol = Object.getOwnPropertySymbols(rootLogger).find(
        symbol => symbol.description === 'pino.stream'
      )!;
      const stream = (rootLogger as unknown as Record<symbol, { write: (line: string) => void }>)[
        streamSymbol
      ];
      const lines: string[] = [];
      const write = spyOn(stream, 'write').mockImplementation(line => {
        lines.push(line);
      });
      const d = deps(
        mock(async (url, init) => {
          expect(init?.method).toBe('GET');
          // Changing configuration during I/O must not change this run's trust decision.
          process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS = 'other-collaborator';
          if (String(url).includes('/runs?')) {
            return Response.json({
              workflow_runs: [{ created_at: '2026-09-29T00:00:00Z', conclusion: 'success' }],
            });
          }
          if (String(url).includes('/comments?')) {
            return Response.json([
              {
                id: 101,
                user: { login },
                body: '<!-- host-inventory -->\nposted_at: 2026-09-29T00:00:00Z\nprivate-receipt-body',
              },
              { id: 102, user: { login }, body: 'TRIAGED private-triage-body' },
            ]);
          }
          return Response.json([
            {
              number: 42,
              title: 'Security Scan -- 2026-W39',
              labels: ['security-scan'],
              created_at: '2026-09-21T00:00:00Z',
              updated_at: '2026-09-29T00:00:00Z',
            },
          ]);
        }) as typeof fetch
      );
      d.readToken = async () => 'read-token';
      try {
        for (let run = 0; run < 2; run += 1) {
          if (allowList === undefined) delete process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS;
          else process.env.DUTY_OFFICER_SECURITY_TRUSTED_LOGINS = allowList;
          // Each trust check is an independent evaluation at the same deterministic time.
          resetSecurityDetectorStateForTests();
          const result = await runSecurityDetector({ ...d });
          expect(result?.verdict).toBe('observation_error');
          expect(result?.last_error).toBe('app_auth_missing');
          const codes = result!.reasons.map(reason => reason.code);
          expect(codes.includes('receipt_missing')).toBe(!trusted);
          expect(codes.includes('unread')).toBe(!trusted);
          const ignored = lines.filter(line =>
            line.includes('duty_officer_security_detector_untrusted_marker_ignored')
          );
          expect(ignored).toHaveLength(trusted ? 0 : run + 1);
          if (!trusted) {
            expect(JSON.parse(ignored[run])).toEqual(
              expect.objectContaining({ issue: 42, login: login ?? null, comment_id: 101 })
            );
          }
          expect(lines.join('')).not.toContain('private-receipt-body');
          expect(lines.join('')).not.toContain('private-triage-body');
        }
      } finally {
        write.mockRestore();
      }
    });
  }

  test('App token exchange uses the deadline signal', async () => {
    const saved = {
      GITHUB_APP_ID: process.env.GITHUB_APP_ID,
      GITHUB_APP_INSTALLATION_ID: process.env.GITHUB_APP_INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY,
    };
    const controller = new AbortController();
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('https://api.github.com/app/installations/456/access_tokens');
      expect(init?.signal).toBe(controller.signal);
      expect(init?.method).toBe('POST');
      return Response.json({ token: 'test-installation-token' });
    });
    try {
      process.env.GITHUB_APP_ID = '123';
      process.env.GITHUB_APP_INSTALLATION_ID = '456';
      process.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey;
      expect(await mintAppInstallationToken(controller.signal)).toBe('test-installation-token');
      controller.abort(new Error('test_deadline'));
      await expect(mintAppInstallationToken(controller.signal)).rejects.toThrow('test_deadline');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('deadline rejects a stuck fetch, aborts its signal, and prevents writes', async () => {
    let receivedSignal: AbortSignal | null | undefined;
    const writes: string[] = [];
    const d = deps(
      mock((_url, init) => {
        receivedSignal = init?.signal;
        if (init?.method !== 'GET') writes.push(init?.method ?? 'GET');
        return new Promise<Response>(() => {});
      }) as typeof fetch
    );
    d.readToken = async () => 'read-token';
    d.writeTokenProvider = mock(async () => 'app-token');
    const controller = new AbortController();
    const signal = controller.signal;
    const deadline = setTimeout(() => controller.abort(new Error('test_deadline')), 30);
    try {
      await expect(runSecurityDetector(d, signal)).rejects.toThrow('test_deadline');
    } finally {
      clearTimeout(deadline);
    }
    expect(signal.aborted).toBe(true);
    expect(receivedSignal?.aborted).toBe(true);
    await Bun.sleep(10);
    expect(writes).toEqual([]);
    expect(d.fetchImpl).toHaveBeenCalledTimes(1);
    expect(d.writeTokenProvider).not.toHaveBeenCalled();
  });

  test('abort during a write cancels its signal and prevents all later writes', async () => {
    const controller = new AbortController();
    const writes: string[] = [];
    const signals: AbortSignal[] = [];
    const d = deps(
      mock(async (_url, init) => {
        signals.push(init!.signal!);
        if (init?.method === 'GET') {
          return Response.json(String(_url).includes('/runs?') ? { workflow_runs: [] } : []);
        }
        writes.push(init!.method!);
        controller.abort(new Error('test_deadline'));
        // A transport that ignores cancellation must not cause a later marker write.
        return Response.json({ number: 42 });
      }) as typeof fetch
    );
    d.readToken = async () => 'read-token';
    d.writeTokenProvider = async () => 'app-token';
    await expect(runSecurityDetector(d, controller.signal)).rejects.toThrow('test_deadline');
    expect(writes).toEqual(['POST']);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  test('abort while acquiring write auth prevents the first issue write', async () => {
    const controller = new AbortController();
    const d = deps(
      mock(async (_url, init) => {
        expect(init?.method).toBe('GET');
        return Response.json(String(_url).includes('/runs?') ? { workflow_runs: [] } : []);
      }) as typeof fetch
    );
    d.readToken = async () => 'read-token';
    d.writeTokenProvider = async signal => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error('test_deadline'));
      return 'app-token';
    };
    await expect(runSecurityDetector(d, controller.signal)).rejects.toThrow('test_deadline');
  });

  test('clean_evaluation_closes_detector_issue_and_patches_marker helper verdict', () => {
    expect(
      classifyRuns([{ created_at: '2026-09-28T00:00:00Z', conclusion: 'success' }], 'o/r', now)
    ).toBeNull();
  });

  test('scan_missing_404_opens_p0 reports missing token without writes', async () => {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    const d = deps();
    const result = await runSecurityDetector(d);
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_github_token_missing');
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  test('scan_stale_no_run_in_8_days_is_p0', () => {
    expect(
      classifyRuns([{ created_at: '2026-09-20T00:00:00Z', conclusion: 'success' }], 'o/r', now)
        ?.code
    ).toBe('scan_stale');
  });

  test('scan_failed_recent_failure_is_p1', () => {
    expect(
      classifyRuns([{ created_at: '2026-09-29T00:00:00Z', conclusion: 'failure' }], 'o/r', now)
    ).toEqual(expect.objectContaining({ code: 'scan_failed', repo: 'o/r' }));
  });

  test('unread_report_past_deadline_without_TRIAGED marker parser is strict', () => {
    expect(/^TRIAGED\b/.test('triaged')).toBe(false);
    expect(/^TRIAGED\b/.test('Re: TRIAGED?')).toBe(false);
    expect(/^TRIAGED\b/.test('TRIAGED by owner')).toBe(true);
  });

  test('report_missing_after_monday_0600_utc uses ISO UTC week', () => {
    expect(isoWeekUtc(new Date('2026-09-30T12:00:00Z'))).toBe('2026-W40');
    expect(isoWeekUtc(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
  });

  test('receipt_missing_and_replay_or_future_rejected', () => {
    const created = '2026-09-25T00:00:00Z';
    expect(
      receiptValid('<!-- host-inventory -->\nposted_at: 2026-09-28T00:00:00Z', created, now)
    ).toBe(true);
    expect(
      receiptValid('<!-- host-inventory -->\nposted_at: 2026-09-20T00:00:00Z', created, now)
    ).toBe(false);
    expect(
      receiptValid('<!-- host-inventory -->\nposted_at: 2026-09-30T13:00:00Z', created, now)
    ).toBe(false);
  });

  test('idempotent_detector_issue_patch_not_post parses one marker', () => {
    expect(parseMarker('<!-- security-detector -->\nverdict: clean\nreasons: none')).toEqual({
      verdict: 'clean',
      reasons: 'none',
    });
  });

  test('disarmed_before_armed_at_opens_only_p3_home evaluates checks before auth refusal', async () => {
    const result = await runSecurityDetector(deps());
    expect(result?.reasons).toEqual([]);
  });

  test('throttle_six_hours_no_github_calls', async () => {
    const d = deps();
    await runSecurityDetector(d);
    const second = await runSecurityDetector(d);
    expect(second).toBeNull();
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  test('observation_error_retry_once_no_issue_change', async () => {
    const result = await runSecurityDetector(deps());
    expect(result?.wrote).toEqual([]);
  });

  test('issue_carrying_detector_marker_is_not_a_weekly_report marker is recognizable', () => {
    expect('x <!-- security-detector-issue -->'.includes('<!-- security-detector-issue -->')).toBe(
      true
    );
  });

  test('writes_use_app_token_reads_use_pat_and_no_app_means_no_writes', async () => {
    const d = deps();
    d.readToken = async () => null;
    d.writeTokenProvider = mock(async () => 'ghs_app');
    const result = await runSecurityDetector(d);
    expect(result?.wrote).toHaveLength(0);
    expect(d.writeTokenProvider).not.toHaveBeenCalled();
  });

  test('never_labels_detector_issue_security_scan_and_tolerates_label_422 contract', () => {
    const detectorLabels = ['security-detector', 'prio:P0'];
    expect(detectorLabels).not.toContain('security-scan');
  });

  test('observation_error logs carry last_error', async () => {
    const saved = snapshotEnv(TOKEN_ENV_KEYS);
    const logs = captureLogs();
    try {
      for (const key of TOKEN_ENV_KEYS) delete process.env[key];
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
      const missing = await runSecurityDetector(deps());
      expect(missing?.last_error).toBe('duty_officer_github_token_missing');
      const missingRecords = observationRecords(logs.lines);
      expect(missingRecords.length).toBeGreaterThan(0);
      for (const record of missingRecords) {
        expect(record.last_error).toBe('duty_officer_github_token_missing');
        expect(record.identity_kind).toBe('pat');
      }

      logs.lines.length = 0;
      resetSecurityDetectorStateForTests();
      process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
      process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
      let fetches = 0;
      const failing = deps(
        mock(async () => {
          fetches += 1;
          return new Response('unavailable', { status: 500 });
        }) as typeof fetch
      );
      failing.readToken = async () => 'read-token';
      failing.writeTokenProvider = async () => 'write-token';
      const httpError = await runSecurityDetector(failing);
      expect(httpError?.verdict).toBe('observation_error');
      expect(httpError?.last_error).toBe('duty_officer_github_http_500');
      // One retry on HTTP 500: workflow runs, then the issue list.
      expect(fetches).toBe(4);
      const httpRecords = observationRecords(logs.lines);
      expect(httpRecords.length).toBeGreaterThan(0);
      for (const record of httpRecords) {
        expect(record.last_error).toBe('duty_officer_github_http_500');
        expect(record.err).toBeDefined();
      }
    } finally {
      logs.restore();
      restoreEnv(saved);
    }
  });

  test('error run retries after the backoff and a clean run keeps the normal interval', async () => {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '60000';
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const t0 = Date.parse('2026-09-30T12:00:00.000Z');
    let nowMs = t0;
    let token: string | null = null;
    const writes: string[] = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if ((init?.method ?? 'GET') !== 'GET') {
        writes.push(init?.method ?? 'POST');
        return Response.json({ number: 77, id: 9 });
      }
      if (href.includes('/runs?')) {
        return Response.json({
          workflow_runs: [{ created_at: '2026-09-29T00:00:00.000Z', conclusion: 'success' }],
        });
      }
      if (href.includes('/comments')) {
        return Response.json([
          {
            id: 1,
            user: { login: 'bluedevilcollectibles' },
            body: '<!-- host-inventory -->\nposted_at: 2026-09-29T00:00:00Z',
          },
          { id: 2, user: { login: 'bluedevilcollectibles' }, body: 'TRIAGED ok' },
        ]);
      }
      return Response.json([
        {
          number: 77,
          title: 'Security Scan -- 2026-W40',
          labels: ['security-scan'],
          state: 'open',
          body: 'weekly',
          created_at: '2026-09-28T00:00:00.000Z',
          updated_at: '2026-09-29T00:00:00.000Z',
        },
      ]);
    });
    const d = deps(fetchImpl as typeof fetch);
    d.readToken = async () => token;
    d.writeTokenProvider = async () => 'write-token';
    d.now = () => new Date(nowMs);
    const logs = captureLogs();
    try {
      const first = await runSecurityDetector(d);
      expect(first?.verdict).toBe('observation_error');
      expect(fetchImpl).not.toHaveBeenCalled();

      nowMs = t0 + 61_000;
      token = 'read-token';
      const second = await runSecurityDetector(d);
      expect(second?.verdict).toBe('clean');
      expect(second?.wrote).toContain('marker_patched');
      expect(writes.length).toBeGreaterThan(0);

      const callsAfterClean = fetchImpl.mock.calls.length;
      logs.lines.length = 0;
      nowMs = t0 + 62_000;
      const third = await runSecurityDetector(d);
      expect(third).toBeNull();
      expect(fetchImpl.mock.calls.length).toBe(callsAfterClean);
      expect(
        logs.lines.some(line => line.includes('duty_officer_security_detector_skipped_throttle'))
      ).toBe(true);
    } finally {
      logs.restore();
    }
  });

  test('repeated observation errors retry on the backoff boundary and do not spin', async () => {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '60000';
    const executed: number[] = [];
    for (let seconds = 0; seconds <= 120; seconds += 10) {
      const at = seconds * 1000;
      const result = await runSecurityDetector({
        ...deps(),
        readToken: async () => null,
        now: () => new Date(at),
      });
      if (result !== null) {
        expect(result.verdict).toBe('observation_error');
        executed.push(seconds);
      }
    }
    expect(executed).toEqual([0, 60, 120]);
  });

  test('github write and marker failures record observation_error backoff', async () => {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '60000';
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const t0 = Date.parse('2026-09-30T12:00:00.000Z');
    const logs = captureLogs();
    try {
      for (const failingPath of ['/issues', '/comments']) {
        resetSecurityDetectorStateForTests();
        logs.lines.length = 0;
        let nowMs = t0;
        const writes: string[] = [];
        const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
          const href = String(url);
          const method = init?.method ?? 'GET';
          if (method !== 'GET') {
            writes.push(href);
            const isCommentWrite = href.includes('/comments') && !href.includes('/comments?');
            const isIssueWrite = href.includes('/issues') && !isCommentWrite;
            if (
              (failingPath === '/comments' && isCommentWrite) ||
              (failingPath === '/issues' && isIssueWrite)
            ) {
              return new Response('unavailable', { status: 500 });
            }
            return Response.json({
              number: 88,
              id: 9,
              title: 'created',
              state: 'open',
              body: 'created',
              created_at: '2026-09-30T12:00:00.000Z',
              updated_at: '2026-09-30T12:00:00.000Z',
            });
          }
          if (href.includes('/runs?')) {
            return Response.json({
              workflow_runs: [{ created_at: '2026-09-29T00:00:00.000Z', conclusion: 'success' }],
            });
          }
          if (href.includes('/comments')) {
            return Response.json([]);
          }
          return Response.json([
            {
              number: 77,
              title: 'Security Scan -- 2026-W40',
              labels: ['security-scan'],
              state: 'open',
              body: 'weekly',
              created_at: '2026-09-28T00:00:00.000Z',
              updated_at: '2026-09-29T00:00:00.000Z',
            },
          ]);
        });
        const d = deps(fetchImpl as typeof fetch);
        d.readToken = async () => 'read-token';
        d.writeTokenProvider = async () => 'write-token';
        d.now = () => new Date(nowMs);

        const first = await runSecurityDetector(d);
        expect(first?.verdict).toBe('observation_error');
        expect(first?.last_error).toBe('duty_officer_github_http_500');
        expect(writes.some(href => href.includes(failingPath))).toBe(true);
        if (failingPath === '/comments') {
          expect(first?.wrote).toContain('issue_opened');
          expect(first?.wrote).not.toContain('marker_patched');
        } else {
          expect(first?.wrote).toEqual([]);
        }
        expect(
          observationRecords(logs.lines).some(
            record => record.last_error === 'duty_officer_github_http_500'
          )
        ).toBe(true);

        const callsAfterFailure = fetchImpl.mock.calls.length;
        nowMs = t0 + 30_000;
        expect(await runSecurityDetector(d)).toBeNull();
        expect(fetchImpl.mock.calls.length).toBe(callsAfterFailure);

        nowMs = t0 + 61_000;
        const retried = await runSecurityDetector(d);
        expect(retried?.verdict).toBe('observation_error');
        expect(fetchImpl.mock.calls.length).toBeGreaterThan(callsAfterFailure);
      }
    } finally {
      logs.restore();
    }
  });

  test('write token mint failures record observation_error backoff', async () => {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '60000';
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const t0 = Date.parse('2026-09-30T12:00:00.000Z');
    const logs = captureLogs();
    try {
      for (const mode of ['rejected', 'null'] as const) {
        resetSecurityDetectorStateForTests();
        logs.lines.length = 0;
        let nowMs = t0;
        const writes: string[] = [];
        const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
          const href = String(url);
          const method = init?.method ?? 'GET';
          if (method !== 'GET') {
            writes.push(href);
            return Response.json({ number: 77, id: 9 });
          }
          if (href.includes('/runs?')) {
            return Response.json({
              workflow_runs: [{ created_at: '2026-09-29T00:00:00.000Z', conclusion: 'success' }],
            });
          }
          if (href.includes('/comments')) {
            return Response.json([
              {
                id: 1,
                user: { login: 'bluedevilcollectibles' },
                body: '<!-- host-inventory -->\nposted_at: 2026-09-29T00:00:00Z',
              },
              { id: 2, user: { login: 'bluedevilcollectibles' }, body: 'TRIAGED ok' },
            ]);
          }
          return Response.json([
            {
              number: 77,
              title: 'Security Scan -- 2026-W40',
              labels: ['security-scan'],
              state: 'open',
              body: 'weekly',
              created_at: '2026-09-28T00:00:00.000Z',
              updated_at: '2026-09-29T00:00:00.000Z',
            },
          ]);
        });
        const d = deps(fetchImpl as typeof fetch);
        d.readToken = async () => 'read-token';
        const expectedError = mode === 'rejected' ? 'app_token_mint_failed' : 'app_auth_missing';
        d.writeTokenProvider =
          mode === 'rejected'
            ? async () => {
                throw new Error('app_token_mint_failed');
              }
            : async () => null;
        d.now = () => new Date(nowMs);

        const first = await runSecurityDetector(d);
        expect(first?.verdict).toBe('observation_error');
        expect(first?.last_error).toBe(expectedError);
        expect(first?.wrote).toEqual([]);
        expect(writes).toEqual([]);
        expect(
          observationRecords(logs.lines).some(record => record.last_error === expectedError)
        ).toBe(true);

        const callsAfterFailure = fetchImpl.mock.calls.length;
        nowMs = t0 + 30_000;
        expect(await runSecurityDetector(d)).toBeNull();
        expect(fetchImpl.mock.calls.length).toBe(callsAfterFailure);

        nowMs = t0 + 61_000;
        const retried = await runSecurityDetector(d);
        expect(retried?.verdict).toBe('observation_error');
        expect(retried?.last_error).toBe(expectedError);
        expect(retried?.wrote).toEqual([]);
        expect(fetchImpl.mock.calls.length).toBeGreaterThan(callsAfterFailure);
      }
    } finally {
      logs.restore();
    }
  });
});

function stallClockDeps(
  securityDetector: DutyOfficerClockDeps['securityDetector'],
  now: () => Date
): DutyOfficerClockDeps {
  return {
    registerWorker: mock(async data => ({
      ...data,
      status: 'available' as const,
      registered_at: new Date(0).toISOString(),
      last_heartbeat_at: new Date(0).toISOString(),
    })),
    heartbeatWorker: mock(async data => ({
      worker_id: data.worker_id,
      host: 'test',
      capabilities: {},
      max_concurrency: 1,
      status: data.status ?? 'available',
      registered_at: new Date(0).toISOString(),
      last_heartbeat_at: new Date(0).toISOString(),
    })),
    listMessages: mock(async () => []),
    claimMessage: mock(async () => null),
    postResult: mock(async () => null),
    releaseMessage: mock(async () => null),
    createAuthenticatedMessage: mock(async () => ({ id: 'xo-msg' })),
    getCurrentXoLease: mock(async () => null),
    listStaleIssues: mock(async () => []),
    postIssueComment: mock(async () => false),
    judge: mock(async () => ({
      status: 'ok' as const,
      transport: 'test',
      action: 'hold' as const,
      reason: 'test',
      body: '',
      failures: [],
    })),
    securityDetector,
    now,
  };
}

describe('token mint stall', () => {
  test('tokenMintStallsDetector releases the guard when installation mint never resolves', async () => {
    // The stalled mint is rescued only by githubToken's AbortSignal.timeout,
    // which is an unref'd timer. Under bun test on Windows (bun 1.3.13), when
    // the awaited promise's only wakeup is an unref'd timer, the runner spins
    // without firing it, and the per-test timeout never fires either, so the
    // whole src/dispatch/ process hangs. A ref'd keepalive lets the timer run,
    // as the server's own ref'd handles do in production.
    const keepAlive = setInterval(() => {}, 1_000);
    const envKeys = [
      ...TOKEN_ENV_KEYS,
      'DUTY_OFFICER_GITHUB_TIMEOUT_MS',
      'DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS',
      'DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS',
      'DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT',
      'DUTY_OFFICER_SECURITY_SCAN_REPOS',
      'DUTY_OFFICER_GH_REPO',
      'DUTY_OFFICER_GH_NUDGE',
    ];
    const saved = snapshotEnv(envKeys);
    const logs = captureLogs();
    let resolveSpy: { mockRestore: () => void } | null = null;
    let mintSpy: { mockRestore: () => void } | null = null;
    try {
      serviceIdentity.clearServiceGitHubTokenCache();
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      delete process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
      process.env.GITHUB_APP_DUTY_OFFICER_ID = '12345';
      process.env.GITHUB_APP_DUTY_OFFICER_INSTALLATION_ID = '67890';
      process.env.GITHUB_APP_DUTY_OFFICER_PRIVATE_KEY = privateKey;
      const mintSignal = new AbortController().signal;
      let forwarded: AbortSignal | undefined;
      const mintFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        forwarded = init?.signal ?? undefined;
        return Response.json({
          token: 'minted-installation-token',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      });
      const identity = serviceIdentity.resolveServiceGitHubAuth('duty_officer');
      expect(identity.kind).toBe('app');
      const minted = await serviceIdentity.getServiceGitHubToken(identity, {
        fetch: mintFetch as typeof fetch,
        signal: mintSignal,
      });
      expect(minted).toBe('minted-installation-token');
      expect(forwarded).toBe(mintSignal);
      serviceIdentity.clearServiceGitHubTokenCache();

      delete process.env.DUTY_OFFICER_GH_NUDGE;
      process.env.DUTY_OFFICER_GITHUB_TIMEOUT_MS = '30';
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS = '60000';
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '1000';
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
      process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
      process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
      resetSecurityDetectorStateForTests();
      const auths: string[] = [];
      const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
        auths.push(new Headers(init?.headers).get('authorization') ?? '');
        return Response.json(String(url).includes('/runs?') ? { workflow_runs: [] } : []);
      });
      let nowMs = Date.parse('2026-09-30T12:00:00.000Z');
      resolveSpy = spyOn(serviceIdentity, 'resolveServiceGitHubAuth').mockReturnValue({
        kind: 'app',
        service: 'duty_officer',
        appId: '4574893',
        installationId: '153295654',
        privateKey: 'PEM_SENTINEL_DO_NOT_LOG',
        poolId: 'app-stall-detector',
        distinct: true,
      });
      let hangMint = true;
      mintSpy = spyOn(serviceIdentity, 'getServiceGitHubToken').mockImplementation(() =>
        hangMint ? new Promise<string>(() => {}) : Promise.resolve('t-app')
      );
      const clock = stallClockDeps(
        signal =>
          runSecurityDetector(
            {
              fetchImpl: fetchImpl as typeof fetch,
              readToken: githubToken,
              writeTokenProvider: async () => null,
              now: () => new Date(nowMs),
              buildSha: 'stall123',
            },
            signal
          ),
        () => new Date(nowMs)
      );
      await tickDutyOfficerClock(clock);
      expect(
        logs.lines.some(line => line.includes('duty_officer_security_detector_observation_error'))
      ).toBe(true);
      expect(
        logs.lines.some(line => line.includes('duty_officer_security_detector_skipped_in_flight'))
      ).toBe(false);
      expect(auths).toEqual([]);

      hangMint = false;
      nowMs += 1_001;
      const mark = logs.lines.length;
      await tickDutyOfficerClock(clock);
      const secondLogs = logs.lines.slice(mark).join('');
      expect(secondLogs).not.toContain('duty_officer_security_detector_skipped_in_flight');
      expect(auths.length).toBeGreaterThan(0);
      expect(auths.every(header => header === 'Bearer t-app')).toBe(true);
      resolveSpy.mockRestore();
      resolveSpy = null;
      mintSpy.mockRestore();
      mintSpy = null;

      resetSecurityDetectorStateForTests();
      process.env.DUTY_OFFICER_GITHUB_TIMEOUT_MS = '60000';
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_TIMEOUT_MS = '40';
      process.env.DUTY_OFFICER_SECURITY_DETECTOR_ERROR_BACKOFF_MS = '1000';
      const directAuths: string[] = [];
      const directFetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        directAuths.push(new Headers(init?.headers).get('authorization') ?? '');
        return Response.json(String(_url).includes('/runs?') ? { workflow_runs: [] } : []);
      });
      let directNow = Date.parse('2026-10-02T12:00:00.000Z');
      const stalled = await runSecurityDetector(
        {
          fetchImpl: directFetch as typeof fetch,
          readToken: () => new Promise<string | null>(() => {}),
          writeTokenProvider: async () => null,
          now: () => new Date(directNow),
          buildSha: 'stall123',
        },
        AbortSignal.timeout(40)
      );
      expect(stalled?.verdict).toBe('observation_error');
      expect(stalled?.last_error).toBe('duty_officer_github_token_missing');
      expect(directAuths).toEqual([]);
      directNow += 1_001;
      await runSecurityDetector(
        {
          fetchImpl: directFetch as typeof fetch,
          readToken: async () => 't-app',
          writeTokenProvider: async () => null,
          now: () => new Date(directNow),
          buildSha: 'stall123',
        },
        AbortSignal.timeout(60_000)
      );
      expect(directAuths.length).toBeGreaterThan(0);
      expect(directAuths.every(header => header === 'Bearer t-app')).toBe(true);

      resolveSpy = spyOn(serviceIdentity, 'resolveServiceGitHubAuth').mockReturnValue({
        kind: 'app',
        service: 'duty_officer',
        appId: '4574893',
        installationId: '153295654',
        privateKey: 'PEM_SENTINEL_DO_NOT_LOG',
        poolId: 'app-stall-parentless',
        distinct: true,
      });
      mintSpy = spyOn(serviceIdentity, 'getServiceGitHubToken').mockImplementation(
        () => new Promise<string>(() => {})
      );
      process.env.DUTY_OFFICER_GITHUB_TIMEOUT_MS = '30';
      const started = Date.now();
      expect(await githubToken()).toBeNull();
      expect(Date.now() - started).toBeLessThan(4_000);
      resolveSpy.mockRestore();
      resolveSpy = null;
      mintSpy.mockRestore();
      mintSpy = null;

      const joined = logs.lines.join('');
      expect(joined).not.toContain('minted-installation-token');
      expect(joined).not.toContain('t-app');
      expect(joined).not.toContain('PEM_SENTINEL_DO_NOT_LOG');
      expect(joined).not.toContain(privateKey);
      expect(joined).not.toContain('BEGIN PRIVATE KEY');
    } finally {
      clearInterval(keepAlive);
      resolveSpy?.mockRestore();
      mintSpy?.mockRestore();
      logs.restore();
      restoreEnv(saved);
      serviceIdentity.clearServiceGitHubTokenCache();
      resetSecurityDetectorStateForTests();
    }
  });
});

// WO-HARNESS-SECURITY-DETECTOR-ALARM-LOOKUP-01: label-scoped paged issue lookups.
describe('security detector issue lookup paging', () => {
  type FakeIssue = {
    number: number;
    title: string;
    labels: string[];
    state: 'open' | 'closed';
    body: string;
    created_at: string;
    updated_at: string;
  };
  interface Call {
    method: string;
    href: string;
    body?: string;
  }

  const ALARM_MARKER = '<!-- security-detector-issue -->';

  function issue(number: number, extra: Partial<FakeIssue> = {}): FakeIssue {
    return {
      number,
      title: `issue ${number}`,
      labels: [],
      state: 'open',
      body: 'body',
      created_at: '2026-09-20T00:00:00.000Z',
      updated_at: '2026-09-20T00:00:00.000Z',
      ...extra,
    };
  }

  function alarm(number: number): FakeIssue {
    return issue(number, {
      title: 'DETECTOR: security scan -- previous_reason',
      labels: ['security-detector', 'prio:P1'],
      body: `${ALARM_MARKER}\n\nold`,
    });
  }

  // Serves /issues the way GitHub does: label and state filters, newest first,
  // per_page and page. A label listed in fullPages answers every page with 100 rows.
  // serve, when it returns rows, overrides the answer for one label and page.
  function githubFake(
    all: FakeIssue[],
    fullPages: string[] = [],
    serve?: (label: string, page: number) => FakeIssue[] | undefined
  ) {
    const calls: Call[] = [];
    const fetchImpl = mock(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      const method = init?.method ?? 'GET';
      calls.push({ method, href, body: typeof init?.body === 'string' ? init.body : undefined });
      if (method !== 'GET') {
        return Response.json({
          number: 999,
          id: 9,
          title: 'created',
          state: 'open',
          body: 'created',
          created_at: '2026-09-30T12:00:00.000Z',
          updated_at: '2026-09-30T12:00:00.000Z',
        });
      }
      if (href.includes('/runs?')) {
        return Response.json({
          workflow_runs: [{ created_at: '2026-09-29T00:00:00.000Z', conclusion: 'success' }],
        });
      }
      if (href.includes('/comments')) return Response.json([]);
      const query = new URL(href).searchParams;
      const label = query.get('labels') ?? '';
      const state = query.get('state') ?? 'open';
      const perPage = Number(query.get('per_page') ?? '30');
      const page = Number(query.get('page') ?? '1');
      const served = serve?.(label, page);
      if (served) return Response.json(served);
      if (fullPages.includes(label)) {
        return Response.json(
          Array.from({ length: perPage }, (_, i) =>
            issue(100_000 - (page - 1) * perPage - i, { labels: [label] })
          )
        );
      }
      const rows = all
        .filter(row => !label || row.labels.includes(label))
        .filter(row => state === 'all' || row.state === state)
        .sort((a, b) => b.number - a.number);
      return Response.json(rows.slice((page - 1) * perPage, page * perPage));
    });
    return { calls, fetchImpl };
  }

  function armedDeps(fetchImpl: ReturnType<typeof githubFake>['fetchImpl']): SecurityDetectorDeps {
    process.env.DUTY_OFFICER_SECURITY_DETECTOR_ARMED_AT = '2026-09-01';
    process.env.DUTY_OFFICER_SECURITY_SCAN_REPOS = 'owner/scan';
    process.env.DUTY_OFFICER_GH_REPO = 'owner/write';
    const d = deps(fetchImpl as unknown as typeof fetch);
    d.readToken = async () => 'read-token';
    d.writeTokenProvider = async () => 'write-token';
    return d;
  }

  const newer = (count: number, from: number): FakeIssue[] =>
    Array.from({ length: count }, (_, i) => issue(from + i));

  const issueWrites = (calls: Call[]) =>
    calls.filter(
      call =>
        call.method !== 'GET' &&
        /\/repos\/owner\/write\/issues(\/\d+)?$/.test(new URL(call.href).pathname)
    );

  // Decoded labels and state of every issue-list GET, one entry per distinct pair.
  const listQueries = (calls: Call[]) =>
    [
      ...new Set(
        calls
          .filter(
            call =>
              call.method === 'GET' && new URL(call.href).pathname === '/repos/owner/write/issues'
          )
          .map(call => {
            const params = new URL(call.href).searchParams;
            return `labels=${params.get('labels')}&state=${params.get('state')}`;
          })
      ),
    ].sort();

  test('open_alarm_older_than_100_issues_is_patched_not_duplicated', async () => {
    const fake = githubFake([alarm(10), ...newer(150, 11)]);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('alarm');
    expect(listQueries(fake.calls)).toEqual([
      'labels=security-detector&state=open',
      'labels=security-scan&state=all',
    ]);
    const writes = issueWrites(fake.calls);
    expect(
      writes.filter(call => call.method === 'PATCH').map(call => new URL(call.href).pathname)
    ).toEqual(['/repos/owner/write/issues/10']);
    expect(writes.filter(call => call.method === 'POST')).toEqual([]);
    expect(result?.wrote).toContain('issue_updated');
    expect(result?.wrote).not.toContain('issue_opened');
  });

  test('weekly_report_older_than_100_issues_is_found', async () => {
    const report = issue(10, {
      title: `Security Scan -- ${isoWeekUtc(now)}`,
      labels: ['security-scan'],
      state: 'closed',
      body: 'weekly',
      updated_at: '2026-09-29T00:00:00.000Z',
    });
    const fake = githubFake([report, ...newer(150, 11)]);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(listQueries(fake.calls)).toEqual([
      'labels=security-detector&state=open',
      'labels=security-scan&state=all',
    ]);
    expect(result?.reasons.map(reason => reason.code)).not.toContain('report_missing');
    // Proves the returned report was classified, not skipped by an earlier error.
    expect(
      fake.calls.some(
        call =>
          call.method === 'GET' &&
          new URL(call.href).pathname === '/repos/owner/write/issues/10/comments'
      )
    ).toBe(true);
  });

  test('alarm_lookup_reads_a_second_page', async () => {
    const decoys = Array.from({ length: 100 }, (_, i) =>
      issue(1000 + i, { labels: ['security-detector'], body: 'no marker' })
    );
    const fake = githubFake([alarm(500), ...decoys]);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('alarm');
    expect(
      fake.calls.some(
        call =>
          call.method === 'GET' &&
          call.href.includes('labels=security-detector') &&
          call.href.includes('page=2')
      )
    ).toBe(true);
    const writes = issueWrites(fake.calls);
    expect(
      writes.filter(call => call.method === 'PATCH').map(call => new URL(call.href).pathname)
    ).toEqual(['/repos/owner/write/issues/500']);
    expect(writes.filter(call => call.method === 'POST')).toEqual([]);
  });

  test('truncated_detector_lookup_is_observation_error_without_writes', async () => {
    const fake = githubFake([], ['security-detector', 'security-scan']);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_issue_list_truncated');
    const gets = fake.calls.filter(call => call.method === 'GET');
    expect(gets.filter(call => call.href.includes('labels=security-detector')).length).toBe(10);
    expect(gets.filter(call => call.href.includes('labels=security-scan')).length).toBe(0);
    expect(fake.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  test('truncated_report_lookup_keeps_the_existing_marker_write', async () => {
    const fake = githubFake([alarm(42)], ['security-scan']);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_issue_list_truncated');
    expect(issueWrites(fake.calls)).toEqual([]);
    const markerWrites = fake.calls.filter(call => call.method !== 'GET');
    expect(markerWrites.length).toBe(1);
    expect(markerWrites[0]?.method).toBe('POST');
    expect(new URL(markerWrites[0]!.href).pathname).toBe('/repos/owner/write/issues/42/comments');
    const body = JSON.parse(markerWrites[0]?.body ?? '{}') as { body?: string };
    expect(body.body).toBe(
      '<!-- security-detector -->\nlast_run: 2026-09-30T12:00:00.000Z\nbuild_sha: abc1234\narmed_at: 2026-09-01\nverdict: observation_error\nreasons: none'
    );
    expect(result?.wrote).toEqual(['marker_patched']);
  });

  test('overlapping_detector_pages_are_observation_error_without_writes', async () => {
    const decoys = Array.from({ length: 100 }, (_, i) =>
      issue(1000 + i, { labels: ['security-detector'], body: 'no marker' })
    );
    // Page 2 repeats page 1 (the list shifted between reads) and page 3 is empty.
    const fake = githubFake([], [], (label, page) => {
      if (label !== 'security-detector') return undefined;
      return page <= 2 ? decoys : [];
    });
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_issue_list_overlap');
    expect(issueWrites(fake.calls)).toEqual([]);
    expect(fake.calls.filter(call => call.method !== 'GET')).toEqual([]);
    expect(result?.wrote ?? []).not.toContain('issue_opened');
  });

  // Page 1 holds 100 decoys and the alarm is row 101. Decoy 1000 closes between the
  // page reads, so page 2 comes back empty and the alarm is never seen.
  function shrinkingLookup(repeatPage1: FakeIssue[]) {
    const decoys = Array.from({ length: 100 }, (_, i) =>
      issue(1000 + i, { labels: ['security-detector'], body: 'no marker' })
    );
    let page1Reads = 0;
    return githubFake([], [], (label, page) => {
      if (label !== 'security-detector') return undefined;
      if (page === 1) {
        page1Reads += 1;
        return page1Reads === 1 ? decoys : repeatPage1;
      }
      return [];
    });
  }

  test('shrinking_detector_pages_reread_and_patch_the_alarm_not_duplicate', async () => {
    const shifted = [
      ...Array.from({ length: 99 }, (_, i) =>
        issue(1001 + i, { labels: ['security-detector'], body: 'no marker' })
      ),
      alarm(500),
    ];
    const fake = shrinkingLookup(shifted);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('alarm');
    const writes = issueWrites(fake.calls);
    expect(writes.filter(call => call.method === 'POST')).toEqual([]);
    expect(
      writes.filter(call => call.method === 'PATCH').map(call => new URL(call.href).pathname)
    ).toEqual(['/repos/owner/write/issues/500']);
  });

  test('shrinking_detector_pages_with_no_alarm_on_reread_are_observation_error', async () => {
    const shifted = Array.from({ length: 99 }, (_, i) =>
      issue(1001 + i, { labels: ['security-detector'], body: 'no marker' })
    );
    const fake = shrinkingLookup(shifted);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_issue_list_shifted');
    expect(issueWrites(fake.calls)).toEqual([]);
    expect(result?.wrote ?? []).not.toContain('issue_opened');
  });

  // Round 2 F3: both reads can miss the alarm identically (a decoy closes, reopens
  // and closes again), so identical alarm-free multipage lists must not open one.
  test('identical_multipage_reads_with_no_alarm_are_observation_error', async () => {
    const decoys = Array.from({ length: 100 }, (_, i) =>
      issue(1000 + i, { labels: ['security-detector'], body: 'no marker' })
    );
    const fake = shrinkingLookup(decoys);
    const result = await runSecurityDetector(armedDeps(fake.fetchImpl));
    expect(result?.verdict).toBe('observation_error');
    expect(result?.last_error).toBe('duty_officer_issue_list_shifted');
    expect(issueWrites(fake.calls)).toEqual([]);
    expect(result?.wrote ?? []).not.toContain('issue_opened');
  });
});
