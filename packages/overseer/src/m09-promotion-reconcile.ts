import { createLogger } from '@archon/paths';
import {
  COVERED_PRODUCTION_BASES,
  motionPaths,
  parseMotionRecord,
  promotionBlock,
  type PromotionResult,
} from './m09-promotion-gate';
import type { PromotionRequest, PromotionTarget } from './m09-promotion-gate-wiring';

export const PROMOTION_APP_ID = 4574893;
const PROMOTION_BOT_ID = 316351793;
const PROMOTION_BOT_LOGIN = 'thinman-overseer[bot]';
const BOARD = { owner: 'thinmansoftware', repo: 'bdc-xo' };
const HEX40 = /^[a-f0-9]{40}$/i;
const MOTION_PATH = /^docs\/board\/motions\/(M-\d{8}[a-z]?)-[^/]+\.md$/;
const TARGET_KEYS = ['promotion_pr', 'promotion_base'];
const log = createLogger('overseer/m09-promotion-reconcile');

interface RepositoryArgs {
  owner: string;
  repo: string;
}
interface Comment {
  body?: string;
  user?: { id: number; login: string; type: string } | null;
  performed_via_github_app?: { id: number } | null;
}
interface CommentBlock {
  id: string;
  sha: string;
  body: string;
}
interface CarriedTarget {
  id: string;
  repository: string;
  number: number;
  base: string;
  head: string;
}
interface TreeEntry {
  path: string;
  type: string;
  mode: string;
  sha: string;
}
interface MotionBlob {
  oid: string;
  isTruncated: unknown;
  text: string | null;
}

function renderBlock(id: string, sha: string): string {
  return `M-09 promotion:\nmotion_id: ${id}\napproved_sha: ${sha}`;
}

export function carriedPromotionTarget(text: string, id: string): CarriedTarget | undefined {
  const { fields, malformed, frontMatter } = parseMotionRecord(text, TARGET_KEYS);
  const target = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(fields.promotion_pr ?? '');
  const repository = target?.[1] ?? '';
  const number = Number(target?.[2]);
  const base = fields.promotion_base ?? '';
  const head = fields.approved_sha ?? '';
  if (
    malformed ||
    !frontMatter ||
    fields.motion_id !== id ||
    fields.governs !== 'M-09' ||
    fields.status !== 'CARRIED' ||
    !HEX40.test(head) ||
    fields.approved_tree !== undefined ||
    !Number.isSafeInteger(number) ||
    !fields.repository?.split(',').includes(repository) ||
    !Object.hasOwn(COVERED_PRODUCTION_BASES, repository) ||
    !COVERED_PRODUCTION_BASES[repository]?.includes(base)
  )
    return undefined;
  return { id, repository, number, base, head };
}

export async function listPromotionComments(
  request: PromotionRequest,
  args: RepositoryArgs,
  number: number
): Promise<CommentBlock[]> {
  const blocks: CommentBlock[] = [];
  for (let page = 1; page <= 100; page++) {
    const { data } = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      ...args,
      issue_number: number,
      per_page: 100,
      page,
    });
    if (!Array.isArray(data)) throw Error('invalid promotion comments listing');
    for (const comment of data as Comment[]) {
      if (
        comment.user?.id !== PROMOTION_BOT_ID ||
        comment.user.login !== PROMOTION_BOT_LOGIN ||
        comment.user.type !== 'Bot' ||
        (comment.performed_via_github_app &&
          comment.performed_via_github_app.id !== PROMOTION_APP_ID) ||
        typeof comment.body !== 'string'
      )
        continue;
      const block = promotionBlock(comment.body);
      // Require the exact three-line payload produced by this reconciler. Other
      // App comments can contain text from reviews and are not promotion receipts.
      if (block && HEX40.test(block.sha) && comment.body === renderBlock(block.id, block.sha)) {
        if (!blocks.some(existing => existing.body === comment.body)) {
          blocks.push({ id: block.id, sha: block.sha, body: comment.body });
        }
      }
    }
    if (data.length < 100) return blocks;
  }
  throw Error('incomplete promotion comments listing');
}

async function readBoardPin(request: PromotionRequest): Promise<string> {
  const { data } = await request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
    ...BOARD,
    ref: 'heads/main',
  });
  const pin = (data as { object?: { sha?: string } }).object?.sha;
  if (!pin || !HEX40.test(pin)) throw Error('invalid promotion board pin');
  return pin;
}

async function readMotionBlobs(
  request: PromotionRequest,
  shas: string[],
  cache: Map<string, string | null>
): Promise<void> {
  // Batch immutable object reads rather than issuing one request per historical
  // motion at startup. Subsequent cycles only read blobs with new object IDs.
  for (let offset = 0; offset < shas.length; offset += 40) {
    const batch = shas.slice(offset, offset + 40);
    const fields = batch
      .map(
        (sha, index) => `b${index}: object(oid: "${sha}") { ... on Blob { oid isTruncated text } }`
      )
      .join('\n');
    const { data } = await request('POST /graphql', {
      query: `query { repository(owner: "thinmansoftware", name: "bdc-xo") { ${fields} } }`,
    });
    const response = data as {
      errors?: unknown[];
      data?: { repository?: Record<string, MotionBlob | null> };
    };
    const blobs = response.data?.repository;
    if (response.errors?.length || !blobs) throw Error('unable to read promotion motion blobs');
    batch.forEach((sha, index) => {
      const result = blobs[`b${index}`];
      if (
        result?.oid !== sha ||
        result.isTruncated !== false ||
        (typeof result.text !== 'string' && result.text !== null)
      )
        throw Error('incomplete promotion motion blob');
      cache.set(sha, result.text);
    });
  }
}

export function createPromotionCommentReconciler(
  request: PromotionRequest,
  evaluate: (target: PromotionTarget) => Promise<PromotionResult | undefined>
): () => Promise<void> {
  const blobs = new Map<string, string | null>();
  let snapshot: { pin: string; targets: CarriedTarget[] } | undefined;
  let running: Promise<void> | undefined;
  const evaluated = new Set<string>();
  async function run(): Promise<void> {
    const pin = await readBoardPin(request);
    if (snapshot?.pin !== pin) {
      const { data } = await request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
        ...BOARD,
        tree_sha: pin,
        recursive: '1',
      });
      const tree = data as { truncated?: boolean; tree?: TreeEntry[] };
      if (tree.truncated !== false || !Array.isArray(tree.tree))
        throw Error('incomplete promotion motion tree');
      const regular = tree.tree.filter(entry => entry.type === 'blob' && entry.mode === '100644');
      const paths = regular.map(entry => entry.path);
      const records = regular.flatMap(entry => {
        const id = MOTION_PATH.exec(entry.path)?.[1];
        return id ? [{ id, ...entry }] : [];
      });
      if (records.some(entry => !HEX40.test(entry.sha)))
        throw Error('invalid promotion motion blob');
      const current = new Set(records.map(entry => entry.sha));
      for (const sha of blobs.keys()) if (!current.has(sha)) blobs.delete(sha);
      await readMotionBlobs(
        request,
        [...current].filter(sha => !blobs.has(sha)),
        blobs
      );
      const targets = records.flatMap(entry => {
        const text = blobs.get(entry.sha);
        if (!text) return [];
        const target = carriedPromotionTarget(text, entry.id);
        if (!target) return [];
        if (motionPaths(paths, entry.id).length !== 1) {
          log.warn({ motionId: entry.id }, 'm09.promotion_comment.ambiguous_record');
          return [];
        }
        return [target];
      });
      snapshot = { pin, targets };
      evaluated.clear();
    }

    const counts = new Map<string, number>();
    for (const target of snapshot.targets) {
      const key = `${target.repository}#${target.number}:${target.head}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const target of snapshot.targets) {
      const key = `${target.repository}#${target.number}:${target.head}`;
      if (counts.get(key) !== 1) {
        log.warn({ target }, 'm09.promotion_comment.ambiguous_target');
        continue;
      }
      try {
        await reconcileTarget(target, pin, request, evaluate, evaluated);
      } catch {
        log.warn({ target, pinnedSha: pin }, 'm09.promotion_comment.target_unavailable');
      }
    }
  }

  // Only the periodic merge-bridge scheduler calls this path. Coalesce any
  // overlapping calls in the process as the comment API has no idempotency key.
  return (): Promise<void> => {
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  };
}

async function reconcileTarget(
  target: CarriedTarget,
  pin: string,
  request: PromotionRequest,
  evaluate: (target: PromotionTarget) => Promise<PromotionResult | undefined>,
  evaluated: Set<string>
): Promise<void> {
  const [owner, repo] = target.repository.split('/');
  const args = { owner, repo };
  async function readMatchingPr(): Promise<{ body?: string | null } | undefined> {
    const { data } = await request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
      ...args,
      pull_number: target.number,
    });
    const pr = data as {
      number: number;
      state: string;
      head: { sha: string };
      base: { ref: string; repo: { full_name: string } };
      body?: string | null;
    };
    if (
      pr.number === target.number &&
      pr.state === 'open' &&
      pr.head.sha === target.head &&
      pr.base.ref === target.base &&
      pr.base.repo.full_name === target.repository
    )
      return pr;
    return undefined;
  }

  const pr = await readMatchingPr();
  if (!pr) return;
  const bodyBlock = promotionBlock(pr.body ?? '');
  if (bodyBlock && (bodyBlock.id !== target.id || bodyBlock.sha !== target.head)) {
    log.warn({ target }, 'm09.promotion_comment.conflicting_body');
    return;
  }
  const body = renderBlock(target.id, target.head);
  const hasBlock = async (): Promise<boolean> => {
    const comments = await listPromotionComments(request, args, target.number);
    if (comments.some(comment => comment.sha === target.head && comment.id !== target.id))
      throw Error('conflicting promotion comment');
    return comments.some(comment => comment.body === body);
  };
  if (!bodyBlock && !(await hasBlock())) {
    if ((await readBoardPin(request)) !== pin) {
      log.info({ target, pinnedSha: pin }, 'm09.promotion_comment.board_moved');
      return;
    }
    const current = await readMatchingPr();
    if (!current || current.body !== pr.body) {
      log.info({ target }, 'm09.promotion_comment.pr_changed_before_post');
      return;
    }
    try {
      await request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
        ...args,
        issue_number: target.number,
        body,
      });
    } catch {
      // A transport error can follow a successful POST. The read below is the
      // only recovery action this cycle. A later cycle starts with a new list.
    }
    if (!(await hasBlock())) throw Error('promotion comment not yet visible');
    log.info({ target, pinnedSha: pin }, 'm09.promotion_comment.published');
  }
  if (!(await readMatchingPr())) return;
  const key = `${target.repository}#${target.number}:${target.base}:${target.id}:${target.head}`;
  if (evaluated.has(key)) return;
  const result = await evaluate(target);
  if (result?.conclusion === 'success') evaluated.add(key);
}
