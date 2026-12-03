import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseSshWorkspace, sshConnectionMessage } from '../sshWorkspace.ts';
import { CLUSTER_AGENT_PROTOCOL, CLUSTER_AGENT_PY } from '../src/data/agentScript.ts';

test('an established SSH session that drops asks the user to reconnect', () => {
  assert.equal(sshConnectionMessage('Connection to server.example closed by remote host.', true),
    'SSH connection interrupted. Reconnect to resume cluster updates.');
  assert.match(sshConnectionMessage('', true), /reconnect/i);
  assert.match(sshConnectionMessage('Host key verification failed.'), /unverified/i);
  for (const [stderr, expected] of [
    ['REMOTE HOST IDENTIFICATION HAS CHANGED', /host key changed/i],
    ['No ED25519 host key is known', /unverified/i],
    ['Permission denied (publickey).', /authentication failed/i],
    ['Too many authentication failures', /authentication failed/i],
    ['Connection refused', /could not be reached/i],
    ['Connection timed out', /could not be reached/i],
    ['Could not resolve hostname', /could not be reached/i],
    ['Worktree Path must be a directory', /workspace folder does not exist/i],
    ['The Python agent could not start', /could not reach the SSH agent/i],
  ] as const) {
    assert.match(sshConnectionMessage(stderr.toUpperCase()), expected);
    assert.match(sshConnectionMessage(stderr, true), /connection interrupted.*reconnect/i);
  }
});

test('Windows SSH passes a drive path with spaces and shell characters as data', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-ssh-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = process.platform === 'win32'
    ? path.join(root, "Research & tests (100%)")
    : "C:\\Research & tests (100%)";
  const project = path.resolve(root, workspace);
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'hello.txt'), 'hello');
  fs.writeFileSync(path.join(root, 'cluster_agent.py'), CLUSTER_AGENT_PY);
  const settings = parseSshWorkspace(workspace);
  assert.ok(settings?.windows);
  const code = /^python -X utf8 -u -c "([^"]+)"$/.exec(settings.command)?.[1];
  assert.ok(code);
  const options = {
    cwd: root,
    env: { ...process.env, HOME: root, USERPROFILE: root },
    input: '{"id":1,"method":"ls"}\n',
    encoding: 'utf8' as const,
  };
  const agent = process.platform === 'win32'
    ? spawnSync(settings.command, { ...options, shell: true })
    : spawnSync('python3', ['-X', 'utf8', '-u', '-c', code], options);
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(JSON.parse(agent.stdout).result.entries[0].path, 'hello.txt');
});

test('Unix SSH quotes workspace paths while expanding the home directory', () => {
  assert.equal(parseSshWorkspace('~/research data')?.command, 'GRIDHELM_WORKSPACE="$HOME"\'/research data\' python3 ~/bin/cluster_agent.py');
  assert.equal(parseSshWorkspace("/repo's data")?.command, "GRIDHELM_WORKSPACE='/repo'\\''s data' python3 ~/bin/cluster_agent.py");
  assert.equal(parseSshWorkspace('/repo\nsubdir'), null);
  assert.equal(parseSshWorkspace('C:relative'), null);
  assert.equal(parseSshWorkspace('C:/project:stream'), null);
});

test('Unix SSH gives the agent the original workspace path', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-unix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'cluster_agent.py'), 'import os\nprint(os.environ["GRIDHELM_WORKSPACE"])\n');
  for (const prefix of ['/', '~/']) {
    for (const folder of ['research data', "O'Grady's project", 'café & tests (100%)']) {
      const workspace = `${prefix}${folder}`;
      const settings = parseSshWorkspace(workspace);
      assert.ok(settings && !settings.windows, workspace);
      const result = spawnSync('sh', ['-c', settings.command], {
        env: { ...process.env, HOME: root, PYTHONIOENCODING: 'utf-8' }, encoding: 'utf8',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${prefix === '~/' ? path.join(root, folder) : workspace}\n`);
    }
  }
});

test('Windows SSH path encoding round-trips characters legal in directory names', () => {
  for (const drive of ['C', 'd', 'Z']) {
    for (const separator of ['/', '\\']) {
      for (const folder of ['research data', 'research (100%) & tests', "O'Grady!", 'café 資料']) {
        const workspace = `${drive}:${separator}projects${separator}${folder}`;
        const settings = parseSshWorkspace(workspace);
        assert.ok(settings?.windows, workspace);
        const encoded = /bytes\.fromhex\('([0-9a-f]+)'\)/.exec(settings.command)?.[1];
        assert.ok(encoded, workspace);
        assert.equal(Buffer.from(encoded, 'hex').toString('utf8'), workspace);
      }
    }
  }
});

test('editing existing agent files preserves their line endings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-newlines-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cases = ['\n', '\r\n', '\r'].flatMap((ending) => ['\n', '\r\n', '\r'].flatMap((draftEnding) =>
    [false, true].map((trailing) => ({ ending, draftEnding, trailing }))));
  const revision = new Date('2020-01-01T00:00:00Z');
  const script = path.join(root, 'cluster_agent.py');
  fs.writeFileSync(script, CLUSTER_AGENT_PY);
  const input = cases.map(({ ending, draftEnding, trailing }, id) => {
    const file = `${id}.txt`;
    const target = path.join(root, file);
    fs.writeFileSync(target, `one${ending}two${ending}`);
    fs.utimesSync(target, revision, revision);
    return JSON.stringify({ id, method: 'write_file', params: {
      path: file, content: `one${draftEnding}café${trailing ? draftEnding : ''}`, expectedMtimeMs: revision.getTime(),
    } });
  }).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input, encoding: 'utf8',
  });
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
  const responses = agent.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(responses.length, cases.length);
  for (const [id, { ending, trailing }] of cases.entries()) {
    assert.equal(responses[id].result?.ok, true, JSON.stringify(responses[id]));
    assert.equal(fs.readFileSync(path.join(root, `${id}.txt`), 'utf8'), `one${ending}café${trailing ? ending : ''}`, `case ${id}`);
  }
});

test('agent sync copies source line endings and still checks the destination revision', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-exact-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'cluster_agent.py');
  fs.writeFileSync(script, CLUSTER_AGENT_PY);
  const copies = ['\n', '\r\n', '\r'].flatMap((ending) => [
    `first${ending}second`, `first\nsecond${ending}`, `first\nsecond${ending}café\r\n`,
  ]);
  const input = copies.flatMap((content, index) => {
    const file = `${index}.txt`;
    fs.writeFileSync(path.join(root, file), 'original\r\n');
    return [
      { method: 'sync_branch_file', params: { path: file, content, expectedBranch: 'main' } },
      { method: 'sync_branch_file', params: { path: file, content: 'stale\n', expectedMtimeMs: 1, expectedBranch: 'main' } },
      { method: 'sync_branch_file', params: { path: file, content: 'wrong branch\n', expectedBranch: 'other' } },
      { method: 'write_branch_file', params: { path: file, content: 'force on wrong branch\n', expectedBranch: 'other' } },
    ];
  }).map((request, id) => JSON.stringify({ id, ...request })).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input, encoding: 'utf8',
  });
  assert.equal(agent.status, 0, agent.stderr);
  const responses = agent.stdout.trim().split('\n').map((line) => JSON.parse(line).result);
  assert.equal(responses.length, copies.length * 4);
  for (const [index, content] of copies.entries()) {
    const [saved, rejected, wrongBranch, wrongDraftBranch] = responses.slice(index * 4, index * 4 + 4);
    assert.equal(saved?.ok, true);
    assert.equal(rejected?.conflict, true);
    assert.equal(wrongBranch?.syncPaused, true);
    assert.equal(wrongDraftBranch?.branchChanged, true);
    assert.equal(fs.readFileSync(path.join(root, `${index}.txt`), 'utf8'), content, `case ${index}`);
  }
});

test('agent conflict resolution stops before the next Git command if its budget expired', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-merge-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'from unittest.mock import patch',
    'for allowed in range(5):',
    '    clock = [10] + [11] * allowed + [35]',
    '    with patch.object(time, "monotonic", side_effect=clock), patch("__main__.run_cmd", return_value=(0, "ours", "")) as git:',
    '        try:',
    '            resolve_conflict("code.py", "both")',
    '        except ValueError as error:',
    '            assert "deadline" in str(error), allowed',
    '        else:',
    '            raise AssertionError(f"Expected resolution to stop after {allowed} commands")',
    '        assert git.call_count == allowed',
    '        assert all(call.kwargs["timeout"] == 15 and "add" not in call.args[0] for call in git.call_args_list)',
  ].join('\n');
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input: code, encoding: 'utf8',
  });
  assert.equal(agent.status, 0, agent.stderr);
});

test('agent sync leaves the destination intact if a branch changes while preparing the write', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-sync-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'text.txt');
  fs.writeFileSync(file, 'original');
  const code = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'from unittest.mock import patch',
    'for method in ("sync_branch_file", "write_branch_file"):',
    '    for file in ("text.txt", "new.txt"):',
    '        for branch in ("other", "release/2026"):',
    '            with patch("__main__.current_branch", side_effect=["main", branch]):',
    '                params = {"path": file, "expectedBranch": "main", "content": "changed"}',
    '                result = handle_request({"method": method, "params": params})',
    '                assert result.get("branchChanged") and result.get("syncPaused") == (method == "sync_branch_file"), result',
    '                assert (WORKSPACE_ROOT / "text.txt").read_bytes() == b"original"',
    '                assert sorted(path.name for path in WORKSPACE_ROOT.iterdir()) == ["text.txt"]',
  ].join('\n');
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input: code, encoding: 'utf8',
  });
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(root), ['text.txt']);
});

test('the agent unions Git conflict sides without changing their bytes', () => {
  const code = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'with tempfile.TemporaryDirectory() as root:',
    '    WORKSPACE_ROOT = Path(root).resolve()',
    '    assert run_cmd(["git", "init"])[0] == 0',
    '    for index, payload in enumerate((b"plain", "café".encode("utf-8"), bytes([233, 255]))):',
    '        file = f"code-{index}.py"',
    '        base = b"header\\nbase\\ntail  \\n\\n"',
    '        ours = b"ours: " + payload + b" \\n"',
    '        theirs = b"theirs: " + payload + b"\\t\\n"',
    '        sides = (base, base.replace(b"base\\n", ours), base.replace(b"base\\n", theirs))',
    '        for stage, contents in enumerate(sides, start=1):',
    '            blob = subprocess.check_output(["git", "hash-object", "-w", "--stdin"], cwd=root, input=contents).strip().decode("ascii")',
    '            entry = f"100644 {blob} {stage}\\t{file}\\n".encode("ascii")',
    '            subprocess.run(["git", "update-index", "--index-info"], cwd=root, input=entry, check=True)',
    '        expected = base.replace(b"base\\n", ours + theirs)',
    '        assert resolve_conflict(file, "both")["ok"]',
    '        assert (WORKSPACE_ROOT / file).read_bytes() == expected, payload',
    '        assert subprocess.check_output(["git", "show", f":{file}"], cwd=root) == expected, payload',
  ].join('\n');
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], { input: code, encoding: 'utf8' });
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
});

test('the agent hides private metadata and refuses linked directories', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-file-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(path.join(workspace, '.hub'), { recursive: true });
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(workspace, 'linked'), 'junction');
  const script = path.join(root, 'cluster_agent.py');
  fs.writeFileSync(script, CLUSTER_AGENT_PY);
  const input = [
    { id: 1, method: 'ls' },
    { id: 2, method: 'ls', params: { path: 'linked' } },
    { id: 3, method: 'ls', params: { path: '.hub' } },
    ...['.git', '.GIT', '.Hub', 'nested/.hub', 'nested/.GiT/config'].map((file, index) => ({
      id: index + 4, method: 'ls', params: { path: file },
    })),
  ].map((request) => JSON.stringify(request)).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: workspace }, input, encoding: 'utf8',
  });
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
  const [listing, linked, ...privatePaths] = agent.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(listing.result?.entries, []);
  assert.match(linked.error, /links are not supported/);
  assert.equal(privatePaths.length, 6);
  for (const response of privatePaths) {
    assert.match(response.error, /metadata is private/, `response ${response.id}`);
  }
});

const windowsSshTarget = process.env.GRIDHELM_TEST_WINDOWS_SSH;
const windowsWorktree = process.env.GRIDHELM_TEST_WINDOWS_WORKTREE;
const windowsFile = process.env.GRIDHELM_TEST_WINDOWS_FILE;
test('a Windows OpenSSH session can start the agent and read a workspace file', {
  skip: !(windowsSshTarget && windowsWorktree && windowsFile),
}, () => {
  const settings = parseSshWorkspace(windowsWorktree!);
  assert.ok(settings?.windows, 'Use a full Windows drive path');
  const input = [
    { id: 1, method: 'ping' },
    { id: 2, method: 'ls' },
    { id: 3, method: 'read_file', params: { path: windowsFile } },
  ].map((request) => JSON.stringify(request)).join('\n') + '\n';
  const remote = spawnSync('ssh', [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=6',
    '--', windowsSshTarget!, settings.command,
  ], { input, encoding: 'utf8', timeout: 20_000 });
  assert.ifError(remote.error);
  assert.equal(remote.status, 0, remote.stderr);
  const [ping, listing, file] = remote.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(ping.result?.windowsWorkspace, true, ping.error);
  assert.equal(ping.result?.protocolVersion, CLUSTER_AGENT_PROTOCOL);
  assert.ok(Array.isArray(listing.result?.entries), listing.error);
  assert.equal(typeof file.result?.content, 'string', file.error);
});
