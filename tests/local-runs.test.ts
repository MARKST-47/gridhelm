import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { enforceLocalSnapshotBudget, prepareLocalSnapshot } from '../localSnapshot.ts';
import { isMlflowReady } from '../sshTunnel.ts';
import { CLUSTER_AGENT_PROTOCOL, CLUSTER_AGENT_PY } from '../src/data/agentScript.ts';
import type { ClusterState, ExperimentRun, GitPushTarget, SlurmJob } from '../src/types/cluster.ts';

const origin = 'http://127.0.0.1:3000';
let launchKey = '';

async function startServer(t: TestContext, options: { restrictPath?: boolean; controlledClock?: boolean; pathPrefix?: string; preload?: string; extraEnv?: Record<string, string> } = {}) {
  const tempBase = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const parent = await fs.mkdtemp(path.join(tempBase, 'gridhelm-local-run-test-'));
  const workspace = path.join(parent, 'workspace');
  const agentPath = path.join(parent, 'cluster_agent.py');
  const emptyPath = path.join(parent, 'empty-path');
  await fs.mkdir(workspace);
  await fs.mkdir(emptyPath);
  await fs.writeFile(agentPath, CLUSTER_AGENT_PY);
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraEnv, NODE_ENV: 'production', GRIDHELM_SSH_REUSE_MASTER: '0' };
  if (options.restrictPath) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.PATH = emptyPath;
  }
  if (options.pathPrefix) env.PATH = options.pathPrefix + path.delimiter + (env.PATH || '');
  const args = ['--import', 'tsx'];
  if (options.preload) args.push('--import', 'data:text/javascript,' + encodeURIComponent(options.preload));
  if (options.controlledClock) {
    const clock = [
      'const now = Date.now;',
      'let offset = 0;',
      'Date.now = () => now() + offset;',
      'process.on("message", (milliseconds) => { offset += milliseconds; });',
      'const interval = setInterval;',
      'globalThis.setInterval = (callback, ms, ...args) => interval(callback, Math.min(ms, 25), ...args);',
    ].join('\n');
    args.push('--import', 'data:text/javascript,' + encodeURIComponent(clock));
  }
  const child = spawn(process.execPath, [...args, 'server.ts'], {
    env, stdio: options.controlledClock ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await fs.rm(parent, { recursive: true, force: true });
  });
  const { stdout, stderr } = child;
  assert.ok(stdout && stderr);
  let output = '';
  stderr.on('data', (chunk) => { output += chunk; });
  await new Promise<void>((resolve, reject) => {
    let startup = '';
    stdout.on('data', (chunk) => {
      startup += String(chunk);
      const key = startup.match(/GridHelm workspace server listening on [^\n]+?\/#key=([a-f0-9]{64})/);
      if (key) {
        launchKey = key[1];
        resolve();
      }
    });
    child.once('close', () => reject(new Error(output || 'GridHelm exited before starting')));
  });
  return { workspace, agentPath, advanceClock: (milliseconds: number) => child.send(milliseconds) };
}

async function request<T>(route: string, token?: string, body?: unknown): Promise<T> {
  const response = await fetch(origin + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(route === '/api/auth/login' && { 'X-GridHelm-Launch-Key': launchKey }), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

async function login(workspacePath: string, user = 'test'): Promise<string> {
  const result = await request<{ token: string }>('/api/auth/login', undefined, {
    mode: 'local', user, workspacePath,
  });
  return result.token;
}

async function submit(token: string, script = 'train.py'): Promise<SlurmJob> {
  return (await request<{ job: SlurmJob }>('/api/cluster/jobs/submit', token, {
    name: 'test', script,
  })).job;
}

async function waitForJob(token: string, id: string): Promise<SlurmJob> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const job = (await request<ClusterState>('/api/cluster/state', token)).jobs.find((item) => item.id === id);
    if (job && job.state !== 'RUNNING') return job;
    await delay(100);
  }
  throw new Error('Job did not finish');
}

test('production protects workspace requests and sets a browser script policy', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  const body = JSON.stringify({ mode: 'local', user: 'test', workspacePath: workspace });
  const wrongKey = launchKey.slice(0, -1) + (launchKey.endsWith('0') ? '1' : '0');
  for (const key of [undefined, '', launchKey.slice(1), launchKey + '0', wrongKey]) {
    const denied = await fetch(origin + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(key !== undefined && { 'X-GridHelm-Launch-Key': key }) }, body,
    });
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /link.*terminal/i);
  }
  const token = await login(workspace);
  const url = origin + '/api/cluster/state';
  const headers = { Authorization: 'Bearer ' + token };
  for (const authorization of [undefined, 'Bearer invalid', 'Basic ' + token]) {
    const invalid = await fetch(url, { headers: authorization ? { Authorization: authorization } : {} });
    assert.equal(invalid.status, 401);
  }
  for (const requestOrigin of ['null', 'https://example.invalid', 'http://127.0.0.1:8080']) {
    assert.equal((await fetch(url, { headers: { ...headers, Origin: requestOrigin } })).status, 403, requestOrigin);
  }

  const response = await fetch(url, { headers: { ...headers, Origin: origin } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const policy = response.headers.get('content-security-policy')?.split('; ');
  assert.ok(policy);
  assert.ok(policy.includes("script-src 'self'"));
  assert.ok(policy.includes("frame-ancestors 'none'"));
  assert.ok(policy.includes("style-src 'self' 'unsafe-inline'"));
  assert.ok(policy.includes("font-src 'self'"));

  await request('/api/auth/logout', token, {});
  assert.equal((await fetch(url, { headers })).status, 401);
});

test('local sign-in rejects a new workspace whose parent points to a system folder', {
  skip: process.platform === 'win32', timeout: 15000,
}, async (t) => {
  const folder = `gridhelm-blocked-${process.pid}`;
  // Keep the system directory untouched even if the request gets past the check.
  const preload = `import fs from 'node:fs';
const mkdir = fs.mkdirSync;
fs.mkdirSync = (target, options) => {
  if (String(target).endsWith('/${folder}')) throw new Error('Test blocked an attempted workspace write');
  return mkdir(target, options);
};`;
  const { workspace } = await startServer(t, { preload });
  const linkedParent = path.join(workspace, 'linked-parent');
  await fs.symlink('/usr', linkedParent, 'dir');
  const workspacePath = path.join(linkedParent, folder);

  const response = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'X-GridHelm-Launch-Key': launchKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'local', user: 'test', workspacePath, initIfEmpty: true }),
  });

  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /system root directories/i);
  await assert.rejects(fs.stat(workspacePath), { code: 'ENOENT' });
});

test('SSH uses hardened options and reconnect reports an unavailable agent', {
  skip: process.platform === 'win32', timeout: 15000,
}, async (t) => {
  const tools = await fs.mkdtemp(path.join(os.tmpdir(), 'gridhelm-ssh-tools-'));
  t.after(() => fs.rm(tools, { recursive: true, force: true }));
  await fs.writeFile(path.join(tools, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const failure = path.join(__dirname, 'offline');
const version = path.join(__dirname, 'version');
fs.writeFileSync(path.join(__dirname, 'args'), JSON.stringify(process.argv.slice(2)));
if (fs.existsSync(failure)) {
  fs.writeSync(2, fs.readFileSync(failure, 'utf8') + '. Configuration file: ' + path.join(__dirname, 'private-ssh-config') + '\\n');
  process.exit(1);
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id } = JSON.parse(line);
  const response = fs.existsSync(failure)
    ? { id, error: 'Agent unavailable' }
    : { id, result: { protocolVersion: JSON.parse(fs.readFileSync(version, 'utf8')) } };
  console.log(JSON.stringify(response));
});
`, { mode: 0o700 });
  await startServer(t, { pathPrefix: tools });
  const credentials = { mode: 'ssh', user: 'test', host: 'server.example', workspacePath: '~/workspace' };
  const signIn = () => fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'X-GridHelm-Launch-Key': launchKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  const version = path.join(tools, 'version');
  for (const protocol of [CLUSTER_AGENT_PROTOCOL - 1, CLUSTER_AGENT_PROTOCOL + 1, null]) {
    await fs.writeFile(version, JSON.stringify(protocol));
    const rejected = await signIn();
    assert.equal(rejected.status, 502, 'agent protocol ' + protocol);
    assert.match((await rejected.json()).error, /install the current GridHelm agent/);
  }
  await fs.writeFile(version, JSON.stringify(CLUSTER_AGENT_PROTOCOL));
  const { token } = await request<{ token: string }>('/api/auth/login', undefined, credentials);
  const args: string[] = JSON.parse(await fs.readFile(path.join(tools, 'args'), 'utf8'));
  for (const option of ['StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', '-x']) {
    assert.ok(args.includes(option), option);
  }
  for (const [stderr, expected] of [
    ['Host key verification failed', /host key is unverified/i],
    ['REMOTE HOST IDENTIFICATION HAS CHANGED', /host key changed/i],
    ['Permission denied (publickey)', /SSH authentication failed/i],
  ] as const) {
    await fs.writeFile(path.join(tools, 'offline'), stderr);
    const response = await fetch(origin + '/api/cluster/reconnect', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 502, stderr);
    const result = await response.json();
    assert.match(result.error, expected);
    assert.equal(result.state.connection.sshError, result.error);
    assert.ok(!JSON.stringify(result).includes('private-ssh-config'));
    assert.equal(result.state.connection.sshConnected, false);
    assert.equal(result.state.connection.mlflowTunnelOpen, false);

    const signedOut = await signIn();
    assert.equal(signedOut.status, 502, stderr);
    assert.deepEqual(await signedOut.json(), { error: result.error });
  }
});

test('MLflow readiness requires exactly HTTP 200 and an OK health response', async (t) => {
  let status: number;
  let body: string;
  const service = createServer((request, response) => {
    assert.equal(request.url, '/health');
    response.writeHead(status);
    response.end(body);
  });
  t.after(() => service.close());
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const address = service.address();
  assert.ok(address && typeof address !== 'string');

  for (status of [200, 201, 404, 503]) {
    for (body of ['OK', '', 'O', 'OK\n', '<html>Other service</html>']) {
      assert.equal(await isMlflowReady(address.port), status === 200 && body === 'OK', JSON.stringify({ status, body }));
    }
  }
});

test('local and SSH agent resolutions preserve indentation and stage only the resolved file', { timeout: 15000 }, async (t) => {
  const { workspace, agentPath } = await startServer(t);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args,
  ], {
    cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const file = path.join(workspace, 'code.py');
  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  await fs.writeFile(file, '    base\n    end\n\n');
  git('add', 'code.py');
  git('commit', '-m', 'base');
  git('switch', '-c', 'incoming');
  await fs.writeFile(file, '    theirs\n    end\n\n');
  git('commit', '-am', 'incoming');
  git('switch', 'main');
  await fs.writeFile(file, '    ours\n    end\n\n');
  git('commit', '-am', 'current');

  assert.throws(() => git('merge', 'incoming'));
  const token = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', token);
  assert.equal(state.activeFile?.content, '    ours\n    end\n\n');
  await request('/api/cluster/files/resolve', token, { path: 'code.py', resolution: 'incoming' });
  assert.equal(git('ls-files', '--unmerged', '--', 'code.py'), '');
  assert.equal(git('show', ':code.py'), '    theirs\n    end\n\n');

  git('merge', '--abort');
  const legacyFiles = ['café', 'piñata', '£80'].map((suffix, index) => ({ name: 'legacy-' + index + '.txt', suffix }));
  git('switch', '-c', 'legacy-base');
  for (const { name, suffix } of legacyFiles) {
    await fs.writeFile(path.join(workspace, name), Buffer.from('base\n' + suffix + '\n', 'latin1'));
  }
  git('add', '--', ...legacyFiles.map(({ name }) => name));
  git('commit', '-m', 'legacy base');
  git('switch', '-c', 'legacy-incoming');
  for (const { name, suffix } of legacyFiles) {
    await fs.writeFile(path.join(workspace, name), Buffer.from('incoming\n' + suffix + '\n', 'latin1'));
  }
  git('commit', '-am', 'legacy incoming');
  git('switch', 'legacy-base');
  for (const { name, suffix } of legacyFiles) {
    await fs.writeFile(path.join(workspace, name), Buffer.from('current\n' + suffix + '\n', 'latin1'));
  }
  git('commit', '-am', 'legacy current');
  assert.throws(() => git('merge', 'legacy-incoming'));
  for (const [index, { name, suffix }] of legacyFiles.entries()) {
    await request('/api/cluster/files/resolve', token, { path: name, resolution: 'both' });
    const expected = Buffer.from('current\nincoming\n' + suffix + '\n', 'latin1');
    assert.deepEqual(await fs.readFile(path.join(workspace, name)), expected);
    assert.deepEqual(execFileSync('git', ['show', ':' + name], { cwd: workspace }), expected);
    for (const file of legacyFiles.slice(index + 1)) assert.ok(git('ls-files', '--unmerged', '--', file.name));
  }

  git('merge', '--abort');
  git('switch', 'main');
  assert.throws(() => git('merge', 'incoming'));
  await fs.writeFile(path.join(workspace, 'already-staged.txt'), 'leave this alone\n');
  git('add', 'already-staged.txt');
  const response = execFileSync(process.platform === 'win32' ? 'python' : 'python3', [agentPath], {
    env: { ...process.env, GRIDHELM_WORKSPACE: workspace },
    encoding: 'utf8',
    input: JSON.stringify({ id: 1, method: 'resolve_conflict', params: { path: 'code.py', resolution: 'both' } }) + '\n',
  });
  assert.equal(JSON.parse(response).result?.ok, true, response);
  assert.equal(git('ls-files', '--unmerged', '--', 'code.py'), '');
  assert.equal(git('show', ':code.py'), '    ours\n    theirs\n    end\n\n');
  assert.equal(git('show', ':already-staged.txt'), 'leave this alone\n');
});

test('Local Folder runs a tracked Python job even if Slurm commands are installed', {
  skip: process.platform === 'win32', timeout: 15000,
}, async (t) => {
  const tools = await fs.mkdtemp(path.join(os.tmpdir(), 'gridhelm-local-tools-'));
  t.after(() => fs.rm(tools, { recursive: true, force: true }));
  await fs.writeFile(path.join(tools, 'squeue'), '#!/bin/sh\nprintf "slurm test\\n"\n', { mode: 0o700 });
  await fs.writeFile(path.join(tools, 'sbatch'), '#!/bin/sh\nprintf "123\\n"\n', { mode: 0o700 });
  const { workspace } = await startServer(t, { pathPrefix: tools });
  await fs.writeFile(path.join(workspace, 'train.py'), 'print("local")\n');
  const token = await login(workspace);
  const job = await submit(token);
  assert.match(job.id, /^local-/);
  assert.equal((await waitForJob(token, job.id)).state, 'COMPLETED');
  const state = await request<ClusterState>('/api/cluster/state', await login(workspace));
  assert.equal(state.connection.slurmAvailable, false);
  assert.equal(state.runs.find((run) => run.jobId === job.id)?.status, 'FINISHED');
});

test('Local Folder commits a message, rebases a pull, pushes, and reports pull conflicts', { timeout: 15000 }, async (t) => {
  const { workspace, agentPath } = await startServer(t);
  const base = path.dirname(workspace);
  const remote = path.join(base, 'remote.git');
  const peer = path.join(base, 'peer');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const identity = (cwd: string) => {
    git(cwd, 'config', 'core.autocrlf', 'false');
    git(cwd, 'config', 'user.name', 'GridHelm Test');
    git(cwd, 'config', 'user.email', 'gridhelm@example.test');
  };
  git(base, 'init', '--bare', '-b', 'main', remote);
  git(workspace, 'init', '-b', 'main');
  identity(workspace);
  await fs.writeFile(path.join(workspace, 'shared.txt'), 'base\n');
  git(workspace, 'add', 'shared.txt');
  git(workspace, 'commit', '-m', 'Initial fixture');
  git(workspace, 'remote', 'add', 'origin', remote);
  git(workspace, 'push', '-u', 'origin', 'main');
  git(base, 'clone', '-c', 'core.autocrlf=false', remote, peer);
  identity(peer);

  const token = await login(workspace);
  await fs.writeFile(path.join(workspace, 'notes.txt'), 'reviewed\n');
  await fs.writeFile(path.join(workspace, 'unselected.txt'), 'unselected\n');
  const message = 'Update notes | keep separator\n\nLonger commit body';
  const commitRequest = { message, paths: ['notes.txt'], expectedBranch: 'main' };
  const postCommit = (body: typeof commitRequest) => fetch(origin + '/api/cluster/git/commit', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const before = git(workspace, 'rev-parse', 'HEAD');
  for (const branch of ['different-branch', 'review/main']) {
    git(workspace, 'switch', '-c', branch);
    const wrongBranch = await postCommit(commitRequest);
    assert.equal(wrongBranch.status, 409, branch);
    assert.equal(git(workspace, 'rev-parse', 'HEAD'), before);
    assert.equal(git(workspace, 'diff', '--cached', '--name-only'), '');
  }
  git(workspace, 'switch', 'main');
  git(workspace, 'config', 'user.name', '');
  const failed = await postCommit(commitRequest);
  assert.equal(failed.status, 400);
  const commitError = (await failed.json()).error;
  assert.match(commitError, /commit failed.*terminal/i);
  assert.ok(!commitError.includes('Longer commit body'));
  identity(workspace);
  const activityLog = path.join(workspace, '.hub', 'activity.jsonl');
  await fs.mkdir(activityLog);
  const commit = await request<{ state: ClusterState; warning?: string }>('/api/cluster/git/commit', token, commitRequest);
  assert.match(commit.warning ?? '', /commit succeeded.*activity/i);
  assert.equal(git(workspace, 'log', '-1', '--format=%B').trimEnd(), message);
  assert.equal(git(workspace, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim(), 'notes.txt');
  assert.equal(commit.state.commits[0]?.message, 'Update notes | keep separator');

  await fs.writeFile(path.join(peer, 'shared.txt'), 'upstream update\n');
  git(peer, 'commit', '-am', 'Peer update');
  git(peer, 'push');
  const runsDirectory = path.join(workspace, '.hub', 'runs');
  await fs.writeFile(runsDirectory, '', { flag: 'wx' });
  const pulled = await request<{ warning?: string }>('/api/cluster/git/pull', token, {});
  assert.match(pulled.warning ?? '', /pull succeeded.*activity.*refresh/i);
  await fs.rmdir(activityLog);
  const staleState = await request<{ warning?: string }>('/api/cluster/git/pull', token, {});
  assert.match(staleState.warning ?? '', /pull succeeded.*refresh/i);
  await fs.unlink(runsDirectory);
  await fs.unlink(activityLog);
  await fs.mkdir(activityLog);
  const staleActivity = await request<{ warning?: string }>('/api/cluster/git/pull', token, {});
  assert.match(staleActivity.warning ?? '', /pull succeeded.*activity/i);
  await fs.rmdir(activityLog);
  const refreshed = await request<{ warning?: string }>('/api/cluster/git/pull', token, {});
  assert.equal(refreshed.warning, undefined);
  assert.equal(await fs.readFile(path.join(workspace, 'shared.txt'), 'utf8'), 'upstream update\n');
  assert.equal(git(workspace, 'log', '-1', '--format=%B').trimEnd(), message);
  git(workspace, 'branch', 'other');
  git(workspace, 'push', 'origin', 'other');
  const otherBefore = git(remote, 'rev-parse', 'other');
  git(workspace, 'switch', 'other');
  const revision = Math.round((await fs.stat(path.join(workspace, 'shared.txt'))).mtimeMs);
  for (const options of [{}, { force: true }, { sync: true }]) {
    const saved = await fetch(origin + '/api/cluster/files/save', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'shared.txt', content: 'must not be written\n', expectedMtimeMs: revision, expectedBranch: 'main', ...options }),
    });
    assert.equal(saved.status, 409);
    const conflict = await saved.json();
    assert.equal(conflict.branchChanged, true);
    assert.equal(conflict.syncPaused, options.sync === true);
    assert.equal(await fs.readFile(path.join(workspace, 'shared.txt'), 'utf8'), 'upstream update\n');
  }
  git(workspace, 'commit', '--allow-empty', '-m', 'Do not publish this branch');
  git(workspace, 'switch', 'main');
  git(workspace, 'config', 'push.default', 'matching');
  git(workspace, 'config', 'push.followTags', 'true');
  git(workspace, 'tag', '-a', 'local-only-tag', '-m', 'Do not publish this tag');
  const { target } = await request<{ target: GitPushTarget }>('/api/cluster/git/push-target', token, {});
  const refused = await fetch(origin + '/api/cluster/git/push', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: { ...target, destination: 'refs/heads/other' } }),
  });
  assert.equal(refused.status, 409);
  git(workspace, 'config', 'remote.origin.pushurl', path.join(base, 'different-remote.git'));
  const retargeted = await fetch(origin + '/api/cluster/git/push', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target }),
  });
  assert.equal(retargeted.status, 409);
  git(workspace, 'config', '--add', 'remote.origin.pushurl', remote);
  const multiTarget = await fetch(origin + '/api/cluster/git/push-target', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(multiTarget.status, 400);
  git(workspace, 'config', '--unset-all', 'remote.origin.pushurl');
  await fs.unlink(activityLog);
  await fs.mkdir(activityLog);
  const pushed = await request<{ warning?: string }>('/api/cluster/git/push', token, { target });
  assert.match(pushed.warning ?? '', /push succeeded.*activity/i);
  await fs.rmdir(activityLog);
  assert.equal(git(remote, 'rev-parse', 'main'), git(workspace, 'rev-parse', 'HEAD'));
  assert.equal(git(remote, 'rev-parse', 'other'), otherBefore);
  assert.equal(git(remote, 'tag').trim(), '');

  const agent = (method: string, params = {}) => JSON.parse(execFileSync(process.platform === 'win32' ? 'python' : 'python3', [agentPath], {
    env: { ...process.env, GRIDHELM_WORKSPACE: workspace },
    encoding: 'utf8',
    input: JSON.stringify({ id: 1, method, params }) + '\n',
  })).result;
  assert.equal(agent('git_overview').commits[0].message, 'Update notes | keep separator');
  git(workspace, 'commit', '--allow-empty', '-m', 'Agent push check');
  assert.deepEqual(agent('git_push_target').target, target);
  assert.equal(agent('git_push').error, 'Unknown method: git_push');
  assert.equal(agent('git_push_branch', { target: { ...target, destination: 'refs/heads/other' } }).ok, false);
  assert.equal(agent('git_push_branch', { target }).ok, true);

  for (const name of ['missing-private-remote.git', 'another private remote.git']) {
    const missingRemote = path.join(base, name);
    git(workspace, 'remote', 'set-url', 'origin', missingRemote);
    const pushRequest = await request<{ target: GitPushTarget }>('/api/cluster/git/push-target', token, {});
    for (const [operation, params, agentMethod] of [
      ['push', pushRequest, 'git_push_branch'],
      ['pull', {}, 'git_pull'],
    ] as const) {
      const failed = await fetch(origin + '/api/cluster/git/' + operation, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      assert.equal(failed.status, 400, operation);
      const result = await failed.json();
      assert.match(result.error, new RegExp(operation + '.*terminal', 'i'));
      assert.ok(!JSON.stringify(result).includes(name), operation + ' response exposed the remote path');

      const agentFailure = agent(agentMethod, params);
      assert.equal(agentFailure.ok, false, agentMethod);
      assert.ok(!JSON.stringify(agentFailure).includes(name), agentMethod + ' response exposed the remote path');
    }
    git(workspace, 'remote', 'set-url', 'origin', remote);
  }
  assert.equal(git(remote, 'rev-parse', 'main'), git(workspace, 'rev-parse', 'HEAD'));
  assert.equal(git(remote, 'rev-parse', 'other'), otherBefore);
  assert.equal(git(remote, 'tag').trim(), '');

  git(peer, 'pull', '--ff-only');
  await fs.writeFile(path.join(peer, 'shared.txt'), 'peer version\n');
  git(peer, 'commit', '-am', 'Peer conflict');
  git(peer, 'push');
  await fs.writeFile(path.join(workspace, 'shared.txt'), 'local version\n');
  await request('/api/cluster/git/commit', token, { message: 'Local conflict', paths: ['shared.txt'], expectedBranch: 'main' });
  const pull = await fetch(origin + '/api/cluster/git/pull', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(pull.status, 400);
  const { state: conflict, error: conflictMessage } = await pull.json() as { state: ClusterState; error: string };
  assert.match(conflictMessage, /pull.*conflict/i);
  assert.deepEqual(conflict.conflictPaths, ['shared.txt']);
  assert.equal(conflict.activeFile?.rebaseConflict, true);
  assert.equal(conflict.activeFile?.content, 'peer version\n');
  assert.equal(conflict.activeFile?.incomingContent, 'local version\n');
  assert.equal(agent('read_file', { path: 'shared.txt' }).rebaseConflict, true);
  await request('/api/cluster/files/resolve', token, { path: 'shared.txt', resolution: 'incoming' });
  assert.equal(git(workspace, 'show', ':shared.txt'), 'local version\n');
});

test('the editor and agent use the actual branch before the first commit', { timeout: 15000 }, async (t) => {
  const { workspace, agentPath } = await startServer(t);
  execFileSync('git', ['init', '-b', 'dev'], { cwd: workspace });
  await fs.writeFile(path.join(workspace, 'draft.txt'), 'original\n');
  const agent = (method: string, params = {}) => {
    const response = execFileSync(process.platform === 'win32' ? 'python' : 'python3', [agentPath], {
      env: { ...process.env, GRIDHELM_WORKSPACE: workspace }, encoding: 'utf8',
      input: JSON.stringify({ id: 1, method, params }) + '\n',
    });
    const message = JSON.parse(response);
    assert.ok(message.result, response);
    return message.result;
  };
  const token = await login(workspace);
  const { state } = await request<{ state: ClusterState }>('/api/cluster/files/open', token, { path: 'draft.txt' });
  assert.equal(state.currentBranch, 'dev');
  const overview = agent('git_overview');
  assert.equal(overview.currentBranch, 'dev');
  assert.ok(overview.branches.includes('dev'));
  await request('/api/cluster/files/save', token, {
    path: 'draft.txt', content: 'edited\n', expectedBranch: state.currentBranch,
    expectedMtimeMs: state.activeFile?.modifiedAtMs,
  });
  assert.equal(await fs.readFile(path.join(workspace, 'draft.txt'), 'utf8'), 'edited\n');
  const remoteFile = agent('read_file', { path: 'draft.txt' });
  const remoteSave = agent('write_branch_file', {
    path: 'draft.txt', content: 'edited over SSH\n', expectedBranch: overview.currentBranch,
    expectedMtimeMs: remoteFile.mtimeMs,
  });
  assert.equal(remoteSave.ok, true, JSON.stringify(remoteSave));
  assert.equal(await fs.readFile(path.join(workspace, 'draft.txt'), 'utf8'), 'edited over SSH\n');
});

test('a local Python startup failure leaves the server and failure record available', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t, { restrictPath: true });
  const file = path.join(workspace, 'train.py');
  await fs.writeFile(file, 'print("training")\n');
  const token = await login(workspace);
  const saved = await request<{ ok: boolean }>('/api/cluster/files/save', token, {
    path: 'train.py', content: 'print("updated")\n', expectedBranch: 'main',
    expectedMtimeMs: Math.round((await fs.stat(file)).mtimeMs),
  });
  assert.equal(saved.ok, true);
  await fs.mkdir(path.join(workspace, 'scripts'));
  await fs.writeFile(path.join(workspace, 'scripts', 'train more.py'), 'print("training")\n');
  const jobs: SlurmJob[] = [];
  for (const script of ['train.py', 'scripts/train more.py']) {
    const job = await submit(token, script);
    assert.equal((await waitForJob(token, job.id)).state, 'FAILED', script);
    jobs.push(job);
  }
  const state = await request<ClusterState>('/api/cluster/state', token);
  for (const job of jobs) assert.equal(state.runs.find((run) => run.id === job.mlflowRunId)?.status, 'FAILED', job.script);
});

test('local refresh, concurrent logins and retry preserve run identity and the original snapshot', { timeout: 30000 }, async (t) => {
  const { workspace } = await startServer(t);
  await fs.writeFile(path.join(workspace, 'value.txt'), 'initial');
  await fs.writeFile(path.join(workspace, 'train.py'), [
    'from pathlib import Path',
    'import time',
    'p = Path("value.txt")',
    'assert p.read_text() == "initial"',
    'p.write_text("changed")',
    'time.sleep(1)',
    'print("train_loss=1.0", flush=True)',
    'print("\\rprogress 1/2\\rprogress 2/2", flush=True)',
    'print("\\x1b[31mcolored\\x1b[0m", flush=True)',
    'print("WANDB_API_KEY=fake-test-value", flush=True)',
  ].join('\n'));
  const firstToken = await login(workspace);
  const first = await submit(firstToken);
  const secondToken = await login(workspace);
  await request('/api/cluster/reconnect', firstToken, {});
  const second = await submit(secondToken);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.mlflowRunId, first.mlflowRunId);
  await Promise.all([
    request('/api/cluster/runs/' + first.mlflowRunId + '/note', firstToken, { text: 'first session' }),
    request('/api/cluster/runs/' + first.mlflowRunId + '/note', secondToken, { text: 'second session' }),
  ]);
  await fs.writeFile(path.join(workspace, 'value.txt'), 'updated after submission');
  const originals = [[firstToken, first], [secondToken, second]] as const;
  const retries = await Promise.all(originals.map(async ([token, job]) => {
    const completed = await waitForJob(token, job.id);
    assert.equal(completed.state, 'COMPLETED');
    assert.ok(completed.logs.includes('progress 2/2'));
    assert.ok(completed.logs.includes('\x1b[31mcolored\x1b[0m'));
    assert.ok(completed.logs.includes('WANDB_API_KEY=[redacted]'));
    assert.ok(!completed.logs.join('\n').includes('fake-test-value'));
    const retry = (await request<{ job: SlurmJob }>('/api/cluster/jobs/' + job.id + '/resubmit', token, {})).job;
    assert.equal(retry.snapshotId, job.snapshotId);
    assert.equal((await waitForJob(token, retry.id)).state, 'COMPLETED');
    assert.equal(await fs.readFile(path.join(workspace, '.hub', 'snapshots', job.snapshotId, 'value.txt'), 'utf8'), 'initial');
    return retry;
  }));
  const jobs = [first, second, ...retries];
  assert.equal(new Set(jobs.map((job) => job.id)).size, jobs.length);
  assert.equal(new Set(jobs.map((job) => job.mlflowRunId)).size, jobs.length);
  const observer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', observer);
  assert.deepEqual(new Set(state.runs.filter((run) => run.status === 'FINISHED').map((run) => run.id)),
    new Set(jobs.map((job) => job.mlflowRunId)));
  const firstRun = state.runs.find((run) => run.id === first.mlflowRunId);
  assert.deepEqual(new Set(firstRun?.notes.map((note) => note.text)), new Set(['first session', 'second session']));
  assert.equal(firstRun?.series.length, 1);
  assert.notEqual(firstRun?.duration, '00:00:00');
  assert.equal(await fs.readFile(path.join(workspace, 'value.txt'), 'utf8'), 'updated after submission');
});

test('legacy run notes survive local updates and best toggles use the latest workspace record', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  const legacy: ExperimentRun = {
    id: 'run-1', name: 'legacy', jobId: '101', snapshotId: 'old', user: 'test', status: 'FINISHED',
    startedAt: '00:00:00', duration: '00:00:01', isBest: false, params: {}, series: [], artifacts: [],
    metrics: { valLoss: 0, trainLoss: 0, perplexity: 0, tokensPerSec: 0 },
    notes: [{ id: 'note-old', author: 'test', text: 'legacy note', timestamp: '00:00:00' }],
  };
  const hub = path.join(workspace, '.hub');
  await fs.mkdir(hub);
  await fs.writeFile(path.join(hub, 'runs.json'), JSON.stringify([legacy]));
  const first = await login(workspace);
  const second = await login(workspace);
  await request('/api/cluster/runs/run-1/note', first, { text: 'new note' });
  await request('/api/cluster/metrics/log', second, { runId: legacy.id, step: 1, trainLoss: 2 });
  await request('/api/cluster/runs/run-1/best', first, {});
  await request('/api/cluster/runs/run-1/best', second, {});
  const observer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', observer);
  const run = state.runs.find((item) => item.id === legacy.id);
  assert.deepEqual(run?.notes.map((note) => note.text), ['new note', 'legacy note']);
  assert.equal(run?.series[0]?.trainLoss, 2);
  assert.equal(run?.isBest, false);
});

test('a recovered stale local run is unknown without changing another user’s active run', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  const stale: ExperimentRun = {
    id: 'run-abandoned', name: 'abandoned', jobId: '101', snapshotId: 'old', user: 'test', status: 'RUNNING',
    startedAt: '00:00:00', duration: '00:00:00', isBest: false, params: {}, series: [], artifacts: [], notes: [],
    metrics: { valLoss: 0, trainLoss: 0, perplexity: 0, tokensPerSec: 0 },
  };
  const recordDir = path.join(workspace, '.hub', 'runs');
  await fs.mkdir(recordDir, { recursive: true });
  await fs.writeFile(path.join(workspace, 'train.py'), 'import time\ntime.sleep(30)\n');
  const owner = await login(workspace, 'other');
  const job = await submit(owner);
  const recoveredRuns = [
    stale,
    { ...stale, id: 'run-reused-job-id', jobId: job.id },
    { ...stale, id: 'run-already-finished', status: 'FINISHED' },
    { ...stale, id: 'run-already-failed', status: 'FAILED' },
  ] satisfies ExperimentRun[];
  for (const run of recoveredRuns) await fs.writeFile(path.join(recordDir, run.id + '.json'), JSON.stringify(run));
  const viewer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', viewer);
  await request('/api/cluster/jobs/' + job.id + '/cancel', owner, {});
  for (const run of recoveredRuns) {
    const observed = state.runs.find((item) => item.id === run.id);
    assert.equal(observed?.status, run.status === 'RUNNING' ? 'UNKNOWN' : run.status, run.id);
    if (run.status === 'RUNNING') assert.match(observed?.statusDetail ?? '', /No active local process/);
    const record = path.join(recordDir, run.id + '.json');
    assert.equal(JSON.parse(await fs.readFile(record, 'utf8')).status, run.status, run.id);
  }
  assert.equal(state.runs.find((run) => run.id === job.mlflowRunId)?.status, 'RUNNING');
});

test('Git snapshots include tracked and unignored files and omit ignored or private inputs', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  execFileSync('git', ['init'], { cwd: workspace });
  await fs.writeFile(path.join(workspace, '.gitignore'), '*.log\n');
  await fs.writeFile(path.join(workspace, 'ignored.log'), 'ignored');
  await fs.writeFile(path.join(workspace, 'tracked.log'), 'tracked despite the ignore rule');
  execFileSync('git', ['add', '-f', '--', 'tracked.log'], { cwd: workspace });
  await fs.writeFile(path.join(workspace, 'visible.txt'), 'unignored');
  await fs.writeFile(path.join(workspace, '.env'), 'PRIVATE=example');
  await fs.writeFile(path.join(workspace, 'train.py'), 'print("training")\n');
  const token = await login(workspace);
  const job = await submit(token);
  assert.equal((await waitForJob(token, job.id)).state, 'COMPLETED');
  const names = await fs.readdir(path.join(workspace, '.hub', 'snapshots', job.snapshotId));
  assert.ok(names.includes('tracked.log'));
  assert.ok(names.includes('visible.txt'));
  assert.ok(!names.includes('ignored.log'));
  assert.ok(!names.includes('.env'));
});

test('local snapshot limits reject excessive input and retained storage before copying', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gridhelm-snapshot-limits-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const snapshots = path.join(root, 'snapshots');
  await fs.mkdir(workspace);
  await fs.mkdir(snapshots);
  await fs.writeFile(path.join(snapshots, 'retained.txt'), 'abc');
  let totalBytes = 0;
  for (const [index, value] of ['', 'abc', 'café'].entries()) {
    await fs.writeFile(path.join(workspace, index + '.txt'), value);
    const fileCount = index + 1;
    totalBytes += Buffer.byteLength(value);
    const manifest = prepareLocalSnapshot(workspace, undefined, { files: fileCount, bytes: totalBytes });
    assert.equal(manifest.files.length, fileCount);
    assert.equal(manifest.totalBytes, totalBytes);
    assert.throws(() => prepareLocalSnapshot(workspace, undefined, { files: fileCount - 1, bytes: totalBytes }), /file or byte limit/);
    if (totalBytes > 0) {
      assert.throws(() => prepareLocalSnapshot(workspace, undefined, { files: fileCount, bytes: totalBytes - 1 }), /file or byte limit/);
    }

    const retainedLimit = { files: fileCount + 1, bytes: totalBytes + 3 };
    assert.doesNotThrow(() => enforceLocalSnapshotBudget(snapshots, manifest, retainedLimit));
    assert.throws(() => enforceLocalSnapshotBudget(snapshots, manifest, { ...retainedLimit, bytes: retainedLimit.bytes - 1 }), /storage is full/);
    assert.throws(() => enforceLocalSnapshotBudget(snapshots, manifest, { ...retainedLimit, files: retainedLimit.files - 1 }), /storage is full/);
  }
  assert.deepEqual(await fs.readdir(snapshots), ['retained.txt']);
});

test('local retention removes only an older terminal copy for the same owner', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  const hub = path.join(workspace, '.hub');
  const copies = path.join(hub, 'run-work');
  const records = path.join(hub, 'runs');
  const markers = path.join(hub, 'run-retention');
  for (const directory of [copies, records, markers]) await fs.mkdir(directory, { recursive: true });
  const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
  const recent = Date.now();
  const fixtures: { directory: string; runId: string; removed: boolean }[] = [];
  for (const owner of ['test', 'other']) {
    for (const status of ['FINISHED', 'FAILED', 'RUNNING', 'UNKNOWN']) {
      for (const completedAt of [old, recent]) {
        const directory = 'job-' + String(fixtures.length).padStart(6, '0');
        const runId = 'run-' + directory;
        fixtures.push({ directory, runId, removed: owner === 'test' && completedAt === old && ['FINISHED', 'FAILED'].includes(status) });
        await fs.mkdir(path.join(copies, directory), { mode: 0o700 });
        await fs.writeFile(path.join(records, runId + '.json'), JSON.stringify({
          id: runId, jobId: directory, user: owner, status, isBest: false, notes: [], series: [], artifacts: [],
        }), { mode: 0o600 });
        await fs.writeFile(path.join(markers, directory + '.json'), JSON.stringify({ owner, runId, jobId: directory, completedAt }), { mode: 0o600 });
      }
    }
  }
  await fs.mkdir(path.join(copies, 'job-idless'));
  await fs.writeFile(path.join(workspace, 'train.py'), 'print("training")\n');
  const token = await login(workspace);
  const job = await submit(token);
  assert.equal((await waitForJob(token, job.id)).state, 'COMPLETED');
  const names = await fs.readdir(copies);
  const retainedMarkers = await fs.readdir(markers);
  const retainedRecords = await fs.readdir(records);
  for (const { directory, runId, removed } of fixtures) {
    assert.equal(names.includes(directory), !removed, directory);
    assert.equal(retainedMarkers.includes(directory + '.json'), !removed, directory);
    assert.ok(retainedRecords.includes(runId + '.json'), runId);
  }
  assert.ok(names.includes('job-idless'));
});

test('an abandoned session expires without killing the running local job', { timeout: 15000 }, async (t) => {
  const { workspace, advanceClock } = await startServer(t, { controlledClock: true });
  await fs.writeFile(path.join(workspace, 'train.py'), 'import time\ntime.sleep(1)\nprint("finished", flush=True)\n');
  const token = await login(workspace);
  const job = await submit(token);
  advanceClock(6 * 60 * 1000);
  await delay(200);
  const expired = await fetch(origin + '/api/cluster/state', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(expired.status, 401);
  await delay(1000);
  const observer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', observer);
  assert.equal(state.runs.find((run) => run.id === job.mlflowRunId)?.status, 'FINISHED');
});

test('a returning owner can cancel an active local job after the first session expires', { timeout: 15000 }, async (t) => {
  const { workspace, advanceClock } = await startServer(t, { controlledClock: true });
  await fs.writeFile(path.join(workspace, 'train.py'), 'import time\ntime.sleep(30)\n');
  const original = await login(workspace);
  const job = await submit(original);
  advanceClock(6 * 60 * 1000);
  await delay(200);
  const expired = await fetch(origin + '/api/cluster/state', { headers: { Authorization: 'Bearer ' + original } });
  assert.equal(expired.status, 401);

  const separate = path.join(path.dirname(workspace), 'separate-workspace');
  await fs.mkdir(separate);
  const [owner, ownerPeer, ...nonOwners] = await Promise.all([
    login(path.join(workspace, '.')), login(workspace), login(workspace, 'other'), login(separate), login(separate, 'other'),
  ]);
  const route = '/api/cluster/jobs/' + job.id + '/cancel';
  for (const token of nonOwners) {
    const state = await request<ClusterState>('/api/cluster/state', token);
    assert.ok(state.jobs.every((entry) => entry.id !== job.id));
    const forbidden = await fetch(origin + route, { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    assert.equal(forbidden.status, 404);
  }
  await request('/api/auth/logout', ownerPeer, {});
  const reattached = await request<ClusterState>('/api/cluster/state', owner);
  assert.equal(reattached.jobs.find((entry) => entry.id === job.id)?.state, 'RUNNING');
  const accepted = await request<{ state: ClusterState }>(route, owner, {});
  assert.equal(accepted.state.jobs.find((entry) => entry.id === job.id)?.state, 'RUNNING');
  assert.equal((await waitForJob(owner, job.id)).state, 'CANCELLED');
  const ended = await request<ClusterState>('/api/cluster/state', owner);
  assert.equal(ended.runs.find((run) => run.id === job.mlflowRunId)?.status, 'FAILED');
  const observer = await login(workspace);
  const fresh = await request<ClusterState>('/api/cluster/state', observer);
  assert.ok(fresh.jobs.every((entry) => entry.id !== job.id));
});

test('saving a stale edit rejects deleted files and bounds large conflict responses', { timeout: 15000 }, async (t) => {
  const { workspace } = await startServer(t);
  const filename = path.join(workspace, 'train.py');
  await fs.writeFile(filename, 'print("before")\n');
  const token = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', token);
  assert.equal(state.activeFile?.path, 'train.py');
  const expectedMtimeMs = state.activeFile.modifiedAtMs;
  await fs.unlink(filename);
  const save = (options: { sync?: boolean; force?: boolean; expectedMtimeMs?: number } = {}) => fetch(origin + '/api/cluster/files/save', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'train.py', content: 'print("after")\n', expectedMtimeMs, expectedBranch: 'main', ...options }),
  });

  for (const sync of [false, true]) {
    const deleted = await save({ sync });
    assert.equal(deleted.status, 409, 'deleted, sync=' + sync);
    assert.equal((await deleted.json()).conflict, true);
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
  }

  const limit = 2 * 1024 * 1024;
  for (const size of [1, limit - 1, limit, limit + 1]) {
    const current = 'x'.repeat(size);
    await fs.writeFile(filename, current);
    const changedAt = (expectedMtimeMs + 10000) / 1000;
    await fs.utimes(filename, changedAt, changedAt);
    const diskRevision = Math.round((await fs.stat(filename)).mtimeMs);
    for (const sync of [false, true]) {
      const conflict = await save({ sync });
      assert.equal(conflict.status, 409, JSON.stringify({ size, sync }));
      const result = await conflict.json();
      assert.equal(result.conflict, true);
      assert.equal(result.serverMtimeMs, diskRevision);
      if (size > limit) {
        assert.match(result.error, /2 MB/);
        assert.equal(result.serverContent, undefined);
      } else {
        assert.ok(result.serverContent === current, 'stale response changed the server content');
      }
    }
    assert.ok(await fs.readFile(filename, 'utf8') === current, 'stale save changed the file');
  }

  for (const options of [{ sync: true, force: true }, { sync: true, expectedMtimeMs: undefined }]) {
    assert.equal((await save(options)).status, 400);
    assert.equal((await fs.stat(filename)).size, limit + 1);
  }
  assert.equal((await save({ force: true })).status, 200);
  assert.equal(await fs.readFile(filename, 'utf8'), 'print("after")\n');
});

test('file notes reject prototype keys and local Python jobs do not inherit host secrets', async (t) => {
  const { workspace } = await startServer(t, { extraEnv: { SUPER_SECRET_HOST_KEY: 'top-secret-value-123' } });
  await fs.writeFile(path.join(workspace, 'check_env.py'), [
    'import os',
    'print("LEAKED=" + os.environ.get("SUPER_SECRET_HOST_KEY", "NONE"), flush=True)',
    'print("TOKEN_TEST=sk-proj-abcdefghijklmnopqrstuvwxyz12345", flush=True)',
  ].join('\n') + '\n');
  const token = await login(workspace);

  for (const badPath of ['../outside.txt', '.env', '.ssh/id_rsa', '__proto__', 'constructor', 'toString']) {
    const res = await fetch(origin + '/api/cluster/files/note', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: badPath, text: 'note' }),
    });
    if (badPath === '../outside.txt' || badPath === '.env' || badPath === '.ssh/id_rsa') {
      assert.equal(res.status, 400, `Expected 400 for ${badPath}`);
    } else {
      assert.equal(res.status, 200, `Safe handling for ${badPath}`);
    }
  }

  const submitted = await request<{ job: { id: string } }>('/api/cluster/jobs/submit', token, {
    name: 'env-check', script: 'check_env.py', partition: 'local', gpus: 1, memoryGb: 16, timeLimit: '00:10:00',
  });
  let job;
  for (let i = 0; i < 40; i++) {
    const state = await request<ClusterState>('/api/cluster/state', token);
    job = state.jobs.find((entry) => entry.id === submitted.job.id);
    if (job && job.state !== 'RUNNING') break;
    await delay(100);
  }
  assert.equal(job?.state, 'COMPLETED');
  const logs = (job?.logs || []).join('\n');
  assert.match(logs, /LEAKED=NONE/);
  assert.doesNotMatch(logs, /top-secret-value-123/);
  assert.doesNotMatch(logs, /sk-proj-abcdefghijklmnopqrstuvwxyz12345/);
});
