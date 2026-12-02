import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseSshWorkspace } from '../sshWorkspace.ts';
import { CLUSTER_AGENT_PROTOCOL, CLUSTER_AGENT_PY } from '../src/data/agentScript.ts';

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

test('editing existing agent files preserves their line endings', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-newlines-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'windows.txt'), 'one\r\ntwo\r\n');
  fs.writeFileSync(path.join(root, 'unix.txt'), 'one\ntwo\n');
  fs.utimesSync(path.join(root, 'unix.txt'), new Date(), new Date('2020-01-01T00:00:00Z'));
  const script = path.join(root, 'cluster_agent.py');
  fs.writeFileSync(script, CLUSTER_AGENT_PY);
  const input = ['windows.txt', 'unix.txt'].map((file, id) => JSON.stringify({
    id, method: 'write_file', params: { path: file, content: 'one\nchanged\n' },
  })).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input, encoding: 'utf8',
  });
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
  assert.ok(agent.stdout.trim().split('\n').every((line) => JSON.parse(line).result?.ok), agent.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'windows.txt'), 'utf8'), 'one\r\nchanged\r\n');
  assert.equal(fs.readFileSync(path.join(root, 'unix.txt'), 'utf8'), 'one\nchanged\n');
});

test('agent sync copies source line endings and still checks the destination revision', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-exact-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'text.txt');
  fs.writeFileSync(file, 'original\r\n');
  const script = path.join(root, 'cluster_agent.py');
  fs.writeFileSync(script, CLUSTER_AGENT_PY);
  const input = [
    { id: 1, method: 'sync_branch_file', params: { path: 'text.txt', content: 'first\nsecond\r\n', expectedBranch: 'main' } },
    { id: 2, method: 'sync_branch_file', params: { path: 'text.txt', content: 'stale\n', expectedMtimeMs: 1, expectedBranch: 'main' } },
    { id: 3, method: 'sync_branch_file', params: { path: 'text.txt', content: 'wrong branch\n', expectedBranch: 'other' } },
    { id: 4, method: 'write_branch_file', params: { path: 'text.txt', content: 'force on wrong branch\n', expectedBranch: 'other' } },
  ].map((request) => JSON.stringify(request)).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input, encoding: 'utf8',
  });
  assert.equal(agent.status, 0, agent.stderr);
  const [saved, rejected, wrongBranch, wrongDraftBranch] = agent.stdout.trim().split('\n').map((line) => JSON.parse(line).result);
  assert.equal(saved?.ok, true);
  assert.equal(rejected?.conflict, true);
  assert.equal(wrongBranch?.syncPaused, true);
  assert.equal(wrongDraftBranch?.branchChanged, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\nsecond\r\n');
});

test('agent conflict resolution stops before the next Git command if its budget expired', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-merge-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code = [
    CLUSTER_AGENT_PY.replace(/if __name__ == "__main__":\s*main\(\)/, ''),
    'from unittest.mock import patch',
    'with patch.object(time, "monotonic", side_effect=[10, 11, 40]), patch("__main__.run_cmd", return_value=(0, "ours", "")) as git:',
    '    try:',
    '        resolve_conflict("code.py", "both")',
    '    except ValueError as error:',
    '        assert "deadline" in str(error)',
    '    else:',
    '        raise AssertionError("Expected resolution to stop")',
    '    assert git.call_count == 1',
    '    assert git.call_args.kwargs["timeout"] == 15',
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
    'with patch("__main__.current_branch", side_effect=["main", "other"]):',
    '    result = handle_request({"method": "sync_branch_file", "params": {"path": "text.txt", "expectedBranch": "main", "content": "changed"}})',
    '    assert result.get("syncPaused"), result',
  ].join('\n');
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-'], {
    env: { ...process.env, GRIDHELM_WORKSPACE: root }, input: code, encoding: 'utf8',
  });
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(root), ['text.txt']);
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
  ].map((request) => JSON.stringify(request)).join('\n') + '\n';
  const agent = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [script], {
    env: { ...process.env, GRIDHELM_WORKSPACE: workspace }, input, encoding: 'utf8',
  });
  assert.ifError(agent.error);
  assert.equal(agent.status, 0, agent.stderr);
  const [listing, linked, metadata] = agent.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(listing.result?.entries, []);
  assert.match(linked.error, /links are not supported/);
  assert.match(metadata.error, /metadata is private/);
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
