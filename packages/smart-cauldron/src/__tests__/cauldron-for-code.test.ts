/**
 * cauldron-for-code.test.ts -- bdc-xo#7161.
 *
 * The Cauldron-for-code switch: off (the default) makes runCascade -- the one
 * door every caller goes through -- refuse a code WO before the lock, the
 * admission guard, preflight or any fire. On changes nothing.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCascade } from '../cascade.js';
import type { CascadeDeps } from '../cascade.js';
import type { SeatUsageSnapshot } from '../headroom.js';
import type { CascadeRunRecord } from '../types.js';
import {
  CAULDRON_FOR_CODE_ENV,
  classifyWoForCauldron,
  isCauldronForCodeOn,
  parseSpecWoClass,
} from '../cauldron-for-code.js';

describe('isCauldronForCodeOn', () => {
  test('only an explicit on turns it on', () => {
    expect(isCauldronForCodeOn({ CAULDRON_FOR_CODE: 'on' })).toBe(true);
    expect(isCauldronForCodeOn({ CAULDRON_FOR_CODE: ' ON ' })).toBe(true);
  });

  test('unset, empty and every other value fail closed', () => {
    for (const value of [undefined, '', 'off', '1', 'true', 'yes', 'enabled', 'onn']) {
      expect(isCauldronForCodeOn({ CAULDRON_FOR_CODE: value })).toBe(false);
    }
    expect(isCauldronForCodeOn({})).toBe(false);
  });
});

describe('parseSpecWoClass', () => {
  test('reads the plain, bold and annotated forms on main', () => {
    expect(parseSpecWoClass('# WO\n\nWO Class: CODE\n')).toBe('code');
    expect(parseSpecWoClass('**WO Class:** INFRA\n')).toBe('infra');
    expect(parseSpecWoClass('**WO class:** code\n')).toBe('code');
    expect(
      parseSpecWoClass('WO Class: DOCUMENTATION-ONLY (read-only audit; deliverable = one doc)\n')
    ).toBe('documentation-only');
    expect(parseSpecWoClass('WO Class: OPERATOR-EXECUTION (git surgery)\n')).toBe(
      'operator-execution'
    );
    expect(parseSpecWoClass('WO Class: CODE + DOCTRINE\n')).toBe('code');
  });

  test('no class line is null', () => {
    expect(parseSpecWoClass('# WO\n\nNo class here.\n')).toBeNull();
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
    expect(classifyWoForCauldron({ labels: ['class:documentation-only'] }).kind).toBe('non-code');
    expect(classifyWoForCauldron({ woClass: 'operator_execution' }).kind).toBe('non-code');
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
