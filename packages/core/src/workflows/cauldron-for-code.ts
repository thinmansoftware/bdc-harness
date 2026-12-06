/**
 * cauldron-for-code.ts -- the Cauldron-for-code switch (bdc-xo#7161), pure part.
 *
 * John, 2026-12-06 02:24 ET: "Then don't use cauldron for the code". While this
 * switch is off, every CODE work order is refused before any lane fires.
 *
 * The switch is the environment variable CAULDRON_FOR_CODE. It is ON only when
 * its value is exactly `on` (lower case, no spaces). Unset, empty, or any other
 * value (`ON`, ` on `, `true`, `1`) means OFF, and OFF refuses: the default
 * fails closed.
 *
 * Classification uses only data the harness already has: the spec's
 * `WO Class:` lines, the issue's `class:*` labels, and a caller's class.
 * A WO is NON-CODE only when the spec itself declares a class, every source
 * names the SAME class, and that class is a non-code class. Anything else (no
 * spec, an unreadable spec, an unknown, malformed or mixed class, sources that
 * disagree) is CODE: fail closed.
 *
 * This file lives in core so the dispatch point (orchestrator and executor)
 * can classify the exact frozen spec bytes a run is pinned to.
 * smart-cauldron re-exports it and adds the spec read for its early doors.
 */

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
  const classes = new Set<string>();
  let specDeclared = false;
  const add = (source: string, value: string): void => {
    const normalized = normalizeClass(value);
    if (!normalized) return;
    sources.push(`${source}:${normalized}`);
    classes.add(normalized);
  };
  if (typeof input.woClass === 'string') add('caller', input.woClass);
  for (const label of input.labels ?? []) {
    if (typeof label === 'string' && label.toLowerCase().startsWith('class:')) {
      add('label', label.slice('class:'.length));
    }
  }
  if (typeof input.specText === 'string') {
    for (const specClass of parseSpecWoClasses(input.specText)) {
      specDeclared = true;
      add('spec', specClass);
    }
  }
  const [only] = [...classes];
  const nonCode =
    specDeclared && classes.size === 1 && only !== undefined && NON_CODE_WO_CLASSES.has(only);
  return { kind: nonCode ? 'non-code' : 'code', sources };
}

/** Thrown at dispatch when the switch is off and the frozen spec is code. */
export class CauldronForCodeOffError extends Error {
  constructor(
    readonly woId: string,
    readonly classSources: readonly string[]
  ) {
    super(
      `cauldron_for_code_off: ${woId} is a code work order and ${CAULDRON_FOR_CODE_ENV} is not on` +
        ` (classes: ${classSources.length > 0 ? classSources.join(', ') : 'none'})`
    );
    this.name = 'CauldronForCodeOffError';
  }
}

/**
 * The dispatch-point check: classify the exact frozen spec bytes the run is
 * pinned to. Switch on: no-op. Switch off: throws CauldronForCodeOffError
 * unless those bytes declare one non-code class.
 */
export function assertFrozenSpecAllowedForCode(
  frozen: { readonly woId: string; readonly specBytes: Uint8Array },
  env: Record<string, string | undefined> = process.env
): void {
  if (isCauldronForCodeOn(env)) return;
  const classification = classifyWoForCauldron({
    specText: Buffer.from(frozen.specBytes).toString('utf8'),
  });
  if (classification.kind === 'code') {
    throw new CauldronForCodeOffError(frozen.woId, classification.sources);
  }
}
