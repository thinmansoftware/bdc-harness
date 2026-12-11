import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = new URL('../../../', import.meta.url);
const workflowPath = '.archon/workflows/maintainer/';
const removedWorkflows = [
  workflowPath + 'repo-triage-minimax.yaml',
  workflowPath + 'maintainer-standup-minimax.yaml',
  '.archon/workflows/test-workflows/e2e-minimax-smoke.yaml',
];

function readRepoFile(path: string): string {
  return readFileSync(new URL(path, root), 'utf8');
}

test('the three dedicated MiniMax routes are absent from source and bundled defaults', () => {
  const bundle = readRepoFile('packages/workflows/src/defaults/bundled-defaults.generated.ts');
  for (const path of removedWorkflows) {
    expect(existsSync(new URL(path, root))).toBe(false);
    expect(bundle).not.toContain(path.split('/').at(-1)!);
  }
  expect(bundle.toLowerCase()).not.toContain('minimax/');
});

test('the shared maintainer review retains all nodes and binds Claude Sonnet', () => {
  const review = parse(readRepoFile(workflowPath + 'maintainer-review-pr.yaml'));
  expect(review).toMatchObject({ provider: 'claude', model: 'sonnet' });
  expect(review.nodes.map((node: { id: string }) => node.id)).toEqual([
    'extract-pr-number',
    'fetch-pr',
    'fetch-diff',
    'read-context',
    'gate',
    'review-classify',
    'code-review',
    'error-handling',
    'test-coverage',
    'comment-quality',
    'docs-impact',
    'synthesize-review',
    'post-review',
    'approve-decline',
    'post-decline',
    'approve-unclear',
    'record-review',
    'report',
  ]);
  expect(parse(readRepoFile(workflowPath + 'maintainer-standup.yaml'))).toMatchObject({
    provider: 'claude',
    model: 'sonnet',
  });
  expect(readRepoFile('.archon/commands/maintainer-review-synthesize.md')).toContain(
    'maintainer-review-pr workflow (Claude Sonnet)'
  );
});

test('Pi/Minimax text is limited to the retained parser-format descriptions', async () => {
  const glob = new Bun.Glob('**/*');
  const matches: string[] = [];
  for await (const path of glob.scan({
    cwd: fileURLToPath(new URL('.archon/', root)),
    onlyFiles: true,
    dot: true,
  })) {
    if (readRepoFile('.archon/' + path).includes('Pi/Minimax')) {
      matches.push(path.replaceAll('\\', '/'));
    }
  }
  expect(matches.sort()).toEqual([
    'scripts/maintainer-standup-persist.ts',
    'workflows/maintainer/maintainer-standup.yaml',
  ]);
});
