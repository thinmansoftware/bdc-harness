/**
 * cauldron-for-code.test.ts -- bdc-xo#7161.
 *
 * The Cauldron-for-code switch: off (the default) makes runCascade -- the one
 * door every caller goes through -- refuse a code WO before the lock, the
 * admission guard, preflight or any fire. On changes nothing.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCascade } from '../cascade.js';
import type { CascadeDeps } from '../cascade.js';
import type { SeatUsageSnapshot } from '../headroom.js';
import type { CascadeRunRecord } from '../types.js';
import {
  CAULDRON_FOR_CODE_ENV,
  checkCauldronForCode,
  classifyWoForCauldron,
  isCauldronForCodeOn,
  parseSpecWoClasses,
} from '../cauldron-for-code.js';

describe('isCauldronForCodeOn', () => {
  test('only the exact value on turns it on', () => {
    expect(isCauldronForCodeOn({ CAULDRON_FOR_CODE: 'on' })).toBe(true);
  });

  test('unset, empty, other casing, padding and every other value fail closed', () => {
    for (const value of [
      undefined,
      '',
      'off',
      'ON',
      'On',
      ' on',
      'on ',
      ' ON ',
      '1',
      'true',
      'yes',
      'enabled',
      'onn',
    ]) {
      expect(isCauldronForCodeOn({ CAULDRON_FOR_CODE: value })).toBe(false);
    }
    expect(isCauldronForCodeOn({})).toBe(false);
  });
});

describe('parseSpecWoClasses', () => {
  test('reads the plain, bold and annotated forms on main', () => {
    expect(parseSpecWoClasses('# WO\n\nWO Class: CODE\n')).toEqual(['code']);
    expect(parseSpecWoClasses('**WO Class:** INFRA\n')).toEqual(['infra']);
    expect(parseSpecWoClasses('**WO class:** code\r\n')).toEqual(['code']);
    expect(
      parseSpecWoClasses('WO Class: DOCUMENTATION-ONLY (read-only audit; deliverable = one doc)\n')
    ).toEqual(['documentation-only']);
    expect(parseSpecWoClasses('WO Class: OPERATOR-EXECUTION (git surgery)\n')).toEqual([
      'operator-execution',
    ]);
  });

  test('a value that is not one plain class is malformed', () => {
    expect(parseSpecWoClasses('WO Class: DOCUMENTATION-ONLY / CODE\n')).toEqual(['malformed']);
    expect(parseSpecWoClasses('WO Class: CODE + DOCTRINE\n')).toEqual(['malformed']);
    expect(parseSpecWoClasses('WO Class: AUDIT (x) (y)\n')).toEqual(['malformed']);
  });

  test('a declaration never reads its value from the next line', () => {
    expect(parseSpecWoClasses('WO Class:\nDOCUMENTATION-ONLY\n')).toEqual(['malformed']);
  });

  test('every declaration is returned, in order', () => {
    expect(
      parseSpecWoClasses('WO Class: DOCUMENTATION-ONLY\n\nbody\n\n**WO Class:** CODE\n')
    ).toEqual(['documentation-only', 'code']);
  });

  test('no class line is an empty list', () => {
    expect(parseSpecWoClasses('# WO\n\nNo class here.\n')).toEqual([]);
  });
});

describe('classifyWoForCauldron', () => {
  test('code, infra, mixed and unknown classes are code', () => {
    for (const cls of ['CODE', 'INFRA', 'MIXED', 'SOMETHING-NEW']) {
      expect(classifyWoForCauldron({ specText: `WO Class: ${cls}\n` }).kind).toBe('code');
    }
  });

  test('no class from any source is code (fail closed)', () => {
    expect(classifyWoForCauldron({}).kind).toBe('code');
    expect(classifyWoForCauldron({ specText: null, labels: ['wo', 'prio:P1'] })).toEqual({
      kind: 'code',
      sources: [],
    });
  });

  test('documentation, operator, audit and doctrine classes are non-code', () => {
    for (const cls of ['DOCUMENTATION-ONLY', 'OPERATOR-EXECUTION', 'AUDIT', 'DOCTRINE']) {
      expect(classifyWoForCauldron({ specText: `WO Class: ${cls}\n` }).kind).toBe('non-code');
    }
    expect(
      classifyWoForCauldron({
        woClass: 'operator_execution',
        labels: ['class:operator-execution'],
        specText: 'WO Class: OPERATOR-EXECUTION\n',
      }).kind
    ).toBe('non-code');
  });

  test('a non-code label or caller class without a spec declaration is code (bdc-xo#7161 F4)', () => {
    expect(classifyWoForCauldron({ labels: ['class:documentation-only'] }).kind).toBe('code');
    expect(classifyWoForCauldron({ woClass: 'operator_execution' }).kind).toBe('code');
    expect(
      classifyWoForCauldron({ labels: ['class:audit'], specText: '# no class line\n' }).kind
    ).toBe('code');
  });

  test('a malformed or conflicting spec declaration is code', () => {
    expect(classifyWoForCauldron({ specText: 'WO Class: DOCUMENTATION-ONLY / CODE\n' })).toEqual({
      kind: 'code',
      sources: ['spec:malformed'],
    });
    expect(
      classifyWoForCauldron({ specText: 'WO Class: DOCUMENTATION-ONLY\nWO Class: CODE\n' })
    ).toEqual({ kind: 'code', sources: ['spec:documentation-only', 'spec:code'] });
    expect(
      classifyWoForCauldron({
        specText: 'WO Class: DOCUMENTATION-ONLY\nWO Class: DOCUMENTATION-ONLY\n',
      }).kind
    ).toBe('non-code');
  });

  test('two different non-code classes disagree and are code (bdc-xo#7161 F3)', () => {
    expect(classifyWoForCauldron({ specText: 'WO Class: AUDIT\nWO Class: DOCTRINE\n' })).toEqual({
      kind: 'code',
      sources: ['spec:audit', 'spec:doctrine'],
    });
    expect(
      classifyWoForCauldron({ labels: ['class:audit'], specText: 'WO Class: DOCTRINE\n' }).kind
    ).toBe('code');
  });

  test('sources that disagree are code', () => {
    const result = classifyWoForCauldron({
      labels: ['class:code'],
      specText: 'WO Class: DOCUMENTATION-ONLY\n',
    });
    expect(result.kind).toBe('code');
    expect(result.sources).toEqual(['label:code', 'spec:documentation-only']);
  });
});

function lowSeatUsage(): SeatUsageSnapshot {
  const reading = { limit_source: 'measured' as const, windows: [{ name: '5h', used_percent: 5 }] };
  return { claude: reading, codex: reading, cursor: reading };
}

const REACHED_LOCK = 'test: reached the WO lock (gate passed)';

describe('runCascade honors the switch before any effect', () => {
  let saved: string | undefined;
  let outDir = '';
  let calls: string[] = [];
  let logLines: string[] = [];
  let logSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(async () => {
    saved = process.env[CAULDRON_FOR_CODE_ENV];
    outDir = await mkdtemp(join(tmpdir(), 'sc-cauldron-for-code-'));
    calls = [];
    logLines = [];
    logSpy = spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logLines.push(args.map(String).join(' '));
    });
  });

  afterEach(async () => {
    logSpy?.mockRestore();
    if (saved === undefined) delete process.env[CAULDRON_FOR_CODE_ENV];
    else process.env[CAULDRON_FOR_CODE_ENV] = saved;
    await rm(outDir, { recursive: true, force: true });
  });

  function deps(spec: string | null): CascadeDeps {
    const forbidden = (name: string) => async (): Promise<never> => {
      calls.push(name);
      throw new Error(`${name} must not be called`);
    };
    return {
      readWoSpec: async () => spec,
      seatUsage: async () => lowSeatUsage(),
      seatCutoff: async () => 80,
      findWoClaim: async () => null,
      acquireWoLock: async () => {
        calls.push('acquireWoLock');
        throw new Error(REACHED_LOCK);
      },
      preflight: forbidden('preflight'),
      fire: forbidden('fire'),
      createRecord: forbidden('createRecord'),
      writeRecord: forbidden('writeRecord'),
    };
  }

  async function run(spec: string | null, woClass?: string): Promise<CascadeRunRecord> {
    const admitted: CascadeRunRecord[] = [];
    const record = await runCascade({
      woId: 'WO-TEST-SWITCH-01',
      woClass,
      project: 'bdc-harness',
      dispatchId: 'switch-test-cascade',
      entryOverride: 'cursor',
      outDir,
      deps: deps(spec),
      onAdmission: r => admitted.push(r),
      beforeAdmission: async () => {
        calls.push('beforeAdmission');
        throw new Error('beforeAdmission must not be called');
      },
    });
    expect(admitted).toEqual([record]);
    return record;
  }

  test('switch unset: a code WO is refused with zero attempts and no effect at all', async () => {
    delete process.env[CAULDRON_FOR_CODE_ENV];
    const record = await run('WO Class: CODE\n');
    expect(record.status).toBe('refused');
    expect(record.attempts).toEqual([]);
    expect(record.cascadeId).toBe('switch-test-cascade');
    expect(record.refusalReason).toEqual({
      reason: 'cauldron-for-code-off',
      switchName: 'CAULDRON_FOR_CODE',
      classSources: ['spec:code'],
    });
    expect(calls).toEqual([]);
    expect(logLines.some(line => line.includes('[smart-cauldron] Firing'))).toBe(false);
    expect(await readdir(outDir)).toEqual([]);
  });

  test('switch set to a non-on value: an unreadable spec (unknown class) is refused', async () => {
    process.env[CAULDRON_FOR_CODE_ENV] = 'true';
    const record = await run(null);
    expect(record.status).toBe('refused');
    expect(record.refusalReason).toMatchObject({
      reason: 'cauldron-for-code-off',
      classSources: [],
    });
    expect(calls).toEqual([]);
  });

  test('switch off: a non-code WO passes the gate and reaches the lock', async () => {
    delete process.env[CAULDRON_FOR_CODE_ENV];
    await expect(run('WO Class: DOCUMENTATION-ONLY\n')).rejects.toThrow(REACHED_LOCK);
    expect(calls).toEqual(['acquireWoLock']);
  });

  test('switch on: a code WO passes the gate unchanged and reaches the lock', async () => {
    process.env[CAULDRON_FOR_CODE_ENV] = 'on';
    await expect(run('WO Class: CODE\n')).rejects.toThrow(REACHED_LOCK);
    expect(calls).toEqual(['acquireWoLock']);
  });
});

describe('checkCauldronForCode', () => {
  test('switch on: allowed without reading the spec', async () => {
    let reads = 0;
    const decision = await checkCauldronForCode({
      woId: 'WO-X-01',
      env: { CAULDRON_FOR_CODE: 'on' },
      readSpec: async () => {
        reads += 1;
        return 'WO Class: CODE\n';
      },
    });
    expect(decision).toEqual({ refused: false });
    expect(reads).toBe(0);
  });

  test('switch off: a reader that throws counts as no class and is refused', async () => {
    const decision = await checkCauldronForCode({
      woId: 'WO-X-01',
      env: {},
      readSpec: async () => {
        throw new Error('gh down');
      },
    });
    expect(decision).toEqual({ refused: true, classSources: [] });
  });

  test('switch off: labels are part of the decision', async () => {
    const decision = await checkCauldronForCode({
      woId: 'WO-X-01',
      env: {},
      labels: ['wo', 'class:code'],
      readSpec: async () => 'WO Class: DOCUMENTATION-ONLY\n',
    });
    expect(decision).toEqual({
      refused: true,
      classSources: ['label:code', 'spec:documentation-only'],
    });
  });

  const sha = (text: string): string =>
    `sha256:${createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')}`;

  test('switch off: a pinned spec whose read matches the pin is classified from that read', async () => {
    const spec = 'WO Class: DOCUMENTATION-ONLY\n';
    expect(
      await checkCauldronForCode({
        woId: 'WO-X-01',
        env: {},
        readSpec: async () => spec,
        expectedSpec: { specHash: sha(spec) },
      })
    ).toEqual({ refused: false });
  });

  test('switch off: a read that differs from the pinned spec is refused (bdc-xo#7161 F4)', async () => {
    const pinned = 'WO Class: CODE\n';
    expect(
      await checkCauldronForCode({
        woId: 'WO-X-01',
        env: {},
        readSpec: async () => 'WO Class: DOCUMENTATION-ONLY\n',
        expectedSpec: { specHash: sha(pinned) },
      })
    ).toEqual({ refused: true, classSources: ['spec:pinned-revision-unverified'] });
  });
});
