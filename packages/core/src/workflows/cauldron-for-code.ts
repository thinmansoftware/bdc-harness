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

import { createHash } from 'node:crypto';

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

// Spec text is uncontrolled input, so the declaration and the class value are
// read with linear scans, never a backtracking regular expression
// (CodeQL js/polynomial-redos). Accepted and rejected forms are exactly those
// of the patterns these scans replaced:
//   declaration: /^[ \t>*_`-]*WO Class[*_`]*[ \t]*:[ \t]*(.*)$/i
//   value trim:  /^[*_`\s]+|[*_`\s]+$/g
//   class value: /^([A-Za-z][A-Za-z_ -]*[A-Za-z])(?:[ \t]*\([^()]*\))?$/
const DECLARATION_PREFIX_CHARS = ' \t>*_`-';
const DECLARATION_TOKEN = 'wo class';
const TOKEN_SUFFIX_CHARS = '*_`';
const SINGLE_WHITESPACE_RE = /^\s$/;

function isBlank(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

function asciiLower(value: string): string {
  let out = '';
  for (const ch of value) out += ch >= 'A' && ch <= 'Z' ? ch.toLowerCase() : ch;
  return out;
}

/** The text after `WO Class:` on a declaration line, or null if not one. */
function readDeclarationValue(line: string): string | null {
  let i = 0;
  while (i < line.length && DECLARATION_PREFIX_CHARS.includes(line.charAt(i))) i += 1;
  if (asciiLower(line.slice(i, i + DECLARATION_TOKEN.length)) !== DECLARATION_TOKEN) return null;
  i += DECLARATION_TOKEN.length;
  while (i < line.length && TOKEN_SUFFIX_CHARS.includes(line.charAt(i))) i += 1;
  while (i < line.length && isBlank(line.charAt(i))) i += 1;
  if (line.charAt(i) !== ':') return null;
  i += 1;
  while (i < line.length && isBlank(line.charAt(i))) i += 1;
  const value = line.slice(i);
  // `.` in the replaced pattern never matched a line terminator.
  for (const ch of value) {
    if (ch === '\r' || ch === '\u2028' || ch === '\u2029') return null;
  }
  return value;
}

function isTrimChar(ch: string): boolean {
  return TOKEN_SUFFIX_CHARS.includes(ch) || SINGLE_WHITESPACE_RE.test(ch);
}

/** Strip leading and trailing `*`, `_`, backtick and whitespace. */
function trimDecoration(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isTrimChar(value.charAt(start))) start += 1;
  while (end > start && isTrimChar(value.charAt(end - 1))) end -= 1;
  return value.slice(start, end);
}

/** One plain class name: a letter, then letters, `_`, space or `-`, ending in a letter. */
function isPlainClassName(name: string): boolean {
  if (name.length < 2) return false;
  if (!isAsciiLetter(name.charAt(0)) || !isAsciiLetter(name.charAt(name.length - 1))) return false;
  for (const ch of name) {
    if (!(isAsciiLetter(ch) || ch === '_' || ch === ' ' || ch === '-')) return false;
  }
  return true;
}

/** The class name in a trimmed value (one optional trailing `(note)`), or null. */
function readPlainClass(value: string): string | null {
  const open = value.indexOf('(');
  if (open === -1) return isPlainClassName(value) ? value : null;
  // The note is `(` then no parenthesis then `)` at the very end.
  if (!value.endsWith(')') || value.length - 1 === open) return null;
  for (let k = open + 1; k < value.length - 1; k += 1) {
    const ch = value.charAt(k);
    if (ch === '(' || ch === ')') return null;
  }
  let end = open;
  while (end > 0 && isBlank(value.charAt(end - 1))) end -= 1;
  const name = value.slice(0, end);
  return isPlainClassName(name) ? name : null;
}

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
    const declaration = readDeclarationValue(line);
    if (declaration === null) continue;
    const plain = readPlainClass(trimDecoration(declaration));
    classes.push(plain ? normalizeClass(plain) : MALFORMED_WO_CLASS);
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

/**
 * The resume check: a resumed run keeps its stored authority and does not
 * freeze again, so classify the frozen spec bytes it is pinned to. Switch on:
 * no-op. Switch off: throws unless the bytes are present, hash to the stored
 * specHash, and declare one non-code class.
 */
export function assertPinnedSpecAllowedForCode(
  pinned: {
    readonly woId: string;
    readonly specHash: string;
    readonly specBytes: Uint8Array | null;
  },
  env: Record<string, string | undefined> = process.env
): void {
  if (isCauldronForCodeOn(env)) return;
  if (
    !pinned.specBytes ||
    `sha256:${createHash('sha256').update(pinned.specBytes).digest('hex')}` !== pinned.specHash
  ) {
    throw new CauldronForCodeOffError(pinned.woId, ['spec:pinned-revision-unverified']);
  }
  assertFrozenSpecAllowedForCode({ woId: pinned.woId, specBytes: pinned.specBytes }, env);
}
