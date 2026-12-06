/**
 * cauldron-for-code.ts -- the Cauldron-for-code switch (bdc-xo#7161).
 *
 * John, 2026-12-06 02:24 ET: "Then don't use cauldron for the code". While this
 * switch is off, smart-cauldron refuses every CODE work order before any lane
 * fires, whoever the caller is (Taskmaster pending-fire custody, the cauldron-fire
 * consumer, overseer recovery, the API run routes, the CLI): runCascade is the one
 * shared door every caller passes through, so the check lives there.
 *
 * The switch is the environment variable CAULDRON_FOR_CODE. It is ON only when
 * its value is exactly `on` (lower case, no spaces). Unset, empty, or any other
 * value (`ON`, ` on `, `true`, `1`) means OFF, and OFF refuses: the default
 * fails closed.
 *
 * Classification uses only data the harness already has:
 * - the spec's `WO Class:` line (docs/work-orders/<WO-ID>.md on bdc-xo main),
 * - the issue's `class:*` labels, when a caller passes labels,
 * - the caller's woClass, when a caller passes one.
 * A WO is NON-CODE only when at least one source names a class and every named
 * class is a non-code class. Anything else (no source, an unreadable spec, an
 * unknown or mixed class, sources that disagree) is CODE: fail closed.
 */

import { fetchWoSpecText } from './wo-signals.js';

export const CAULDRON_FOR_CODE_ENV = 'CAULDRON_FOR_CODE';
export const CAULDRON_FOR_CODE_OFF_REASON = 'cauldron-for-code-off' as const;

/**
 * Class values (normalized: lower case, spaces and underscores as hyphens) that
 * change no code. Every other value -- CODE, INFRA, MIXED, or anything unknown --
 * counts as code.
 */
export const NON_CODE_WO_CLASSES: ReadonlySet<string> = new Set([
  'documentation-only',
  'operator-execution',
  'audit',
  'doctrine',
]);

/** True only when the switch is exactly `on`. */
export function isCauldronForCodeOn(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env[CAULDRON_FOR_CODE_ENV] === 'on';
}

function normalizeClass(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/** Class recorded for a `WO Class:` line whose value is not one plain class. */
export const MALFORMED_WO_CLASS = 'malformed';

const DECLARATION_RE = /^[ \t>*_`-]*WO Class[*_`]*[ \t]*:[ \t]*(.*)$/i;
const CLASS_VALUE_RE = /^([A-Za-z][A-Za-z_ -]*[A-Za-z])(?:[ \t]*\([^()]*\))?$/;

/**
 * Every `WO Class:` declaration in the spec, one entry per line, in order.
 * Each line is read on its own (a declaration never spans lines). Plain and
 * bold forms are accepted (`WO Class: CODE`, `**WO Class:** CODE`), and one
 * trailing parenthetical note is allowed (`DOCUMENTATION-ONLY (read-only
 * audit)`). Any other value -- two classes (`DOCUMENTATION-ONLY / CODE`), an
 * empty value, trailing words -- is recorded as `malformed`, which counts as
 * code.
 */
export function parseSpecWoClasses(specText: string): string[] {
  const classes: string[] = [];
  for (const line of specText.split(/\r?\n/)) {
    const declaration = DECLARATION_RE.exec(line);
    if (!declaration) continue;
    const value = (declaration[1] ?? '').replace(/^[*_`\s]+|[*_`\s]+$/g, '');
    const plain = CLASS_VALUE_RE.exec(value);
    classes.push(plain?.[1] ? normalizeClass(plain[1]) : MALFORMED_WO_CLASS);
  }
  return classes;
}

export interface WoCodeClassification {
  readonly kind: 'code' | 'non-code';
  /** Each source that named a class, as `<source>:<class>`. Empty = unknown. */
  readonly sources: readonly string[];
}

export function classifyWoForCauldron(input: {
  readonly woClass?: string | null;
  readonly labels?: readonly string[];
  readonly specText?: string | null;
}): WoCodeClassification {
  const sources: string[] = [];
  const classes: string[] = [];
  const add = (source: string, value: string): void => {
    const normalized = normalizeClass(value);
    if (!normalized) return;
    sources.push(`${source}:${normalized}`);
    classes.push(normalized);
  };
  if (typeof input.woClass === 'string') add('caller', input.woClass);
  for (const label of input.labels ?? []) {
    if (typeof label === 'string' && label.toLowerCase().startsWith('class:')) {
      add('label', label.slice('class:'.length));
    }
  }
  if (typeof input.specText === 'string') {
    for (const specClass of parseSpecWoClasses(input.specText)) add('spec', specClass);
  }
  const nonCode = classes.length > 0 && classes.every(value => NON_CODE_WO_CLASSES.has(value));
  return { kind: nonCode ? 'non-code' : 'code', sources };
}

export interface CauldronForCodeCheckInput {
  readonly woId: string;
  readonly woClass?: string | null;
  readonly labels?: readonly string[];
  /** Spec reader; defaults to the bdc-xo main spec read. */
  readonly readSpec?: (woId: string) => Promise<string | null>;
  readonly env?: Record<string, string | undefined>;
}

export type CauldronForCodeDecision =
  | { readonly refused: false }
  | { readonly refused: true; readonly classSources: readonly string[] };

/**
 * The one decision every Cauldron entry point asks: may this WO fire now?
 * Switch on: always yes, without reading anything. Switch off: read the spec
 * (an unreadable spec counts as no class) and refuse unless the WO is
 * provably non-code. Never throws.
 */
export async function checkCauldronForCode(
  input: CauldronForCodeCheckInput
): Promise<CauldronForCodeDecision> {
  if (isCauldronForCodeOn(input.env ?? process.env)) return { refused: false };
  let specText: string | null = null;
  try {
    specText = await (input.readSpec ?? fetchWoSpecText)(input.woId);
  } catch {
    specText = null;
  }
  const classification = classifyWoForCauldron({
    woClass: input.woClass,
    labels: input.labels,
    specText,
  });
  return classification.kind === 'code'
    ? { refused: true, classSources: [...classification.sources] }
    : { refused: false };
}
