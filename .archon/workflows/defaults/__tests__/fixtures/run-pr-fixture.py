"""Run real lane bash against local bare Git and a stateful, network-free gh stub."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[5]
YAML = ROOT / '.archon/workflows/defaults/bdc-feature-development.yaml'
WO = 'WO-ENV-FIXTURE'
REPO = 'fixture/repo'
# Windows' bare bash may be the WSL launcher, not Git Bash. Match the
# existing reset-script Windows fixture and keep nested shebangs on that shell.
BASH = (str(Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'Git/bin/bash.exe')
        if os.name == 'nt' else 'bash')


def write_lf(path, text):
    # Shell scripts and lane node outputs must not acquire Windows CRLF.
    path.write_bytes(text.replace('\r\n', '\n').encode('utf-8'))


def cmd(args, cwd, env=None, check=True):
    return subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True, check=check)


PREFLIGHT = {'out': ''}
ORDINARY_OUTPUTS = {}


def node(name):
    lines = YAML.read_text().splitlines()
    start = lines.index('  - id: ' + name)
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith('  - id: ')), len(lines))
    start = next(i for i in range(start, end) if lines[i] == '    bash: |') + 1
    text = '\n'.join(line[6:] if line.startswith('      ') else '' for line in lines[start:end])
    # Ordinary PR ownership/adoption fixtures do not select evidence-only repair.
    # Supply the same machine outputs the engine substitutes before bash starts.
    for ref, value in {
        **ORDINARY_OUTPUTS,
        'evidence-repair-start': '{"state":"not_applicable"}',
        'assert-implement-produced-work': '',
        'evidence-repair-verify': '{"state":"not_applicable"}',
        'evidence-repair-final': '{"state":"not_applicable"}',
    }.items():
        text = text.replace('$' + ref + '.output', shlex.quote(value))
    text = text.replace('$preflight-github-auth.output', shlex.quote(PREFLIGHT['out']))
    for ref, value in {
        'block-reclassify': '{"status":"BLOCKED"}',
        'plan-review': '=== APPROVED_PLAN_BEGIN ===\nCommit message: fixture\n=== APPROVED_PLAN_END ===',
        'implement': 'fixture complete', 'war-council-validator': 'satisfied',
    }.items():
        text = text.replace('$' + ref + '.output', value)
    return 'export PATH="${PR_FIXTURE_BIN:?}:$PATH"\nhash -r\n' + text


STUB = '''import json, os, sys
from pathlib import Path
import subprocess
p=Path(os.environ['PR_FIXTURE_STATE']); d=json.loads(p.read_text()); a=sys.argv[1:]
def opt(flag): return a[a.index(flag)+1]
def save(): p.write_text(json.dumps(d))
if os.environ.get('PR_FIXTURE_GH_FAIL'): raise SystemExit('fixture GitHub unreachable')
if a[:2]==['api','user']: print('builder')
elif a[:2]==['pr','list']:
    if os.environ.get('PR_FIXTURE_LIST_FAIL'): raise SystemExit('fixture PR lookup unavailable')
    items=[v for v in d['prs'] if v.get('state','OPEN')=='OPEN']
    if os.environ.get('PR_FIXTURE_HIDE_CREATED'): items=[v for v in items if v['number']<100]
    if '--head' in a: items=[v for v in items if v['headRefName']==opt('--head')]
    print(json.dumps(items))
elif a[:2]==['pr','view']:
    item=next(v for v in d['prs'] if str(v['number'])==a[2] or v['url']==a[2])
    if 'isDraft' in opt('--json').split(','):
        # Exact publication checks observe the real fixture ref on either side of the push.
        item = dict(item)
        item['headRefOid'] = subprocess.check_output(
            ['git', 'ls-remote', 'origin', 'refs/heads/'+item['headRefName']], text=True
        ).split()[0]
    print(json.dumps(item))
elif a[:2]==['pr','create']:
    attempts=Path(str(p)+'.attempts')
    count=int(attempts.read_text())+1 if attempts.exists() else 1
    attempts.write_text(str(count))
    if count<=int(os.environ.get('PR_FIXTURE_TRANSIENT_FAILURES','0')):
        print('HTTP 502: transient fixture failure',file=sys.stderr); raise SystemExit(1)
    if os.environ.get('PR_FIXTURE_CREATE_GATE'):
        import time
        gate=Path(os.environ['PR_FIXTURE_CREATE_GATE'])
        gate.with_suffix('.entered').touch()
        deadline=time.monotonic()+30
        while not gate.exists():
            if time.monotonic()>deadline: raise SystemExit('fixture create gate timed out')
            time.sleep(0.05)
    n=100+len(d['prs']); branch=opt('--head')
    if any(v['headRefName']==branch and v.get('baseRefName')==opt('--base') and v['state']=='OPEN' for v in d['prs']):
        print('a pull request already exists for this head/base',file=sys.stderr); raise SystemExit(1)
    sha=subprocess.check_output(['git','ls-remote','origin','refs/heads/'+branch],text=True).split()[0]
    if os.environ.get('PR_FIXTURE_WRONG_BASE_AFTER_CREATE') and count==1:
        d['prs'].append(dict(number=7,url='https://github.com/fixture/repo/pull/7',headRefName=branch,headRefOid=sha,baseRefName='main',author={'login':'builder'},title='other base',body='unrelated base body',comments=[],state='OPEN',isDraft='--draft' in a,labels=[]))
        save(); raise SystemExit(1)
    d['prs'].append(dict(number=n,url='https://github.com/fixture/repo/pull/'+str(n),headRefName=branch,headRefOid=sha,baseRefName=opt('--base'),author={'login':'builder'},title=opt('--title'),body=Path(opt('--body-file')).read_text() if '--body-file' in a else opt('--body'),comments=[],state='OPEN',isDraft='--draft' in a,labels=[]))
    save(); print(d['prs'][-1]['url'])
    if os.environ.get('PR_FIXTURE_HIDE_CREATED'): raise SystemExit(1)
    if os.environ.get('PR_FIXTURE_CREATED_NONZERO'): raise SystemExit(1)
elif a[:2]==['pr','comment']:
    item=next(v for v in d['prs'] if str(v['number'])==a[2] or v['url']==a[2])
    item['comments'].append({'body':Path(opt('--body-file')).read_text()}); save(); print('commented')
else: raise SystemExit('unexpected gh call: '+str(a))
'''


def fixture(t):
    bare = t / 'origin.git'
    wt = t / 'wt'
    cmd(['git', 'init', '--bare', '-q', str(bare)], t)
    cmd(['git', 'clone', '-q', str(bare), str(wt)], t)
    for key, value in [('user.name', 'Fixture'), ('user.email', 'fixture@example.invalid'), ('core.hooksPath', str(t / 'no-hooks'))]:
        cmd(['git', 'config', key, value], wt)
    cmd(['git', 'switch', '-c', 'dev'], wt)
    (wt / 'file').write_text('base\n')
    cmd(['git', 'add', 'file'], wt)
    cmd(['git', 'commit', '-qm', 'base'], wt)
    base = cmd(['git', 'rev-parse', 'HEAD'], wt).stdout.strip()
    cmd(['git', 'push', '-q', 'origin', 'dev'], wt)
    branch = 'archon/task-web-worker-fixture'
    cmd(['git', 'switch', '-c', branch], wt)
    (wt / 'file').write_text('first\n')
    cmd(['git', 'commit', '-qam', 'first'], wt)
    ancestor = cmd(['git', 'rev-parse', 'HEAD'], wt).stdout.strip()
    cmd(['git', 'push', '-q', 'origin', 'HEAD:' + branch], wt)
    (wt / 'file').write_text('final\n')
    cmd(['git', 'commit', '-qam', 'final'], wt)
    head = cmd(['git', 'rev-parse', 'HEAD'], wt).stdout.strip()
    unique = 'feat/wo-env-fixture-thread-unique'
    cmd(['git', 'push', '-q', 'origin', 'HEAD:' + unique], wt)
    artifacts = t / 'artifacts'; artifacts.mkdir()
    authority = artifacts / 'authority'; authority.mkdir()
    spec = 'target_repo: ' + REPO + '\nBase branch: dev\n'
    source = 'docs/work-orders/' + WO + '.md'
    digest = 'sha256:' + hashlib.sha256(spec.encode()).hexdigest()
    write_lf(authority / 'work-order.md', spec)
    write_lf(authority / 'run-authority.json',
             json.dumps(dict(woId=WO, specSource=source, specRevision=base, specHash=digest)))
    ORDINARY_OUTPUTS.update({
        'read-spec': 'WO_ID=%s\nSPEC_PATH=%s\nSPEC_REVISION=%s\nSPEC_HASH=%s\n\n%s'
                     % (WO, source, base, digest, spec),
        'checkout-repair-target': 'REPAIR_TARGET=none',
        'commit-and-push': 'unique_branch=' + unique,
    })
    out = artifacts / 'node-out'; out.mkdir()
    write_lf(out / 'read-spec.out', 'WO_ID=' + WO + '\n')
    write_lf(out / 'checkout-repair-target.out', 'REPAIR_TARGET=none\n')
    write_lf(out / 'decide-push-target.out', 'pr_required: true\nrepo: fixture/repo\nstaging_gate_required: false\n')
    write_lf(out / 'commit-and-push.out', 'unique_branch=' + unique + '\n')
    bindir = t / 'bin'; bindir.mkdir()
    write_lf(bindir / 'gh', '#!/usr/bin/env bash\nexec python3 "' + (t / 'gh.py').as_posix() + '" "$@"\n')
    (t / 'gh.py').write_text(STUB)
    (bindir / 'gh').chmod(0o755)
    for tool in ('ssh', 'curl'):
        write_lf(bindir / tool, '#!/usr/bin/env bash\nexit 97\n')
        (bindir / tool).chmod(0o755)
    # These ownership cases use clean commits and test publication ordering. The
    # June-shape scanner suite separately exercises the real gitleaks executable.
    scanner = bindir / 'gitleaks'
    write_lf(scanner, """#!/usr/bin/env bash
set -eu
[[ "${1:-}" == git && "${2:-}" == --redact && -n "${GIT_DIR:-}" ]]
while [ "$#" -gt 0 ]; do
  if [ "$1" = --log-opts ]; then
    [[ "${2:-}" == '--diff-merges=separate '* ]]
    printf '%s\n' scan >> "${PR_FIXTURE_STATE}.scans"
    exit 0
  fi
  shift
done
exit 1
""")
    scanner.chmod(0o755)
    state = t / 'state.json'
    shell_path = str(Path(BASH).parent) + os.pathsep if os.name == 'nt' else ''
    # The rebuilt lane (WO-HARNESS-JUNE-SHAPE-LANE-REBUILD-01) checks every final base against
    # the production-base list, so the guard script must resolve on every path.
    env = dict(os.environ, PATH=str(bindir) + os.pathsep + shell_path + os.environ['PATH'], ARTIFACTS_DIR=str(artifacts), ARCHON_NODE_OUT=str(out), WORKFLOW_ID='fixture-run', WO_ID=WO, USER_MESSAGE=WO, RECORDED_BASE_BRANCH='dev', BASE_BRANCH='dev', PR_FIXTURE_STATE=str(state), CAULDRON_INTERACTIVE='false', TMPDIR=str(t), TEMP=str(t), TMP=str(t), BDC_PROD_BASE_GUARD_SCRIPT=(ROOT / 'scripts/lane/prod-base-guard.sh').as_posix())
    env['GIT_ALLOW_PROTOCOL'] = 'file'
    for key in ('GH_TOKEN', 'GITHUB_TOKEN'):
        env.pop(key, None)
    for key in list(env):
        if key in ('BASH_ENV', 'ENV') or key.startswith('BASH_FUNC_'):
            env.pop(key, None)
    if os.name == 'nt':
        converted = cmd([BASH, '-c', 'cygpath -u -p "$FIXTURE_NATIVE_PATH"'], wt, dict(env, FIXTURE_NATIVE_PATH=env['PATH']))
        env['PATH'] = converted.stdout.strip()
        env['PR_FIXTURE_BIN'] = cmd([BASH, '-c', 'cygpath -u "$FIXTURE_BIN_NATIVE"'], wt, dict(env, FIXTURE_BIN_NATIVE=str(bindir))).stdout.strip()
    else:
        env['PR_FIXTURE_BIN'] = str(bindir)
    config = t / 'gh-empty'; config.mkdir()
    env['GH_CONFIG_DIR'] = str(config)
    tools = ('gh', 'ssh', 'curl', 'gitleaks')
    probe = '''
export PATH="$PR_FIXTURE_BIN:$PATH"; hash -r
for tool; do
    actual=$(command -v "$tool") || exit 98
    if command -v cygpath >/dev/null; then cygpath -m "$actual"; else printf "%s\n" "$actual"; fi
done
'''
    resolved = cmd([BASH, '-c', probe, 'fixture-preflight', *tools], wt, env).stdout.splitlines()
    expected = [(bindir / tool).as_posix() for tool in tools]
    canonical = lambda path: os.path.normcase(os.path.normpath(path))
    assert list(map(canonical, resolved)) == list(map(canonical, expected)), (resolved, expected)
    assert Path(cmd(['git', 'remote', 'get-url', '--push', 'origin'], wt).stdout.strip()).resolve() == bare.resolve()
    # WO-HARNESS-JUNE-SHAPE-LANE-REBUILD-01: the lane publishes (the adopt push included) only
    # through the pubg core that its first node, preflight-github-auth, defines and saves.
    PREFLIGHT['out'] = drive(t, wt, env, 'preflight-github-auth').rstrip('\n')
    return wt, bare, artifacts, state, env, branch, unique, ancestor, head, base


def primary(branch, sha, **updates):
    return dict(number=7, url='https://github.com/fixture/repo/pull/7', headRefName=branch, headRefOid=sha, baseRefName='dev', author={'login': 'builder'}, title=WO, body='original verified body', comments=[], state='OPEN', isDraft=True, labels=[], **updates)


def drive(t, wt, env, name, expected=0):
    script = t / (name + '.sh'); write_lf(script, node(name))
    result = cmd([BASH, str(script)], wt, env, check=False)
    assert (result.returncode == 0) == (expected == 0), result.stdout + result.stderr
    return result.stdout


def run_adopt():
    for case in ['own-ancestor', 'unique-ancestor', 'unrelated-branch', 'other-author', 'wrong-base', 'missing-base', 'non-ancestor', 'ambiguous-create', 'transient-retry', 'created-nonzero', 'replay-after-failure', 'recorded-wrong-base', 'recorded-missing-base', 'wrong-base-after-create', 'api-failure']:
        if os.environ.get('PR_FIXTURE_CASE') and os.environ['PR_FIXTURE_CASE'] != case:
            continue
        with tempfile.TemporaryDirectory(prefix='.pr-fixture-', dir=ROOT) as tmp:
            t = Path(tmp)
            wt, bare, artifacts, state, env, branch, unique, ancestor, head, base = fixture(t)
            pr = primary(unique if case == 'unique-ancestor' else branch, ancestor)
            if case == 'unrelated-branch':
                pr['headRefName'] = 'feat/another-run'
                cmd(['git', 'push', '-q', 'origin', ancestor + ':refs/heads/feat/another-run'], wt)
            if case == 'other-author': pr['author'] = {'login': 'someone-else'}
            if case in ['wrong-base', 'recorded-wrong-base']: pr['baseRefName'] = 'other-base'
            if case in ['missing-base', 'recorded-missing-base']: pr.pop('baseRefName')
            if case == 'non-ancestor': pr['headRefOid'] = 'f' * 40
            state.write_text(json.dumps({'prs': [] if case in ['ambiguous-create', 'transient-retry', 'created-nonzero', 'replay-after-failure'] else [pr]}))
            if case in ['api-failure', 'recorded-wrong-base', 'recorded-missing-base']:
                if case == 'api-failure': env['PR_FIXTURE_LIST_FAIL']='1'
                else: (artifacts / 'run-pr.json').write_text(json.dumps(dict(number=7,url=pr['url'],head_branch=branch,base='dev',wo_id=WO,run_id='fixture-run',repo=REPO)))
                before=state.read_text()
                drive(t,wt,env,'open-pr-if-needed',expected=1)
                assert state.read_text()==before
                assert not Path(str(state)+'.attempts').exists()
                assert not (artifacts / 'run-pr.lock').exists()
                print('PASS: '+case+' refuses without any PR creation or modification',flush=True)
                continue
            if case == 'wrong-base-after-create':
                # WO-HARNESS-JUNE-SHAPE-LANE-REBUILD-01 (Correction E amendment 1c): one create
                # attempt per node run, no in-run retry. The failed run leaves the unrelated
                # wrong-base PR untouched; a replay of the node creates the run's own PR.
                state.write_text(json.dumps({'prs': []}))
                env['PR_FIXTURE_WRONG_BASE_AFTER_CREATE']='1'
                drive(t,wt,env,'open-pr-if-needed',expected=1)
                data=json.loads(state.read_text())
                assert len(data['prs'])==1 and data['prs'][0]['baseRefName']=='main'
                assert int(Path(str(state)+'.attempts').read_text())==1
                drive(t,wt,env,'open-pr-if-needed')
                data=json.loads(state.read_text())
                assert len(data['prs'])==2 and [p['baseRefName'] for p in data['prs']]==['main','dev']
                assert data['prs'][0]['body']=='unrelated base body' and data['prs'][0]['comments']==[]
                assert int(Path(str(state)+'.attempts').read_text())==2
                assert json.loads((artifacts/'run-pr.json').read_text())['number']==data['prs'][1]['number']
                print('PASS: wrong-base-after-create is never adopted or retargeted; own PR created on replay, no in-run retry',flush=True)
                continue
            if case in ['transient-retry', 'created-nonzero', 'replay-after-failure']:
                env['PR_FIXTURE_TRANSIENT_FAILURES'] = '3' if case == 'replay-after-failure' else ('2' if case == 'transient-retry' else '0')
                if case == 'created-nonzero': env['PR_FIXTURE_CREATED_NONZERO'] = '1'
                if case in ['transient-retry', 'replay-after-failure']:
                    # No in-run retry (Correction E amendment 1c): each node run makes one attempt.
                    for failed in range(1, int(env['PR_FIXTURE_TRANSIENT_FAILURES']) + 1):
                        drive(t, wt, env, 'open-pr-if-needed', expected=1)
                        assert int(Path(str(state)+'.attempts').read_text()) == failed
                        assert json.loads(state.read_text())['prs'] == []
                    env['PR_FIXTURE_TRANSIENT_FAILURES'] = '0'
                drive(t, wt, env, 'open-pr-if-needed')
                assert len(json.loads(state.read_text())['prs']) == 1
                expected_attempts = {'transient-retry': 3, 'created-nonzero': 1, 'replay-after-failure': 4}[case]
                assert int(Path(str(state)+'.attempts').read_text()) == expected_attempts
                drive(t, wt, env, 'open-pr-if-needed')
                assert int(Path(str(state)+'.attempts').read_text()) == expected_attempts
                assert not (artifacts / 'run-pr.lock').exists()
                print('PASS: '+case+' creates exactly one PR and replays without another create', flush=True)
                continue
            if case == 'ambiguous-create':
                env['PR_FIXTURE_HIDE_CREATED'] = '1'
                drive(t, wt, env, 'open-pr-if-needed', expected=1)
                attempts = int(Path(str(state)+'.attempts').read_text())
                del env['PR_FIXTURE_HIDE_CREATED']
                drive(t, wt, env, 'open-pr-if-needed')
                assert len(json.loads(state.read_text())['prs']) == 1
                assert int(Path(str(state)+'.attempts').read_text()) == attempts
                assert not (artifacts / 'run-pr.lock').exists()
                print('PASS: ambiguous create is not repeated on replay', flush=True)
                continue
            before = cmd(['git', 'for-each-ref', '--format=%(refname) %(objectname)'], bare).stdout
            output = drive(t, wt, env, 'open-pr-if-needed')
            data = json.loads(state.read_text())
            if case in ['own-ancestor', 'unique-ancestor']:
                assert len(data['prs']) == 1, data
                assert 'PR_URL=' + pr['url'] in output, output
                assert cmd(['git', 'rev-parse', 'refs/heads/' + pr['headRefName']], bare).stdout.strip() == head
                assert json.loads((artifacts / 'run-pr.json').read_text())['number'] == 7
                if case == 'own-ancestor':
                    assert Path(str(state) + '.scans').read_text().splitlines() == ['scan']
            else:
                assert len(data['prs']) == 2, data
                assert data['prs'][0] == pr, data
                assert cmd(['git', 'for-each-ref', '--format=%(refname) %(objectname)'], bare).stdout == before
            # A replay must reuse the record and must never open another PR.
            drive(t, wt, env, 'open-pr-if-needed')
            assert len(json.loads(state.read_text())['prs']) == len(data['prs'])
            assert not (artifacts / 'run-pr.lock').exists()
            if case == 'own-ancestor':
                data = json.loads(state.read_text())
                data['prs'][0]['author'] = {'login': 'someone-else'}
                state.write_text(json.dumps(data))
                drive(t, wt, env, 'open-pr-if-needed', expected=1)
                assert json.loads(state.read_text()) == data
                assert not (artifacts / 'run-pr.lock').exists()
            print('PASS: adoption ' + case + ' and replay', flush=True)


# WO-HARNESS-JUNE-SHAPE-LANE-REBUILD-01: noninteractive-salvage commits only (no push, no PR,
# no run PR lock), so its fallback-PR, local-preservation and lock-contention cases were
# removed with that behavior; june-shape-fixture.py salvage covers the rebuilt node.


def wait_for(path, process):
    deadline = time.monotonic() + 30
    while not path.exists():
        if process.poll() is not None:
            stdout, stderr = process.communicate()
            raise AssertionError('fixture process exited before gate: ' + stdout + stderr)
        assert time.monotonic() < deadline, 'fixture did not reach gate'
        time.sleep(0.05)


def run_stale_lock():
    with tempfile.TemporaryDirectory(prefix='.stale-pr-', dir=ROOT) as tmp:
        t = Path(tmp)
        wt, bare, artifacts, state, env, branch, unique, ancestor, head, base = fixture(t)
        state.write_text(json.dumps({'prs': []}))
        lock = artifacts / 'run-pr.lock'; lock.mkdir()
        (lock / 'holder-999999999').mkdir()
        os.utime(lock, (time.time()-181, time.time()-181))
        drive(t, wt, env, 'open-pr-if-needed')
        assert len(json.loads(state.read_text())['prs']) == 1
        assert not lock.exists()
        print('PASS: stale dead-holder lock reclaimed; next node completes and cleans lock', flush=True)

    with tempfile.TemporaryDirectory(prefix='.live-pr-lock-', dir=ROOT) as tmp:
        t = Path(tmp)
        wt, bare, artifacts, state, env, branch, unique, ancestor, head, base = fixture(t)
        state.write_text(json.dumps({'prs': []}))
        lock = artifacts / 'run-pr.lock'
        ready = t / 'holder-ready'; release = t / 'holder-release'
        hold = t / 'hold.sh'
        write_lf(hold, '''#!/usr/bin/env bash
set -e
mkdir "$ARTIFACTS_DIR/run-pr.lock"
mkdir "$ARTIFACTS_DIR/run-pr.lock/holder-$BASHPID"
trap 'rmdir "$ARTIFACTS_DIR/run-pr.lock/holder-$BASHPID"; rmdir "$ARTIFACTS_DIR/run-pr.lock"' EXIT
touch "$HOLDER_READY"
while [ ! -f "$HOLDER_RELEASE" ]; do sleep 0.1; done
''')
        holder = subprocess.Popen([BASH, str(hold)], cwd=wt, env=dict(env, HOLDER_READY=str(ready), HOLDER_RELEASE=str(release)), text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            wait_for(ready, holder)
            os.utime(lock, (time.time()-181, time.time()-181))
            script=t/'timeout.sh'
            # Test only: keep the production timeout at 180 seconds, exercise its
            # exact branch with a shorter extracted-script deadline.
            write_lf(script, node('open-pr-if-needed').replace('RPR_LOCK_TIMEOUT=180', 'RPR_LOCK_TIMEOUT=2'))
            result=cmd([BASH, str(script)], wt, env, check=False)
            assert result.returncode != 0 and 'run_pr_lock_timeout' in result.stderr, result.stdout+result.stderr
            assert holder.poll() is None and lock.exists()
            assert not Path(str(state)+'.attempts').exists()
            print('PASS: old live-holder lock is retained and contender reports bounded timeout', flush=True)
            # WO-HARNESS-JUNE-SHAPE-LANE-REBUILD-01: noninteractive-salvage no longer takes the
            # run PR lock (it commits only); its lock-timeout case is gone with its PR path.
        finally:
            release.touch()
            holder.communicate(timeout=15)


def run_repair():
    from concurrent.futures import ThreadPoolExecutor

    runner = str(Path(__file__).with_name('june-shape-fixture.py'))
    scenarios = sys.argv[2:] or ['verify', 'refusals', 'ordinary', 'handoff']
    lanes = ('bdc-feature-development.yaml', 'bdc-feature-development-codex.yaml',
             'bdc-feature-development-cursor.yaml')
    passed = failed = 0
    for scenario in scenarios:
        def run(lane):
            return cmd([sys.executable, '-B', runner, 'repair-lane', scenario, lane], ROOT, check=False)
        # Each child has its own bare origin, state and shim directory.
        with ThreadPoolExecutor(max_workers=len(lanes)) as pool:
            results = list(pool.map(run, lanes))
        for result in results:
            print(result.stdout, end='', flush=True)
            if result.stderr:
                print(result.stderr, end='', file=sys.stderr)
            counts = re.search(r'^repair-lane: (\d+) passed, (\d+) failed$', result.stdout, re.M)
            if not counts:
                failed += 1
            else:
                passed += int(counts[1])
                failed += max(int(counts[2]), int(result.returncode != 0))
    print('run-pr-fixture repair: %d passed, %d failed' % (passed, failed))
    raise SystemExit(min(failed, 100))


if __name__ == '__main__':
    {'adopt': run_adopt, 'stale': run_stale_lock, 'repair': run_repair}[sys.argv[1]]()
