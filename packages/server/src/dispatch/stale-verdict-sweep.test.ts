/**
 * Tests for the stale-verdict sweep (bdc-harness #782 part 3).
 *
 * Headline stop condition: "the sweep enqueues once" -- one re-review per stale
 * candidate, and a second sweep over the same completion enqueues nothing.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  recheckIdempotencyKey,
  type StandingVerdict,
} from '@archon/overseer/pr-review-check-ingest';
import {
  DEFAULT_STALE_SWEEP_MAX,
  blockingCheckNamesFromVerdict,
  createMemorySweepCursor,
  resolveStaleSweepMax,
  runStaleVerdictSweep,
  verdictIsStale,
  type LatestCheckCompletion,
  type StaleVerdictSweepDeps,
  type SweepCandidate,
} from './stale-verdict-sweep';
import { readLatestCheckCompletion, selectLatestCompletion } from './stale-verdict-sweep-wiring';

const HEAD = '5ac93b765ac93b765ac93b765ac93b765ac93b76';

/**
 * `cursorSeq` defaults to the PR number so a list of candidates built here is
 * strictly ascending, exactly as the keyset query returns them.
 */
function candidate(prNumber = 777, headSha = HEAD, cursorSeq = prNumber): SweepCandidate {
  return { owner: 'thinmansoftware', repo: 'bdc-harness', prNumber, headSha, cursorSeq };
}

/** A CHANGES_REQUESTED verdict recorded BEFORE the check completion below. */
const STALE_VERDICT: StandingVerdict = {
  headSha: HEAD,
  disposition: 'changes_requested',
  summary: '[major] checks/test (windows-latest) failed',
  recordedAt: '2026-09-07T12:07:00.000Z',
};

/** The re-run that went green AFTER the verdict was recorded. */
const COMPLETION: LatestCheckCompletion = {
  checkId: 'check_run:555',
  checkName: 'test (windows-latest)',
  conclusion: 'success',
  completedAt: '2026-09-07T16:15:00.000Z',
  // The whole suite is green: staleness alone no longer authorizes an enqueue
  // (#786 review @18df6323), so the default fixture is the happy path.
  allChecksGreen: true,
};

interface Recorded {
  enqueued: { idempotencyKey: string; prNumber: number }[];
  githubReads: number;
}

function makeDeps(
  candidates: SweepCandidate[],
  recorded: Recorded,
  overrides: Partial<StaleVerdictSweepDeps> = {}
): StaleVerdictSweepDeps {
  const rows = new Map<string, string>();
  return {
    // KEYSET-aware, exactly like the real listing: rows strictly after the
    // given seq, ascending, returned as a PAGE. A double that sliced by array
    // index -- or that returned a bare array -- would hide the very bugs the
    // cursor and the raw-position contract exist to fix.
    listCandidates: mock(async (limit, afterSeq = 0) => {
      const slice = candidates.filter(row => row.cursorSeq > afterSeq).slice(0, limit);
      return {
        candidates: slice,
        lastRawSeq: slice[slice.length - 1]?.cursorSeq ?? 0,
        rawCount: slice.length,
        discarded: 0,
      };
    }),
    readStandingVerdict: mock(async () => STALE_VERDICT),
    readLatestCheckCompletion: mock(async () => {
      recorded.githubReads += 1;
      return COMPLETION;
    }),
    enqueueRecheckWork: mock(async input => {
      recorded.enqueued.push({
        idempotencyKey: input.idempotencyKey,
        prNumber: input.prNumber,
      });
      const existing = rows.get(input.idempotencyKey);
      if (existing) return { messageId: existing, alreadyExisted: true };
      const messageId = `msg-${rows.size + 1}`;
      rows.set(input.idempotencyKey, messageId);
      return { messageId, alreadyExisted: false };
    }),
    ...overrides,
  };
}

describe('runStaleVerdictSweep', () => {
  test('enqueues exactly one re-review for a stale check-caused verdict, and nothing on a second sweep', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded);

    const first = await runStaleVerdictSweep(deps, 3);
    expect(first.enqueued).toBe(1);
    expect(first.duplicates).toBe(0);
    expect(recorded.enqueued).toHaveLength(1);

    // Second sweep over the SAME completion: the shared idempotency key means
    // the row already exists. One re-review per (head, check), whichever path
    // notices it first.
    const second = await runStaleVerdictSweep(deps, 3);
    expect(second.enqueued).toBe(0);
    expect(second.duplicates).toBe(1);
    expect(new Set(recorded.enqueued.map(row => row.idempotencyKey)).size).toBe(1);
  });

  test('re-reviews a no-findings evidence_error head once after its checks complete', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const recordedAt = '2026-12-03T17:24:05.000Z';
    const completedAt = '2026-12-03T17:34:05.000Z';
    const verdict: StandingVerdict = {
      headSha: HEAD,
      disposition: 'changes_requested',
      summary:
        'The independent review could not reach a determinate verdict. No approval was issued. Reason code: evidence_error.',
      recordedAt,
    };
    const completion: LatestCheckCompletion = {
      checkId: 'check_run:6174899682',
      checkName: 'Test',
      conclusion: 'success',
      completedAt,
      allChecksGreen: true,
    };
    const deps = makeDeps([candidate()], recorded, {
      readStandingVerdict: mock(async () => verdict),
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        return completion;
      }),
    });

    const first = await runStaleVerdictSweep(deps, 3);
    expect(first.enqueued).toBe(1);
    expect(first.duplicates).toBe(0);
    expect(recorded.enqueued).toEqual([
      {
        idempotencyKey: recheckIdempotencyKey({
          owner: 'thinmansoftware',
          repo: 'bdc-harness',
          prNumber: 777,
          headSha: HEAD,
          checkId: completion.checkId,
        }),
        prNumber: 777,
      },
    ]);

    const second = await runStaleVerdictSweep(deps, 3);
    expect(second.enqueued).toBe(0);
    expect(second.duplicates).toBe(1);
    expect(new Set(recorded.enqueued.map(row => row.idempotencyKey)).size).toBe(1);
  });

  test('re-reviews a COMMENT review_incomplete no-findings head once after its checks complete', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const verdict: StandingVerdict = {
      headSha: HEAD,
      disposition: 'review_incomplete',
      summary:
        'The independent review could not reach a determinate verdict. No approval was issued. Reason code: evidence_error.\nMissing evidence: check_runs.',
      recordedAt: '2026-12-03T17:24:05.000Z',
    };
    const completion: LatestCheckCompletion = {
      checkId: 'check_run:88001',
      checkName: 'CI',
      conclusion: 'success',
      completedAt: '2026-12-03T17:34:05.000Z',
      allChecksGreen: true,
    };
    const deps = makeDeps([candidate()], recorded, {
      readStandingVerdict: mock(async () => verdict),
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        return completion;
      }),
    });

    const first = await runStaleVerdictSweep(deps, 3);
    expect(first.enqueued).toBe(1);
    expect(recorded.enqueued).toHaveLength(1);

    const second = await runStaleVerdictSweep(deps, 3);
    expect(second.enqueued).toBe(0);
    expect(second.duplicates).toBe(1);
  });

  test('honours the per-heartbeat bound', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const candidates = [1, 2, 3, 4, 5, 6].map(number => candidate(number, `head-${number}`));
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => ({
        ...STALE_VERDICT,
        headSha: input.headSha,
      })),
    });

    const result = await runStaleVerdictSweep(deps, 2);

    expect(result.enqueued).toBe(2);
    expect(recorded.enqueued).toHaveLength(2);
    // EXACTLY the budget, not merely "no more than a multiple of it": the
    // budget is spent per candidate touched, so it caps GitHub reads directly.
    expect(recorded.githubReads).toBe(2);
    expect(result.examined).toBe(2);
  });

  // Overseer review finding, PR #786 @5b53b394. The budget used to be spent
  // only on a SUCCESSFUL enqueue, so a heartbeat that enqueued nothing never
  // advanced the stopping counter and walked the whole over-fetched candidate
  // list -- max*5 GitHub reads from a bound advertised as max.
  test('three non-stale candidates exhaust the budget with zero enqueues, and a fourth is never read', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const touched: number[] = [];
    const candidates = [1, 2, 3, 4].map(number => candidate(number, `head-${number}`));
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => {
        touched.push(input.prNumber);
        // Authorized (check-caused CHANGES_REQUESTED) but NOT stale: the
        // verdict postdates the completion, so nothing is ever enqueued.
        return { ...STALE_VERDICT, headSha: input.headSha, recordedAt: '2026-09-07T18:00:00.000Z' };
      }),
    });

    const result = await runStaleVerdictSweep(deps, 3);

    expect(result.enqueued).toBe(0);
    expect(recorded.enqueued).toHaveLength(0);
    // The budget was fully spent on candidates that produced nothing.
    expect(result.examined).toBe(3);
    expect(recorded.githubReads).toBe(3);
    // The fourth candidate is never touched at all -- not read from the store,
    // and certainly not read from GitHub.
    expect(touched).toEqual([1, 2, 3]);
    expect(touched).not.toContain(4);
  });

  test('duplicates also spend the budget, so a re-swept backlog cannot exceed it', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const candidates = [1, 2, 3, 4, 5].map(number => candidate(number, `head-${number}`));
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => ({ ...STALE_VERDICT, headSha: input.headSha })),
      // Every candidate is already queued by the webhook path.
      enqueueRecheckWork: mock(async () => ({ messageId: 'existing', alreadyExisted: true })),
    });

    const result = await runStaleVerdictSweep(deps, 2);

    expect(result.enqueued).toBe(0);
    expect(result.duplicates).toBe(2);
    expect(recorded.githubReads).toBe(2);
  });

  test('completion-less candidates also spend the budget', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const candidates = [1, 2, 3, 4, 5].map(number => candidate(number, `head-${number}`));
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => ({ ...STALE_VERDICT, headSha: input.headSha })),
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        return null;
      }),
    });

    const result = await runStaleVerdictSweep(deps, 2);

    expect(result.enqueued).toBe(0);
    expect(result.examined).toBe(2);
    expect(recorded.githubReads).toBe(2);
  });

  test('an unsweepable candidate refunds its slot, because it costs no GitHub read', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    // Two approved PRs at the head of the list, then two genuinely stale ones.
    const candidates = [1, 2, 3, 4].map(number => candidate(number, `head-${number}`));
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input =>
        input.prNumber <= 2
          ? { headSha: input.headSha, disposition: 'approved', summary: null, recordedAt: null }
          : { ...STALE_VERDICT, headSha: input.headSha }
      ),
    });

    const result = await runStaleVerdictSweep(deps, 2);

    // The approved pair did not starve the budget: both stale PRs were swept.
    expect(result.enqueued).toBe(2);
    // And the refund never inflates the GitHub-read ceiling.
    expect(recorded.githubReads).toBe(2);
  });

  test('never lists more candidates than the budget plus a bounded lookahead', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const requested: number[] = [];
    const deps = makeDeps([], recorded, {
      listCandidates: mock(async limit => {
        requested.push(limit);
        return { candidates: [], lastRawSeq: 0, rawCount: 0, discarded: 0 };
      }),
    });

    await runStaleVerdictSweep(deps, 3);

    // Additive, never multiplicative: the old `max * 5` fetch is what made the
    // unbounded read count reachable in the first place.
    expect(requested).toHaveLength(1);
    expect(requested[0]).toBeLessThanOrEqual(3 + 5);
    expect(requested[0]).toBeGreaterThanOrEqual(3);
  });

  test('a bound of zero disables the sweep entirely', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded);
    const result = await runStaleVerdictSweep(deps, 0);
    expect(result).toEqual({
      examined: 0,
      enqueued: 0,
      duplicates: 0,
      consumed: 0,
      afterSeq: 0,
      discarded: 0,
      skippedNotGreen: 0,
    });
    expect(deps.listCandidates).not.toHaveBeenCalled();
  });

  test('an APPROVED verdict is never swept and costs no GitHub read', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readStandingVerdict: mock(async () => ({
        headSha: HEAD,
        disposition: 'approved',
        summary: 'No blocking findings.',
        recordedAt: '2026-09-07T12:07:00.000Z',
      })),
    });

    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.enqueued).toBe(0);
    expect(recorded.githubReads).toBe(0);
  });

  test('a CODE-caused rejection is never swept', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readStandingVerdict: mock(async () => ({
        headSha: HEAD,
        disposition: 'changes_requested',
        summary: '[blocker] src/index.ts: unhandled promise rejection',
        recordedAt: '2026-09-07T12:07:00.000Z',
      })),
    });

    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.enqueued).toBe(0);
    expect(recorded.githubReads).toBe(0);
  });
});

/**
 * Overseer review finding, PR #786 @939d42f7: THE BACKSTOP COULD STARVE
 * PERMANENTLY.
 *
 * The local eligibility check refunds its budget slot, so an ineligible
 * candidate costs no GitHub read -- but it still consumes a slot in the
 * `max + lookahead` FETCHED ARRAY. With a fixed window, a run of approved or
 * code-rejected PRs at the window's start exhausted the array with the budget
 * unspent, and every later heartbeat re-fetched the identical rows. An eligible
 * stale verdict past the window was never examined, on any heartbeat, ever.
 */
describe('cursor: the sweep window advances across heartbeats', () => {
  /**
   * 20 completed reviews. The first 8 -- the whole default fetch window of
   * max(3) + lookahead(5) -- are ineligible. The 9th is a checks-only
   * CHANGES_REQUESTED at a now-green head, i.e. exactly what the backstop
   * exists to find.
   */
  function starvationCandidates(): SweepCandidate[] {
    return Array.from({ length: 20 }, (_, index) => candidate(index + 1, `head-${index + 1}`));
  }

  const ELIGIBLE_PR = 9;

  function verdictFor(prNumber: number): StandingVerdict {
    if (prNumber === ELIGIBLE_PR) return { ...STALE_VERDICT, headSha: `head-${prNumber}` };
    // Ineligible: approved (first 8) or a code finding. Neither authorizes, and
    // both refund their slot without a GitHub read.
    return prNumber <= 8
      ? {
          headSha: `head-${prNumber}`,
          disposition: 'approved',
          summary: 'No blocking findings.',
          recordedAt: '2026-09-07T12:07:00.000Z',
        }
      : {
          headSha: `head-${prNumber}`,
          disposition: 'changes_requested',
          summary: '[blocker] src/index.ts: unhandled promise rejection',
          recordedAt: '2026-09-07T12:07:00.000Z',
        };
  }

  test('the 9th candidate is reached within a bounded number of heartbeats, never starved', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const candidates = starvationCandidates();
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => verdictFor(input.prNumber)),
    });

    const cursor = createMemorySweepCursor();
    const max = 3;
    const perHeartbeatReads: number[] = [];

    let enqueuedTotal = 0;
    // The documented bound: the window is max+5 = 8 wide and advances by what
    // it consumes, so candidate 9 is reached on the SECOND heartbeat.
    for (let heartbeat = 0; heartbeat < 2; heartbeat += 1) {
      const before = recorded.githubReads;
      const result = await runStaleVerdictSweep(deps, max, cursor);
      perHeartbeatReads.push(recorded.githubReads - before);
      enqueuedTotal += result.enqueued;
    }

    // THE REGRESSION GUARD: before the cursor this was 0 forever.
    expect(enqueuedTotal).toBe(1);
    expect(recorded.enqueued).toHaveLength(1);
    expect(recorded.enqueued[0]?.prNumber).toBe(ELIGIBLE_PR);
    // The GitHub-read bound is intact on every heartbeat.
    for (const reads of perHeartbeatReads) expect(reads).toBeLessThanOrEqual(max);
  });

  test('the first heartbeat spends no budget yet still advances the cursor', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps(starvationCandidates(), recorded, {
      readStandingVerdict: mock(async input => verdictFor(input.prNumber)),
    });
    const cursor = createMemorySweepCursor();

    const first = await runStaleVerdictSweep(deps, 3, cursor);

    // All 8 fetched candidates were ineligible: nothing examined, no GitHub
    // read, budget fully refunded -- and yet progress was made.
    expect(first.examined).toBe(0);
    expect(recorded.githubReads).toBe(0);
    expect(first.consumed).toBe(8);
    // The resume token is the 8th candidate's DATABASE position, not a count.
    expect(first.afterSeq).toBe(8);
    expect(await cursor.read()).toBe(8);
  });

  test('the cursor rewinds at the end of the store so the sweep never stops', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    // Fewer candidates than one window: the page is short, so the sweep is
    // already at the end and must rewind rather than walk off into positions
    // that return nothing and stop sweeping forever.
    const deps = makeDeps([candidate(1, 'head-1'), candidate(2, 'head-2')], recorded, {
      readStandingVerdict: mock(async input => ({
        headSha: input.headSha,
        disposition: 'approved',
        summary: 'No blocking findings.',
        recordedAt: '2026-09-07T12:07:00.000Z',
      })),
    });
    const cursor = createMemorySweepCursor();

    await runStaleVerdictSweep(deps, 3, cursor);
    expect(await cursor.read()).toBe(0);

    // And from a cursor already past the end, it rewinds rather than sticking.
    const past = createMemorySweepCursor(50);
    await runStaleVerdictSweep(deps, 3, past);
    expect(await past.read()).toBe(0);
  });

  test('a cursor whose read throws restarts the walk instead of failing the heartbeat', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps(starvationCandidates(), recorded, {
      readStandingVerdict: mock(async input => verdictFor(input.prNumber)),
    });
    const broken = {
      read: async (): Promise<number> => {
        throw new Error('db_down');
      },
      write: async (): Promise<void> => {
        throw new Error('db_down');
      },
    };

    // Must not throw: the sweep rides the review worker heartbeat that carries
    // the primary review path.
    const result = await runStaleVerdictSweep(deps, 3, broken);
    expect(result.consumed).toBe(8);
  });

  test('the GitHub-read bound holds on every heartbeat of a full walk', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    // Every candidate eligible AND stale: the worst case for read volume.
    const deps = makeDeps(starvationCandidates(), recorded, {
      readStandingVerdict: mock(async input => ({
        ...STALE_VERDICT,
        headSha: input.headSha,
      })),
    });
    const cursor = createMemorySweepCursor();
    const max = 3;

    for (let heartbeat = 0; heartbeat < 10; heartbeat += 1) {
      const before = recorded.githubReads;
      await runStaleVerdictSweep(deps, max, cursor);
      expect(recorded.githubReads - before).toBeLessThanOrEqual(max);
    }
  });

  test('successive heartbeats fetch DIFFERENT slices, never the same page twice', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const requestedAfterSeq: number[] = [];
    const candidates = starvationCandidates();
    const deps = makeDeps(candidates, recorded, {
      readStandingVerdict: mock(async input => verdictFor(input.prNumber)),
      listCandidates: mock(async (limit, afterSeq = 0) => {
        requestedAfterSeq.push(afterSeq);
        const slice = candidates.filter(row => row.cursorSeq > afterSeq).slice(0, limit);
        return {
          candidates: slice,
          lastRawSeq: slice[slice.length - 1]?.cursorSeq ?? 0,
          rawCount: slice.length,
          discarded: 0,
        };
      }),
    });
    const cursor = createMemorySweepCursor();

    for (let heartbeat = 0; heartbeat < 3; heartbeat += 1) {
      await runStaleVerdictSweep(deps, 3, cursor);
    }

    // THE REGRESSION GUARD for the second finding: with an in-memory offset
    // applied to a hard-capped page, every heartbeat asked for the same slice.
    expect(requestedAfterSeq).toEqual([0, 8, 16]);
    expect(new Set(requestedAfterSeq).size).toBe(requestedAfterSeq.length);
  });

  /**
   * Overseer review finding, PR #786 @18df6323: THE SWEEP ENQUEUED ON ANY
   * NEWER COMPLETION.
   *
   * `verdictIsStale` is a timestamp comparison -- it says something completed
   * after the reviewer spoke, not that the something was good news. A re-run
   * that failed again, a cancelled job, or an unrelated check going green all
   * satisfied it while leaving the rejection exactly as valid as it was.
   */
  test('a stale verdict whose named check is STILL RED is not swept', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        // Newer than the verdict (so stale), but the suite is not green.
        return { ...COMPLETION, conclusion: 'failure', allChecksGreen: false };
      }),
    });

    const result = await runStaleVerdictSweep(deps, 3);

    // THE REGRESSION GUARD: this enqueued before the fix.
    expect(result.enqueued).toBe(0);
    expect(recorded.enqueued).toHaveLength(0);
    expect(result.skippedNotGreen).toBe(1);
    // The GitHub read was still spent -- the budget accounting is unchanged.
    expect(result.examined).toBe(1);
    expect(recorded.githubReads).toBe(1);
  });

  test('a green LATEST check does not sweep while another check is still red', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        // The latest completion passed, but the suite as a whole has not.
        return { ...COMPLETION, conclusion: 'success', allChecksGreen: false };
      }),
    });

    const result = await runStaleVerdictSweep(deps, 3);

    expect(result.enqueued).toBe(0);
    expect(result.skippedNotGreen).toBe(1);
  });

  test('a named required check that is green still sweeps while optional lint is red', async () => {
    const octokit = {
      checks: {
        listForRef: mock(async () => ({
          data: {
            check_runs: [
              {
                id: 1,
                name: 'lint',
                status: 'completed',
                conclusion: 'failure',
                completed_at: '2026-09-07T10:00:00Z',
              },
              {
                id: 555,
                name: 'test (windows-latest)',
                status: 'completed',
                conclusion: 'success',
                completed_at: '2026-09-07T16:15:00Z',
              },
            ],
          },
        })),
      },
    };
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: (input, names) => readLatestCheckCompletion(octokit, input, names),
    });
    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.enqueued).toBe(1);
    expect(result.skippedNotGreen).toBe(0);
    expect(recorded.enqueued).toHaveLength(1);
  });

  test('a completion with no allChecksGreen field fails CLOSED', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: mock(async () => {
        recorded.githubReads += 1;
        const { allChecksGreen: _omitted, ...withoutFlag } = COMPLETION;
        return withoutFlag;
      }),
    });

    const result = await runStaleVerdictSweep(deps, 3);

    expect(result.enqueued).toBe(0);
    expect(result.skippedNotGreen).toBe(1);
  });

  test('a verdict NEWER than the completion is not stale', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readStandingVerdict: mock(async () => ({
        ...STALE_VERDICT,
        recordedAt: '2026-09-07T18:00:00.000Z',
      })),
    });

    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.examined).toBe(1);
    expect(result.enqueued).toBe(0);
  });

  test('a head with no completed check is skipped', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: mock(async () => null),
    });

    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.enqueued).toBe(0);
  });

  test('one failing candidate does not abort the sweep', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    let calls = 0;
    const deps = makeDeps([candidate(1, 'head-1'), candidate(2, 'head-2')], recorded, {
      readStandingVerdict: mock(async input => {
        calls += 1;
        if (calls === 1) throw new Error('store_unavailable');
        return { ...STALE_VERDICT, headSha: input.headSha };
      }),
    });

    const result = await runStaleVerdictSweep(deps, 3);
    expect(result.enqueued).toBe(1);
  });

  test('a candidate-listing failure returns an empty result rather than throwing', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([], recorded, {
      listCandidates: mock(async () => {
        throw new Error('db_down');
      }),
    });

    await expect(runStaleVerdictSweep(deps, 3)).resolves.toEqual({
      examined: 0,
      enqueued: 0,
      duplicates: 0,
      consumed: 0,
      afterSeq: 0,
      discarded: 0,
      skippedNotGreen: 0,
    });
  });

  /**
   * Overseer review finding, PR #786 @e80159e4: A PAGE OF UNPARSEABLE ROWS
   * RESET THE WALK.
   *
   * `listCandidates` returned only PARSED candidates, so a page whose rows all
   * failed parse/validation looked exactly like the end of the store: the
   * caller rewound the cursor to 0 and did it again on the next heartbeat,
   * forever. Anything past the malformed block was unreachable.
   *
   * Live store 2026-09-08: 8 of 423 done run_review rows already have
   * unparseable or incomplete bodies, so this path runs in production today.
   */
  test('a page whose rows ALL fail to parse advances past them instead of rewinding', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([], recorded, {
      // Raw rows exist and end at seq 50; none of them parsed.
      listCandidates: mock(async () => ({
        candidates: [],
        lastRawSeq: 50,
        rawCount: 8,
        discarded: 8,
      })),
    });
    const cursor = createMemorySweepCursor();

    const result = await runStaleVerdictSweep(deps, 3, cursor);

    // THE REGRESSION GUARD: this was 0 (a rewind) before the fix.
    expect(result.afterSeq).toBe(50);
    expect(await cursor.read()).toBe(50);
    // The discard count is reported so a malformed run is visible.
    expect(result.discarded).toBe(8);
    expect(recorded.githubReads).toBe(0);
  });

  test('a page of ZERO RAW ROWS is the only thing that rewinds the walk', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([], recorded, {
      listCandidates: mock(async () => ({
        candidates: [],
        lastRawSeq: 0,
        rawCount: 0,
        discarded: 0,
      })),
    });
    const cursor = createMemorySweepCursor(500);

    const result = await runStaleVerdictSweep(deps, 3, cursor);

    expect(result.afterSeq).toBe(0);
    expect(await cursor.read()).toBe(0);
  });

  test('a full raw page yielding few candidates does not read as end-of-store', async () => {
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    // 8 raw rows (a full page for max=3) but only one parsed: the walk must
    // advance to the last RAW row, not rewind because the candidate count was
    // shorter than the requested limit.
    const only = candidate(1, 'head-1', 3);
    const deps = makeDeps([], recorded, {
      readStandingVerdict: mock(async input => ({ ...STALE_VERDICT, headSha: input.headSha })),
      listCandidates: mock(async () => ({
        candidates: [only],
        lastRawSeq: 40,
        rawCount: 8,
        discarded: 7,
      })),
    });
    const cursor = createMemorySweepCursor();

    const result = await runStaleVerdictSweep(deps, 3, cursor);

    expect(result.afterSeq).toBe(40);
    expect(result.discarded).toBe(7);
  });
});

describe('verdictIsStale', () => {
  test('a verdict with no timestamp is never treated as stale', () => {
    expect(verdictIsStale({ ...STALE_VERDICT, recordedAt: null }, COMPLETION)).toBe(false);
    expect(verdictIsStale({ ...STALE_VERDICT, recordedAt: undefined }, COMPLETION)).toBe(false);
  });

  test('unparseable timestamps fail closed', () => {
    expect(verdictIsStale({ ...STALE_VERDICT, recordedAt: 'not-a-date' }, COMPLETION)).toBe(false);
    expect(verdictIsStale(STALE_VERDICT, { ...COMPLETION, completedAt: 'not-a-date' })).toBe(false);
  });

  test('an exactly-simultaneous completion is not stale', () => {
    expect(
      verdictIsStale(STALE_VERDICT, { ...COMPLETION, completedAt: STALE_VERDICT.recordedAt! })
    ).toBe(false);
  });
});

describe('resolveStaleSweepMax', () => {
  test('defaults to 3', () => {
    expect(resolveStaleSweepMax({})).toBe(DEFAULT_STALE_SWEEP_MAX);
    expect(DEFAULT_STALE_SWEEP_MAX).toBe(3);
  });

  test('reads the env override', () => {
    expect(resolveStaleSweepMax({ OVERSEER_STALE_VERDICT_SWEEP_MAX: '10' })).toBe(10);
    expect(resolveStaleSweepMax({ OVERSEER_STALE_VERDICT_SWEEP_MAX: '0' })).toBe(0);
  });

  test('rejects nonsense and caps the ceiling', () => {
    expect(resolveStaleSweepMax({ OVERSEER_STALE_VERDICT_SWEEP_MAX: 'many' })).toBe(
      DEFAULT_STALE_SWEEP_MAX
    );
    expect(resolveStaleSweepMax({ OVERSEER_STALE_VERDICT_SWEEP_MAX: '-4' })).toBe(
      DEFAULT_STALE_SWEEP_MAX
    );
    expect(resolveStaleSweepMax({ OVERSEER_STALE_VERDICT_SWEEP_MAX: '9999' })).toBe(50);
  });
});

describe('selectLatestCompletion', () => {
  test('picks the most recently completed run', () => {
    const latest = selectLatestCompletion([
      {
        id: 1,
        name: 'lint',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-09-07T10:00:00Z',
      },
      {
        id: 2,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-09-07T16:15:00Z',
      },
      { id: 3, name: 'build', status: 'in_progress', conclusion: null, completed_at: null },
    ]);
    expect(latest?.checkId).toBe('check_run:2');
    expect(latest?.checkName).toBe('test');
    expect(latest?.completedAt).toBe('2026-09-07T16:15:00Z');
  });

  test('returns null when nothing has completed', () => {
    expect(
      selectLatestCompletion([
        { id: 1, name: 'test', status: 'in_progress', conclusion: null, completed_at: null },
      ])
    ).toBeNull();
    expect(selectLatestCompletion([])).toBeNull();
  });

  /**
   * The whole-suite flag (#786 review @18df6323). Computed from the same list
   * the latest-completion scan walks, so the stricter test costs no extra
   * GitHub read.
   */
  test('allChecksGreen is true only when EVERY run completed in a passing state', () => {
    const green = selectLatestCompletion([
      {
        id: 1,
        name: 'lint',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-09-07T10:00:00Z',
      },
      {
        id: 2,
        name: 'test',
        status: 'completed',
        conclusion: 'skipped',
        completed_at: '2026-09-07T16:15:00Z',
      },
    ]);
    expect(green?.allChecksGreen).toBe(true);

    // One failure anywhere in the suite disqualifies the head, even though the
    // LATEST completion passed.
    const oneRed = selectLatestCompletion([
      {
        id: 1,
        name: 'lint',
        status: 'completed',
        conclusion: 'failure',
        completed_at: '2026-09-07T10:00:00Z',
      },
      {
        id: 2,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-09-07T16:15:00Z',
      },
    ]);
    expect(oneRed?.conclusion).toBe('success');
    expect(oneRed?.allChecksGreen).toBe(false);

    // A run still in flight also disqualifies: the suite is not settled.
    const stillRunning = selectLatestCompletion([
      {
        id: 1,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        completed_at: '2026-09-07T16:15:00Z',
      },
      { id: 2, name: 'build', status: 'in_progress', conclusion: null, completed_at: null },
    ]);
    expect(stillRunning?.allChecksGreen).toBe(false);

    // Same check name, older failed attempt retained by listForRef: only the
    // newest attempt is current suite state.
    const rerunGreen = selectLatestCompletion([
      {
        id: 1,
        name: 'test',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-09-07T10:00:00Z',
        completed_at: '2026-09-07T10:05:00Z',
      },
      {
        id: 2,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-09-07T16:00:00Z',
        completed_at: '2026-09-07T16:15:00Z',
      },
    ]);
    expect(rerunGreen?.checkId).toBe('check_run:2');
    expect(rerunGreen?.conclusion).toBe('success');
    expect(rerunGreen?.allChecksGreen).toBe(true);

    // Same check name, newer attempt failed: the old success is stale.
    const rerunRed = selectLatestCompletion([
      {
        id: 1,
        name: 'test',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-09-07T10:00:00Z',
        completed_at: '2026-09-07T10:05:00Z',
      },
      {
        id: 2,
        name: 'test',
        status: 'completed',
        conclusion: 'failure',
        started_at: '2026-09-07T16:00:00Z',
        completed_at: '2026-09-07T16:15:00Z',
      },
    ]);
    expect(rerunRed?.checkId).toBe('check_run:2');
    expect(rerunRed?.conclusion).toBe('failure');
    expect(rerunRed?.allChecksGreen).toBe(false);
  });

  test('skips runs with no usable completion timestamp', () => {
    expect(
      selectLatestCompletion([
        { id: 1, name: 'test', status: 'completed', conclusion: 'success', completed_at: 'nope' },
      ])
    ).toBeNull();
  });

  test('named blocking check green ignores an optional lint failure', () => {
    expect(blockingCheckNamesFromVerdict(STALE_VERDICT.summary)).toEqual(['test (windows-latest)']);
    expect(
      blockingCheckNamesFromVerdict(
        '[major] checks/test (windows-latest): required check failed at this head'
      )
    ).toEqual(['test (windows-latest)']);
    const latest = selectLatestCompletion(
      [
        {
          id: 1,
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-09-07T10:00:00Z',
        },
        {
          id: 2,
          name: 'test (windows-latest)',
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-09-07T16:15:00Z',
        },
      ],
      ['test (windows-latest)']
    );
    expect(latest?.checkName).toBe('test (windows-latest)');
    expect(latest?.allChecksGreen).toBe(true);
  });

  test('named blocking check still in progress is not green', () => {
    const latest = selectLatestCompletion(
      [
        {
          id: 1,
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-09-07T10:00:00Z',
        },
        {
          id: 2,
          name: 'test (windows-latest)',
          status: 'in_progress',
          conclusion: null,
          completed_at: null,
        },
      ],
      ['test (windows-latest)']
    );
    expect(latest?.checkName).toBe('lint');
    expect(latest?.allChecksGreen).toBe(false);
  });

  test('empty blocking names keep every-latest-attempt behaviour', () => {
    expect(blockingCheckNamesFromVerdict('the required check did not pass')).toEqual([]);
    const latest = selectLatestCompletion(
      [
        {
          id: 1,
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-09-07T10:00:00Z',
        },
        {
          id: 2,
          name: 'test (windows-latest)',
          status: 'completed',
          conclusion: 'success',
          completed_at: '2026-09-07T16:15:00Z',
        },
      ],
      []
    );
    expect(latest?.conclusion).toBe('success');
    expect(latest?.allChecksGreen).toBe(false);
  });

  test('named check latest attempt ignores an older failed try', () => {
    const latest = selectLatestCompletion(
      [
        {
          id: 1,
          name: 'test (windows-latest)',
          status: 'completed',
          conclusion: 'failure',
          started_at: '2026-09-07T10:00:00Z',
          completed_at: '2026-09-07T10:05:00Z',
        },
        {
          id: 2,
          name: 'test (windows-latest)',
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-09-07T16:00:00Z',
          completed_at: '2026-09-07T16:15:00Z',
        },
        {
          id: 3,
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          completed_at: '2026-09-07T16:20:00Z',
        },
      ],
      ['test (windows-latest)']
    );
    expect(latest?.checkId).toBe('check_run:3');
    expect(latest?.conclusion).toBe('failure');
    expect(latest?.allChecksGreen).toBe(true);
  });
});

describe('paginated check runs in the stale-verdict sweep', () => {
  test('the sweep does not enqueue when a failing check run is beyond the first 100', async () => {
    const allRuns = Array.from({ length: 150 }, (_, index) => ({
      id: index + 1,
      name: `check-${index + 1}`,
      status: 'completed',
      conclusion: index === 119 ? 'failure' : 'success',
      completed_at: new Date(Date.UTC(2026, 8, 7, 16, index)).toISOString(),
    }));
    const pages: number[] = [];
    const octokit = {
      checks: {
        listForRef: mock(async (input: Record<string, unknown>) => {
          const page = Number(input.page);
          const perPage = Number(input.per_page);
          pages.push(page);
          return {
            data: { check_runs: allRuns.slice((page - 1) * perPage, page * perPage) },
          };
        }),
      },
    };

    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: (input, names) => readLatestCheckCompletion(octokit, input, names),
    });
    const result = await runStaleVerdictSweep(deps, 1);

    expect(pages).toEqual([1, 2]);
    expect(result.skippedNotGreen).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(recorded.enqueued).toHaveLength(0);
  });

  test('an incomplete paginated read fails closed and the sweep does not enqueue', async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      name: `check-${index + 1}`,
      status: 'completed',
      conclusion: 'success',
      completed_at: new Date(Date.UTC(2026, 8, 7, 16, index)).toISOString(),
    }));
    const pages: number[] = [];
    const octokit = {
      checks: {
        listForRef: mock(async (input: Record<string, unknown>) => {
          const page = Number(input.page);
          pages.push(page);
          if (page === 1) return { data: { check_runs: firstPage } };
          throw new Error('secondary page unavailable');
        }),
      },
    };
    const recorded: Recorded = { enqueued: [], githubReads: 0 };
    const deps = makeDeps([candidate()], recorded, {
      readLatestCheckCompletion: (input, names) => readLatestCheckCompletion(octokit, input, names),
    });

    const completion = await deps.readLatestCheckCompletion(candidate());
    expect(completion?.allChecksGreen).toBe(false);
    const result = await runStaleVerdictSweep(deps, 1);

    expect(pages).toEqual([1, 2, 1, 2]);
    expect(result.skippedNotGreen).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(recorded.enqueued).toHaveLength(0);
  });
});
