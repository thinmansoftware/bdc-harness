/**
 * cauldron-for-code.ts -- the Cauldron-for-code switch (bdc-xo#7161), early doors.
 *
 * The switch, the class parser and the classifier live in
 * @archon/core/workflows/cauldron-for-code (so the dispatch point can classify
 * the frozen spec bytes a run is pinned to). This file re-exports them and adds
 * checkCauldronForCode, the decision every smart-cauldron door asks before
 * any lock, claim, reservation or fire: runCascade, Taskmaster custody, the
 * workflow run route, overseer recovery and frontier approval resume.
 */

import { createHash } from 'node:crypto';
import {
  classifyWoForCauldron,
  isCauldronForCodeOn,
} from '@archon/core/workflows/cauldron-for-code';
import { fetchWoSpecText } from './wo-signals.js';

export {
  CAULDRON_FOR_CODE_ENV,
  CAULDRON_FOR_CODE_OFF_REASON,
  MALFORMED_WO_CLASS,
  NON_CODE_WO_CLASSES,
  classifyWoForCauldron,
  isCauldronForCodeOn,
  parseSpecWoClasses,
  type WoCodeClassification,
} from '@archon/core/workflows/cauldron-for-code';

export interface CauldronForCodeCheckInput {
  readonly woId: string;
  readonly woClass?: string | null;
  readonly labels?: readonly string[];
  /** Spec reader; defaults to the bdc-xo main spec read. */
  readonly readSpec?: (woId: string) => Promise<string | null>;
  /**
   * The spec identity the fire is pinned to. When given, the spec read must
   * hash to exactly `specHash`, or the WO is refused (its pinned class cannot
   * be verified from the read).
   */
  readonly expectedSpec?: { readonly specHash: string } | null;
  readonly env?: Record<string, string | undefined>;
}

export type CauldronForCodeDecision =
  | { readonly refused: false }
  | { readonly refused: true; readonly classSources: readonly string[] };

/**
 * The one decision every Cauldron entry point asks: may this WO fire now?
 * Switch on: always yes, without reading anything. Switch off: read the spec
 * and refuse unless the spec declares one non-code class that every other
 * source agrees with. An unreadable spec, or a read that does not match the
 * pinned spec hash, is refused. Never throws.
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
  if (
    input.expectedSpec &&
    (specText === null ||
      `sha256:${createHash('sha256').update(Buffer.from(specText, 'utf8')).digest('hex')}` !==
        input.expectedSpec.specHash)
  ) {
    return { refused: true, classSources: ['spec:pinned-revision-unverified'] };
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
