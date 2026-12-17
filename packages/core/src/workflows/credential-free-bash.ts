import { runGitHubServiceCommand } from '../../../../scripts/github-service-exec';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { execFileAsync, canonicalGitHubRemote, assertCheckoutGitHubBoundary } from '@archon/git';
import { laneEnv } from '@archon/paths';
import type { WorkflowDeps } from '@archon/workflows/deps';
import type { IWorkflowStore } from '@archon/workflows/store';
import { resolveServiceGitHubAuth, buildAppJwt } from '../github/service-identity';
import {
  mintScopedGitHubCredential,
  validateScopedGitHubCredential,
} from '../github/scoped-credential';
import {
  publishBoundHead,
  assertPublicationScope,
  credentialGitEnv,
  type PublicationDeps,
} from './trusted-github-publication';
import { runBoundGitHubRead } from './github-read-boundary';

type Input = Parameters<NonNullable<WorkflowDeps['runCredentialFreeBashNode']>>[0];
interface Request {
  command: 'git' | 'gh';
  args: string[];
}
interface Reply {
  code: number;
  stdout: string;
  stderr: string;
}

const PUBLISHERS = new Set([
  'checkpoint-push',
  'commit-and-push',
  'open-pr-if-needed',
  'hold-if-findings',
]);
const ISSUE_WRITERS = new Set([
  'claim-issue',
  'tests-blocked-report',
  'review-issue',
  'blocked-issue',
]);
const flag = (args: string[], name: string): string | undefined =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

/**
 * Only the existing lane's write operations may reach the credentialed CLI.
 * Returns the single positional operand (the PR or issue), if the verb takes one.
 */
export function assertBoundGitHubCliWriteArgs(args: string[]): string | undefined {
  const verb = `${args[0]} ${args[1]}`;
  const options: Record<string, string[]> = {
    'pr create': ['--repo', '--title', '--body', '--head', '--base'],
    'pr edit': ['--repo', '--body', '--add-label'],
    'pr ready': ['--repo'],
    'issue edit': ['--repo', '--add-label', '--remove-label'],
    'issue comment': ['--repo', '--body'],
    'label create': ['--repo', '--color', '--description'],
  };
  const allowed = options[verb];
  if (!allowed) throw new Error('github_boundary_cli_verb_refused');
  const seen = new Set<string>();
  let positional = 0;
  let operand: string | undefined;
  for (let index = 2; index < args.length; index++) {
    const arg = args[index] ?? '';
    if (arg === '--draft' && verb === 'pr create' && !seen.has(arg)) {
      seen.add(arg);
    } else if (arg === '--undo' && verb === 'pr ready' && !seen.has(arg)) {
      // pubg_pr_verify_hold restores a draft hold with `gh pr ready --undo`.
      seen.add(arg);
    } else if (allowed.includes(arg) && !seen.has(arg) && args[index + 1] !== undefined) {
      seen.add(arg);
      if (verb === 'pr edit' && arg === '--add-label' && args[index + 1] !== 'run:blocked')
        throw new Error('github_boundary_cli_arguments_refused');
      index++;
    } else if (!arg.startsWith('-') && verb !== 'pr create' && positional++ === 0) {
      operand = arg;
    } else {
      throw new Error('github_boundary_cli_arguments_refused');
    }
  }
  if (verb !== 'pr create' && positional !== 1)
    throw new Error('github_boundary_cli_arguments_refused');
  return operand;
}

/** Existing bash subprocess pipes carry requests; credentials remain in the parent. */
export function createCredentialFreeBashRunner(
  store: IWorkflowStore
): NonNullable<WorkflowDeps['runCredentialFreeBashNode']> {
  return async input => {
    const authority = await store.getRunAuthority(input.workflowRun.id);
    if (
      authority?.workflowName !== 'bdc-feature-development' ||
      authority.worktreePath !== input.cwd
    ) {
      throw new Error('github_bash_authority_missing');
    }
    const repository = canonicalGitHubRemote(authority.canonicalRemote).slice(
      'https://github.com/'.length,
      -4
    );
    const identity = resolveServiceGitHubAuth('run_nodes');
    if (identity.kind !== 'app') throw new Error('github_scoped_builder_app_required');
    const credential: PublicationDeps['credential'] = (repo, access) =>
      mintScopedGitHubCredential(identity, repo, access);
    const pr = async (
      repo: string,
      number: number
    ): Promise<{
      state: string;
      branch: string;
      head: string;
      repository: string;
      baseBranch: string;
    }> => {
      const read = await credential(repo, 'read');
      validateScopedGitHubCredential(read, repo, 'read');
      const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}`, {
        headers: { authorization: `Bearer ${read.token}`, accept: 'application/vnd.github+json' },
      });
      if (!response.ok) throw new Error('github_publication_live_pr_unreadable');
      const result = (await response.json()) as {
        state: string;
        base: { ref: string };
        head: { ref: string; sha: string; repo: { full_name: string } };
      };
      return {
        state: result.state.toUpperCase(),
        branch: result.head.ref,
        head: result.head.sha,
        repository: result.head.repo.full_name,
        baseBranch: result.base.ref,
      };
    };
    const directory = await mkdtemp(join(tmpdir(), 'archon-github-node-'));
    const active = { value: true };
    const python = join(directory, 'request.py');
    // Native Windows Python has no CRT descriptors for Bash's inherited fd3/4.
    // Use the same child-owned standard pipes there, with nonce-framed requests.
    // This transports argv/results only, never a credential or a permit.
    const ipcPrefix = process.platform === 'win32' ? `ARCHON_GITHUB_REQUEST_${randomUUID()}:` : '';
    const git = Bun.which('git');
    if (!git) throw new Error('github_boundary_git_missing');
    // Local Git operations remain credential-free. Remote operations and gh
    // cross the already-owned subprocess pipes, never a socket or a public API.
    await writeFile(
      python,
      `import json, os, sys\ncommand = sys.argv[1]\nargs = sys.argv[2:]\nif command == 'git' and (not args or args[0] not in ('push', 'fetch', 'ls-remote')):\n    os.execv(${JSON.stringify(git)}, [${JSON.stringify(git)}] + args)\nif command == 'gh' and '--body-file' in args:\n    i = args.index('--body-file')\n    with open(args[i+1], encoding='utf-8') as stream:\n        body = stream.read()\n    args[i:i+2] = ['--body', body]\nrequest = os.fdopen(${ipcPrefix ? 1 : 3}, 'w', closefd=False)\nrequest.write(${JSON.stringify(ipcPrefix)} + json.dumps(dict(command=command,args=args)) + '\\n')\nrequest.flush()\nresponse = json.loads(os.fdopen(${ipcPrefix ? 0 : 4}, 'r', closefd=False).readline())\nsys.stdout.write(response['stdout'])\nsys.stderr.write(response['stderr'])\nsys.exit(response['code'])\n`
    );
    for (const command of ['git', 'gh']) {
      const path = join(directory, command);
      await writeFile(
        path,
        `#!/bin/sh\nexec python3 '${python.replaceAll("'", "'\\''")}' ${command} "$@"\n`
      );
      await chmod(path, 0o700);
    }
    const handle = async (request: Request): Promise<Reply> => {
      if (!active.value) throw new Error('github_boundary_node_inactive');
      if (
        !request ||
        !['git', 'gh'].includes(request.command) ||
        !Array.isArray(request.args) ||
        request.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      )
        throw new Error('github_boundary_request_invalid');
      const args = [...request.args];
      if (request.command === 'git') {
        if (args[0] === 'push') {
          if (input.nodeId === 'preflight-github-auth' && args.includes('--dry-run')) {
            await assertCheckoutGitHubBoundary(input.cwd, authority.canonicalRemote);
            return { code: 0, stdout: '', stderr: '' };
          }
          if (!PUBLISHERS.has(input.nodeId)) throw new Error('github_boundary_writer_unavailable');
          const refspec = args.at(-1) ?? '';
          const match = /^([0-9a-f]{40}):refs\/heads\/(.+)$/.exec(refspec);
          if (!match) throw new Error('github_publication_refspec_refused');
          const current = (
            await execFileAsync(git, ['rev-parse', '--verify', 'HEAD^{commit}'], {
              cwd: input.cwd,
              env: laneEnv(),
            })
          ).stdout.trim();
          if (current !== match[1]) throw new Error('github_publication_candidate_substitution');
          const checkout = input.checkoutOutput;
          const repairNumber = /^REPAIR_TARGET_PR=([1-9][0-9]*)$/m.exec(checkout);
          const repairBranch = /^REPAIR_TARGET_BRANCH=(.+)$/m.exec(checkout);
          const repairHead = /^REPAIR_TARGET_LEASE_SHA=([0-9a-f]{40})$/m.exec(checkout);
          let repair =
            repairNumber && repairBranch && repairHead
              ? {
                  prNumber: Number(repairNumber[1]),
                  branch: repairBranch[1],
                  head: repairHead[1],
                }
              : undefined;
          if ((repairNumber || repairBranch || repairHead) && !repair)
            throw new Error('github_publication_checkout_evidence_incomplete');
          // A later recovery push may follow this run's own successful repair
          // publication. Only the server receipt can refresh the checkout lease.
          if (repair) {
            const run = await store.getWorkflowRun(authority.runId);
            const published = run?.metadata.phase1_published_head;
            if (
              run?.metadata.phase1_published_ref === repair.branch &&
              typeof published === 'string'
            ) {
              if (!/^[0-9a-f]{40}$/.test(published))
                throw new Error('github_publication_repair_receipt_invalid');
              await execFileAsync(git, ['merge-base', '--is-ancestor', repair.head, published], {
                cwd: input.cwd,
                env: laneEnv(),
              });
              repair = { ...repair, head: published };
            }
          }
          const result = await publishBoundHead(
            {
              authority,
              nodeId: input.nodeId,
              cwd: input.cwd,
              target: match[2],
              artifactsDir: input.artifactsDir,
              repair,
            },
            { store, credential, readPr: pr, isActive: () => active.value }
          );
          await store.updateWorkflowRun(authority.runId, {
            metadata:
              input.nodeId === 'checkpoint-push'
                ? { phase1_checkpoint_ref: result.target, phase1_checkpoint_head: result.candidate }
                : { phase1_published_ref: result.target, phase1_published_head: result.candidate },
          });
          return {
            code: 0,
            stdout: '',
            stderr: `trusted_published: ${result.candidate} refs/heads/${result.target}\n`,
          };
        }
        await assertCheckoutGitHubBoundary(input.cwd, authority.canonicalRemote);
        // The argv is rebuilt from fixed shapes before a credential exists, and the
        // credentialed transfer never runs in (or reads the config of) the checkout.
        return await runBoundGitHubRead({
          git,
          checkout: input.cwd,
          args,
          canonicalRemote: authority.canonicalRemote,
          credentialEnv: async () => {
            const read = await credential(repository, 'read');
            validateScopedGitHubCredential(read, repository, 'read');
            return credentialGitEnv(read);
          },
        });
      }
      // Never invoke gh extensions, editors, browsers, aliases or arbitrary APIs
      // with a writer. Known lane verbs are bound to their run and repository.
      if (
        args.some(
          arg =>
            ['--web', '--editor', '--with-token', '-R', '--hostname'].includes(arg) ||
            arg.startsWith('--hostname=') ||
            arg.startsWith('--repo=')
        ) ||
        ['--repo', '--head', '--base'].some(key => args.filter(arg => arg === key).length > 1)
      )
        throw new Error('github_boundary_cli_refused');
      let repo = flag(args, '--repo') ?? repository;
      if (args[0] === 'api' && args[1] === 'user') {
        const response = await fetch('https://api.github.com/app', {
          headers: {
            authorization: `Bearer ${buildAppJwt(identity)}`,
            accept: 'application/vnd.github+json',
          },
        });
        if (!response.ok) throw new Error('github_builder_login_unavailable');
        const app = (await response.json()) as { slug?: string };
        if (!app.slug) throw new Error('github_builder_login_unavailable');
        return { code: 0, stdout: `${app.slug}[bot]\n`, stderr: '' };
      }
      if (args[0] === 'api') {
        const endpoint = args.find(arg => arg.startsWith('repos/')) ?? '';
        const match = /^repos\/([^/]+\/[^/]+)\//.exec(endpoint);
        if (
          !match ||
          args.includes('PUT') ||
          args.includes('POST') ||
          args.includes('DELETE') ||
          args.some(arg => ['-f', '-F', '--field', '--raw-field', '--input'].includes(arg))
        )
          throw new Error('github_boundary_api_refused');
        repo = match[1] ?? '';
      }
      if (![repository, 'thinmansoftware/bdc-xo'].includes(repo))
        throw new Error('github_boundary_cli_repository_refused');
      const verb = `${args[0]} ${args[1]}`;
      const writing = [
        'pr create',
        'pr edit',
        'pr ready',
        'issue edit',
        'issue comment',
        'label create',
      ].includes(verb);
      const reading =
        ['pr view', 'pr list', 'pr checks', 'issue view', 'issue list'].includes(verb) ||
        args[0] === 'api';
      if (!writing && !reading) throw new Error('github_boundary_cli_verb_refused');
      const operand = writing ? assertBoundGitHubCliWriteArgs(args) : undefined;
      if (writing && args[0] === 'pr') {
        if (!PUBLISHERS.has(input.nodeId) && input.nodeId !== 'patch-pr-body')
          throw new Error('github_boundary_writer_unavailable');
        if (
          repo !== repository ||
          args.some(arg =>
            [
              '--reviewer',
              '--add-reviewer',
              '--remove-reviewer',
              '--milestone',
              '--assignee',
              '--delete-branch',
            ].includes(arg)
          )
        )
          throw new Error('github_publication_pr_binding_refused');
        if (
          verb === 'pr create' &&
          (!args.includes('--draft') || flag(args, '--base') !== authority.baseBranch)
        )
          throw new Error('github_publication_pr_binding_refused');
        const run = await store.getWorkflowRun(authority.runId);
        const checkoutBranch = /^REPAIR_TARGET_BRANCH=(.+)$/m.exec(input.checkoutOutput)?.[1];
        const checkoutHead = /^REPAIR_TARGET_LEASE_SHA=([0-9a-f]{40})$/m.exec(
          input.checkoutOutput
        )?.[1];
        const checkoutNumber = /^REPAIR_TARGET_PR=([1-9][0-9]*)$/m.exec(input.checkoutOutput)?.[1];
        const bound = run?.metadata.phase1_published_ref ?? checkoutBranch;
        const head = run?.metadata.phase1_published_head ?? checkoutHead;
        if (typeof bound !== 'string' || typeof head !== 'string')
          throw new Error('github_publication_pr_head_unbound');
        const read = await credential(repository, 'read');
        validateScopedGitHubCredential(read, repository, 'read');
        const remoteHead = await execFileAsync(
          git,
          ['ls-remote', canonicalGitHubRemote(authority.canonicalRemote), `refs/heads/${bound}`],
          { env: credentialGitEnv(read) }
        );
        if (remoteHead.stdout.trim().split(/\s+/)[0] !== head)
          throw new Error('github_publication_pr_head_moved');
        await assertPublicationScope(
          {
            authority,
            nodeId: input.nodeId,
            cwd: input.cwd,
            artifactsDir: input.artifactsDir,
            target: bound,
            repair:
              checkoutBranch && checkoutHead && checkoutNumber
                ? { branch: checkoutBranch, head, prNumber: Number(checkoutNumber) }
                : undefined,
          },
          { store, credential, readPr: pr }
        );
        if (verb === 'pr create') {
          if (flag(args, '--head') !== bound)
            throw new Error('github_publication_pr_head_mismatch');
        } else {
          const prArgument = operand?.startsWith('https://github.com/') ? operand : undefined;
          if (prArgument && !prArgument.startsWith(`https://github.com/${repository}/pull/`))
            throw new Error('github_publication_pr_repository_mismatch');
          const number = Number((operand ?? '').split('/').at(-1));
          const live = await pr(repository, number);
          if (
            live.state !== 'OPEN' ||
            live.repository !== repository ||
            live.branch !== bound ||
            live.head !== head ||
            live.baseBranch !== authority.baseBranch
          )
            throw new Error('github_publication_pr_head_mismatch');
        }
      } else if (verb === 'label create') {
        const label = args[2];
        if (
          !(
            (PUBLISHERS.has(input.nodeId) && repo === repository && label === 'run:blocked') ||
            (ISSUE_WRITERS.has(input.nodeId) &&
              repo === 'thinmansoftware/bdc-xo' &&
              ['status:building', 'status:review', 'status:blocked'].includes(label ?? ''))
          )
        )
          throw new Error('github_boundary_label_refused');
      } else if (writing) {
        if (
          !ISSUE_WRITERS.has(input.nodeId) ||
          repo !== 'thinmansoftware/bdc-xo' ||
          args[0] === 'label'
        )
          throw new Error('github_boundary_writer_unavailable');
        const number = Number(args[2]);
        if (
          !Number.isSafeInteger(number) ||
          number < 1 ||
          args.some(
            (arg, index) =>
              ['--add-label', '--remove-label'].includes(arg) &&
              ![
                'status:building',
                'status:review',
                'status:blocked',
                'spec:rewrite-required',
              ].includes(args[index + 1] ?? '')
          )
        )
          throw new Error('github_boundary_issue_unbound');
        const read = await credential(repo, 'read');
        const response = await fetch(`https://api.github.com/repos/${repo}/issues/${number}`, {
          headers: { authorization: `Bearer ${read.token}` },
        });
        const issue = (await response.json()) as { title?: string };
        if (!response.ok || !issue.title?.split(/[^A-Za-z0-9-]+/).includes(authority.woId))
          throw new Error('github_boundary_issue_unbound');
      }
      const auth = await credential(repo, writing ? 'write' : 'read');
      validateScopedGitHubCredential(auth, repo, writing ? 'write' : 'read');
      if (!active.value || (await store.getWorkflowRun(authority.runId))?.status !== 'running')
        throw new Error('github_boundary_node_inactive');
      try {
        const argv =
          !args.includes('--repo') && ['pr', 'issue', 'label'].includes(args[0] ?? '')
            ? [...args, '--repo', repo]
            : args;
        const result = await runGitHubServiceCommand({
          service: 'run_nodes',
          identity,
          command: process.platform === 'win32' ? 'gh' : '/usr/bin/gh',
          args: argv,
          env: { ...laneEnv(), GH_HOST: 'github.com' },
          token: async () => {
            if (
              !active.value ||
              (await store.getWorkflowRun(authority.runId))?.status !== 'running'
            ) {
              throw new Error('github_boundary_node_inactive');
            }
            validateScopedGitHubCredential(auth, repo, writing ? 'write' : 'read');
            return auth.token;
          },
        });
        return {
          code: result.exitCode,
          stdout: new TextDecoder().decode(result.stdout).replaceAll(auth.token, '[redacted]'),
          stderr: new TextDecoder().decode(result.stderr).replaceAll(auth.token, '[redacted]'),
        };
      } catch {
        return { code: 1, stdout: '', stderr: 'github_boundary_cli_failed\n' };
      }
    };
    try {
      return await runPipedBash(input, directory, handle, active, ipcPrefix);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

async function runPipedBash(
  input: Input,
  wrappers: string,
  handle: (request: Request) => Promise<Reply>,
  active: { value: boolean },
  ipcPrefix: string
): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const bash = Bun.which('bash', { PATH: input.env.PATH }) ?? 'bash';
    const child = spawn(bash, [input.scriptFile], {
      cwd: input.cwd,
      env: { ...input.env, PATH: `${wrappers}${delimiter}${input.env.PATH ?? ''}` },
      stdio: ipcPrefix ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let buffer = '';
    let framedOutput = '';
    let queue = Promise.resolve();
    const fail = (error: Error): void => {
      active.value = false;
      child.kill();
      reject(Object.assign(error, { stdout, stderr }));
    };
    const responsePipe = (ipcPrefix ? child.stdin : child.stdio[4]) as Writable;
    responsePipe.on('error', fail);
    const enqueue = (line: string): void => {
      queue = queue.then(async () => {
        let reply: Reply;
        try {
          reply = await handle(JSON.parse(line) as Request);
        } catch (error) {
          reply = { code: 1, stdout: '', stderr: `${(error as Error).message.split('\n')[0]}\n` };
        }
        if (active.value) responsePipe.write(JSON.stringify(reply) + '\n');
      });
    };
    const timer = setTimeout(() => {
      active.value = false;
      child.kill();
      reject(Object.assign(new Error('trusted_bash_timed_out'), { killed: true, stdout, stderr }));
    }, input.timeout);
    child.stdout?.on('data', data => {
      if (!ipcPrefix) stdout += String(data);
      else {
        framedOutput += String(data);
        while (framedOutput.length) {
          const marker = framedOutput.indexOf(ipcPrefix);
          if (marker < 0) {
            const keep = Math.min(ipcPrefix.length - 1, framedOutput.length);
            stdout += framedOutput.slice(0, framedOutput.length - keep);
            framedOutput = framedOutput.slice(framedOutput.length - keep);
            break;
          }
          stdout += framedOutput.slice(0, marker);
          framedOutput = framedOutput.slice(marker);
          const end = framedOutput.indexOf('\n', ipcPrefix.length);
          if (end < 0) break;
          enqueue(framedOutput.slice(ipcPrefix.length, end));
          framedOutput = framedOutput.slice(end + 1);
        }
        if (Buffer.byteLength(framedOutput) > 1024 * 1024)
          fail(new Error('github_boundary_request_limit'));
      }
      if (Buffer.byteLength(stdout) > 1024 * 1024) fail(new Error('github_boundary_stdout_limit'));
    });
    child.stderr?.on('data', data => {
      stderr += String(data);
      if (Buffer.byteLength(stderr) > 1024 * 1024) fail(new Error('github_boundary_stderr_limit'));
    });
    if (!ipcPrefix)
      (child.stdio[3] as Readable).on('data', data => {
        buffer += String(data);
        if (Buffer.byteLength(buffer) > 1024 * 1024) {
          fail(new Error('github_boundary_request_limit'));
          return;
        }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          enqueue(line);
        }
      });
    child.on('error', error => {
      active.value = false;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      stdout += framedOutput;
      active.value = false;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else
        reject(
          Object.assign(new Error('credential_free_bash_failed'), {
            code: code ?? 1,
            stdout,
            stderr,
          })
        );
    });
  });
}
