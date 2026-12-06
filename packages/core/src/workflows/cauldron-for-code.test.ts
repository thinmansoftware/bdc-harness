/**
 * cauldron-for-code.test.ts (core) -- bdc-xo#7161 sol-loop round 2.
 *
 * The dispatch point classifies the exact frozen spec bytes a run is pinned to.
 * The executor's own freeze (createWorkflowDeps) gets the same check, so an
 * issue-only run or a WO id the early doors could not read is still refused.
 * The core test preload sets CAULDRON_FOR_CODE=on; each case here sets or
 * clears it itself.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  CauldronForCodeOffError,
  MALFORMED_WO_CLASS,
  assertFrozenSpecAllowedForCode,
  parseSpecWoClasses,
} from './cauldron-for-code';
import { createWorkflowDeps } from './store-adapter';

const frozen = (specText: string): { woId: string; specBytes: Buffer } => ({
  woId: 'WO-ABC-X',
  specBytes: Buffer.from(specText, 'utf8'),
});

// Linear parsing (CodeQL js/polynomial-redos): spec text is uncontrolled, so
// the declaration and the class value are read by index scans. These are the
// accepted and rejected forms of the replaced patterns, checked line by line.
describe('parseSpecWoClasses forms (linear scan, same forms as before)', () => {
  const M = MALFORMED_WO_CLASS;
  const cases: [string, string[]][] = [
    ['WO Class: CODE', ['code']],
    ['**WO Class:** DOCUMENTATION-ONLY', ['documentation-only']],
    ['- WO Class: audit', ['audit']],
    ['> **WO Class**: OPERATOR_EXECUTION', ['operator-execution']],
    ['\t* `WO Class`: `DOCTRINE`', ['doctrine']],
    ['wo class: Code', ['code']],
    ['WO CLASS:\tINFRA', ['infra']],
    ['WO Class: DOCUMENTATION-ONLY (read-only audit)', ['documentation-only']],
    ['WO Class: DOCUMENTATION-ONLY\t(note)', ['documentation-only']],
    ['WO Class: Documentation only', ['documentation-only']],
    ['WO Class: DOCUMENTATION-ONLY / CODE', [M]],
    ['WO Class:', [M]],
    ['WO Class: C', [M]],
    ['WO Class: CODE (a) (b)', [M]],
    ['WO Class: CODE (a', [M]],
    ['WO Class: CODE_ (note)', [M]],
    ['WO Class: CODE extra!', [M]],
    ['WO Class: 1CODE', [M]],
    ['WO Class: CODE\rX', []],
    ['WO Class* *: CODE', []],
    ['WO  Class: CODE', []],
    ['WOClass: CODE', []],
    ['x WO Class: CODE', []],
    ['WO Class CODE', []],
    ['WO Class:\u00a0CODE\u00a0', ['code']],
  ];
  for (const [line, expected] of cases) {
    test(`${JSON.stringify(line)} -> ${JSON.stringify(expected)}`, () => {
      expect(parseSpecWoClasses(line)).toEqual(expected);
    });
  }
});

describe('parseSpecWoClasses on long runs of tabs and underscores', () => {
  const RUN = 50_000;
  const tabs = '\t'.repeat(RUN);
  const mixed = '\t_'.repeat(RUN / 2);
  test('every long-run line classifies correctly and the whole spec parses fast', () => {
    const spec = [
      `${mixed}WO Class: AUDIT`, // long declaration prefix
      `wo class:${tabs}`, // the CodeQL witness: no value after many tabs
      `WO Class:${tabs}${'_'.repeat(RUN)} CODE${'_'.repeat(RUN)}`, // long decoration around a value
      `WO Class${tabs}x`, // a long run that is not a declaration
      `WO Class: DOCTRINE (${mixed})`, // a long note
    ].join('\n');
    const started = performance.now();
    const classes = parseSpecWoClasses(spec);
    // Many tabs then a lone CR (not a CRLF line end) is not a declaration. The
    // replaced pattern took about 2.6 s on this line; the scan takes about 1 ms.
    const crClasses = parseSpecWoClasses(`wo class:${tabs}\r`);
    const elapsed = performance.now() - started; // both parses
    expect(classes).toEqual(['audit', MALFORMED_WO_CLASS, 'code', 'doctrine']);
    expect(crClasses).toEqual([]);
    expect(elapsed).toBeLessThan(1000);
  });
});

describe('assertFrozenSpecAllowedForCode', () => {
  test('switch off: frozen CODE bytes are refused with the class named', () => {
    let caught: unknown;
    try {
      assertFrozenSpecAllowedForCode(frozen('# WO-ABC-X\n\nWO Class: CODE\n'), {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CauldronForCodeOffError);
    expect((caught as CauldronForCodeOffError).classSources).toEqual(['spec:code']);
    expect((caught as Error).message).toStartWith('cauldron_for_code_off: WO-ABC-X');
  });

  test('switch off: frozen bytes with no class line are refused (class cannot be established)', () => {
    expect(() => assertFrozenSpecAllowedForCode(frozen('issue body, no class\n'), {})).toThrow(
      CauldronForCodeOffError
    );
  });

  test('switch off: frozen non-code bytes pass', () => {
    expect(() =>
      assertFrozenSpecAllowedForCode(frozen('WO Class: DOCUMENTATION-ONLY\n'), {})
    ).not.toThrow();
  });

  test('switch on: frozen CODE bytes pass unchanged', () => {
    expect(() =>
      assertFrozenSpecAllowedForCode(frozen('WO Class: CODE\n'), { CAULDRON_FOR_CODE: 'on' })
    ).not.toThrow();
  });
});

describe('createWorkflowDeps freezeWorkOrderSource (the executor self-freeze path)', () => {
  const saved = { sw: process.env.CAULDRON_FOR_CODE, token: process.env.GITHUB_TOKEN };
  let issueBody = '';
  beforeEach(() => {
    process.env.GITHUB_TOKEN = 'test-token-not-real';
    spyOn(globalThis, 'fetch').mockImplementation(
      (async () =>
        new Response(
          JSON.stringify({
            title: 'WO-ABC-X issue-only work order',
            body: issueBody,
            updated_at: '2026-12-06T00:00:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch
    );
  });
  afterEach(() => {
    (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
    if (saved.sw === undefined) delete process.env.CAULDRON_FOR_CODE;
    else process.env.CAULDRON_FOR_CODE = saved.sw;
    if (saved.token === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved.token;
  });
  const policy = {
    required: true,
    spec_repository: 'thinmansoftware/bdc-xo',
    spec_revision: 'main',
    spec_paths: ['docs/work-orders/{WO_ID}.md'],
    allow_issue_fallback: true,
  };

  test('switch off: an issue-only CODE run is refused at the freeze', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    issueBody = 'Do the thing.\n\nWO Class: CODE\n';
    const freeze = createWorkflowDeps().freezeWorkOrderSource!;
    await expect(freeze(policy as never, 'issue=4242')).rejects.toBeInstanceOf(
      CauldronForCodeOffError
    );
  });

  test('switch off: an issue-only run with no class is refused at the freeze', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    issueBody = 'Do the thing.\n';
    const freeze = createWorkflowDeps().freezeWorkOrderSource!;
    await expect(freeze(policy as never, 'issue=4242')).rejects.toBeInstanceOf(
      CauldronForCodeOffError
    );
  });

  test('switch off: an issue-only non-code run freezes normally', async () => {
    delete process.env.CAULDRON_FOR_CODE;
    issueBody = 'Write the runbook.\n\nWO Class: DOCUMENTATION-ONLY\n';
    const freeze = createWorkflowDeps().freezeWorkOrderSource!;
    const result = await freeze(policy as never, 'issue=4242');
    expect(result.woId).toBe('WO-ABC-X');
    expect(result.specSource).toBe('github:thinmansoftware/bdc-xo:issues/4242');
  });

  test('switch on: an issue-only CODE run freezes normally', async () => {
    process.env.CAULDRON_FOR_CODE = 'on';
    issueBody = 'Do the thing.\n\nWO Class: CODE\n';
    const freeze = createWorkflowDeps().freezeWorkOrderSource!;
    expect((await freeze(policy as never, 'issue=4242')).woId).toBe('WO-ABC-X');
  });
});
