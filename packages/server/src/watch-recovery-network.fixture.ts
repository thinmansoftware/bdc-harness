// Install before the server imports capture promisify(execFile). Only network
// operations are substituted; local Git and every recovery component stay real.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const original = promisify(execFile);
interface Options {
  cwd?: string;
}
export const recoveryNetwork = { enabled: false, base: '' };

Object.defineProperty(execFile, promisify.custom, {
  configurable: true,
  value: async (command: string, args: string[], options?: Options) => {
    if (recoveryNetwork.enabled) {
      if (command === 'git' && args.includes('ls-remote')) {
        return { stdout: `${recoveryNetwork.base}\trefs/heads/dev\n`, stderr: '' };
      }
      if (command === 'git' && args.includes('fetch')) return { stdout: '', stderr: '' };
      if (command === 'gh') {
        if (!args.includes('pr') || !args.includes('view') || !options?.cwd)
          throw new Error(`unexpected fixture GitHub command: ${args.join(' ')}`);
        const git = (...input: string[]): string =>
          execFileSync('git', input, { cwd: options.cwd, encoding: 'utf8' }).trim();
        return {
          stdout: JSON.stringify({
            url: 'https://github.com/thinmansoftware/bdc-harness/pull/42',
            number: 42,
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'dev',
            headRefName: git('symbolic-ref', '--short', 'HEAD'),
            headRefOid: git('rev-parse', 'HEAD'),
            files: git('diff', '--name-only', 'origin/dev...HEAD')
              .split('\n')
              .filter(Boolean)
              .map(path => ({ path })),
            statusCheckRollup: [{ name: 'fixture', conclusion: 'SUCCESS' }],
          }),
          stderr: '',
        };
      }
    }
    return original(command, args, options);
  },
});
