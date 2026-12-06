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
 * its value is exactly `on` (case and surrounding spaces ignored). Unset, empty,
 * or any other value means OFF, and OFF refuses: the default fails closed.
 *
 * Classification uses only data the harness already has:
 * - the spec's `WO Class:` line (docs/work-orders/<WO-ID>.md on bdc-xo main),
 * - the issue's `class:*` labels, when a caller passes labels,
 * - the caller's woClass, when a caller passes one.
 * A WO is NON-CODE only when at least one source names a class and every named
 * class is a non-code class. Anything else (no source, an unreadable spec, an
 * unknown or mixed class, sources that disagree) is CODE: fail closed.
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

/** True only when the switch is explicitly `on`. */
export function isCauldronForCodeOn(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (env[CAULDRON_FOR_CODE_ENV] ?? '').trim().toLowerCase() === 'on';
}

function normalizeClass(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/**
 * The class named on the spec's first `WO Class:` line, or null. Accepts the
 * plain and bold forms seen on main (`WO Class: CODE`, `**WO Class:** CODE`) and
 * stops at the first character that is not a letter, hyphen, underscore or
 * space, so `DOCUMENTATION-ONLY (read-only audit)` reads as DOCUMENTATION-ONLY.
 */
export function parseSpecWoClass(specText: string): string | null {
  const match = /^[ \t>*_`-]*WO Class[*_`]*\s*:\s*[*_`]*\s*([A-Za-z][A-Za-z_ -]*[A-Za-z])/im.exec(
    specText
  );
  return match?.[1] ? normalizeClass(match[1]) : null;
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
    const specClass = parseSpecWoClass(input.specText);
    if (specClass) add('spec', specClass);
  }
  const nonCode = classes.length > 0 && classes.every(value => NON_CODE_WO_CLASSES.has(value));
  return { kind: nonCode ? 'non-code' : 'code', sources };
}
