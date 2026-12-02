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

async function startServer(t: TestContext, options: { restrictPath?: boolean; controlledClock?: boolean; pathPrefix?: string } = {}) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'gridhelm-local-run-test-'));
  const workspace = path.join(parent, 'workspace');
  const agentPath = path.join(parent, 'cluster_agent.py');
  const emptyPath = path.join(parent, 'empty-path');
  await fs.mkdir(workspace);
  await fs.mkdir(emptyPath);
  await fs.writeFile(agentPath, CLUSTER_AGENT_PY);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  if (options.restrictPath) {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.PATH = emptyPath;
  }
  if (options.pathPrefix) env.PATH = options.pathPrefix + path.delimiter + (env.PATH || '');
  const args = ['--import', 'tsx'];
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

async function submit(token: string): Promise<SlurmJob> {
  return (await request<{ job: SlurmJob }>('/api/cluster/jobs/submit', token, {
    name: 'test', script: 'train.py',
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
  for (const key of ['', '0'.repeat(64)]) {
    const denied = await fetch(origin + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GridHelm-Launch-Key': key }, body,
    });
    assert.equal(denied.status, 403);
    assert.match((await denied.json()).error, /link.*terminal/i);
  }
  const token = await login(workspace);
  const url = origin + '/api/cluster/state';
  const headers = { Authorization: 'Bearer ' + token };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://example.invalid' } })).status, 403);

  const response = await fetch(url, { headers });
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

test('SSH uses hardened options and reconnect reports an unavailable agent', {
  skip: process.platform === 'win32', timeout: 15000,
}, async (t) => {
  const tools = await fs.mkdtemp(path.join(os.tmpdir(), 'gridhelm-ssh-tools-'));
  t.after(() => fs.rm(tools, { recursive: true, force: true }));
  await fs.writeFile(path.join(tools, 'ssh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const failed = () => fs.existsSync(path.join(__dirname, 'offline'));
const outdated = () => fs.existsSync(path.join(__dirname, 'outdated'));
fs.writeFileSync(path.join(__dirname, 'args'), JSON.stringify(process.argv.slice(2)));
if (failed()) process.exit(1);
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id } = JSON.parse(line);
  console.log(JSON.stringify(failed() ? { id, error: 'Agent unavailable' } : { id, result: { protocolVersion: outdated() ? 3 : ${CLUSTER_AGENT_PROTOCOL} } }));
});
`, { mode: 0o700 });
  await startServer(t, { pathPrefix: tools });
  const credentials = { mode: 'ssh', user: 'test', host: 'server.example', workspacePath: '~/workspace' };
  await fs.writeFile(path.join(tools, 'outdated'), '');
  const rejected = await fetch(origin + '/api/auth/login', {
    method: 'POST', headers: { 'X-GridHelm-Launch-Key': launchKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  assert.equal(rejected.status, 502);
  assert.match((await rejected.json()).error, /install the current GridHelm agent/);
  await fs.unlink(path.join(tools, 'outdated'));
  const { token } = await request<{ token: string }>('/api/auth/login', undefined, credentials);
  const args: string[] = JSON.parse(await fs.readFile(path.join(tools, 'args'), 'utf8'));
  for (const option of ['StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ClearAllForwardings=yes', '-x']) {
    assert.ok(args.includes(option), option);
  }
  await fs.writeFile(path.join(tools, 'offline'), '');
  const response = await fetch(origin + '/api/cluster/reconnect', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 502);
  const result = await response.json();
  assert.equal(result.state.connection.sshConnected, false);
  assert.equal(result.state.connection.mlflowTunnelOpen, false);
});

test('MLflow readiness requires a successful health response from the service', async (t) => {
  let status = 200;
  let body = 'OK';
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

  assert.equal(await isMlflowReady(address.port), true);
  status = 503;
  assert.equal(await isMlflowReady(address.port), false);
  status = 200;
  body = '<html>Other service</html>';
  assert.equal(await isMlflowReady(address.port), false);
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
  const legacy = path.join(workspace, 'legacy.txt');
  git('switch', '-c', 'legacy-base');
  await fs.writeFile(legacy, Buffer.from('base\ncafé\n', 'latin1'));
  git('add', 'legacy.txt');
  git('commit', '-m', 'legacy base');
  git('switch', '-c', 'legacy-incoming');
  await fs.writeFile(legacy, Buffer.from('incoming\ncafé\n', 'latin1'));
  git('commit', '-am', 'legacy incoming');
  git('switch', 'legacy-base');
  await fs.writeFile(legacy, Buffer.from('current\ncafé\n', 'latin1'));
  git('commit', '-am', 'legacy current');
  assert.throws(() => git('merge', 'legacy-incoming'));
  await request('/api/cluster/files/resolve', token, { path: 'legacy.txt', resolution: 'both' });
  assert.deepEqual(await fs.readFile(legacy), Buffer.from('current\nincoming\ncafé\n', 'latin1'));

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
  git(workspace, 'switch', '-c', 'different-branch');
  const before = git(workspace, 'rev-parse', 'HEAD');
  const wrongBranch = await postCommit(commitRequest);
  assert.equal(wrongBranch.status, 409);
  assert.equal(git(workspace, 'rev-parse', 'HEAD'), before);
  assert.equal(git(workspace, 'diff', '--cached', '--name-only'), '');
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
  await fs.unlink(runsDirectory);
  await fs.rmdir(activityLog);
  assert.equal(await fs.readFile(path.join(workspace, 'shared.txt'), 'utf8'), 'upstream update\n');
  assert.equal(git(workspace, 'log', '-1', '--format=%B').trimEnd(), message);
  git(workspace, 'branch', 'other');
  git(workspace, 'push', 'origin', 'other');
  const otherBefore = git(remote, 'rev-parse', 'other');
  git(workspace, 'switch', 'other');
  const revision = Math.round((await fs.stat(path.join(workspace, 'shared.txt'))).mtimeMs);
  const wrongBranchSave = await fetch(origin + '/api/cluster/files/save', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'shared.txt', content: 'must not be written\n', expectedMtimeMs: revision, sync: true, expectedBranch: 'main' }),
  });
  assert.equal(wrongBranchSave.status, 409);
  assert.equal(await fs.readFile(path.join(workspace, 'shared.txt'), 'utf8'), 'upstream update\n');
  for (const force of [false, true]) {
    const saved = await fetch(origin + '/api/cluster/files/save', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'shared.txt', content: 'must not be written\n', expectedMtimeMs: revision, force, expectedBranch: 'main' }),
    });
    assert.equal(saved.status, 409);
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
  await fs.mkdir(activityLog);
  const pushed = await request<{ warning?: string }>('/api/cluster/git/push', token, { target });
  assert.match(pushed.warning ?? '', /push succeeded.*activity/i);
  await fs.rmdir(activityLog);
  assert.equal(git(remote, 'rev-parse', 'main'), git(workspace, 'rev-parse', 'HEAD'));
  assert.equal(git(remote, 'rev-parse', 'other'), otherBefore);
  assert.equal(git(remote, 'tag').trim(), '');

  const missingRemote = path.join(base, 'missing-private-remote.git');
  git(workspace, 'config', 'remote.origin.pushurl', missingRemote);
  const missingTarget = await request<{ target: GitPushTarget }>('/api/cluster/git/push-target', token, {});
  const failedPush = await fetch(origin + '/api/cluster/git/push', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(missingTarget),
  });
  assert.equal(failedPush.status, 400);
  const failureText = await failedPush.text();
  assert.ok(!failureText.includes(missingRemote), 'Push response exposed the remote path');
  assert.match(JSON.parse(failureText).error, /push.*terminal/i);
  git(workspace, 'config', '--unset-all', 'remote.origin.pushurl');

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
  git(workspace, 'config', 'remote.origin.pushurl', missingRemote);
  const agentFailure = agent('git_push_branch', { target: missingTarget.target });
  assert.equal(agentFailure.ok, false);
  assert.ok(!JSON.stringify(agentFailure).includes(missingRemote), 'Agent response exposed the remote path');
  git(workspace, 'config', '--unset-all', 'remote.origin.pushurl');

  git(workspace, 'remote', 'set-url', 'origin', missingRemote);
  const failedPull = await fetch(origin + '/api/cluster/git/pull', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(failedPull.status, 400);
  const pullFailureText = await failedPull.text();
  assert.ok(!pullFailureText.includes(missingRemote), 'Pull response exposed the remote path');
  assert.match(JSON.parse(pullFailureText).error, /pull.*terminal/i);
  const agentPullFailure = agent('git_pull');
  assert.equal(agentPullFailure.ok, false);
  assert.ok(!JSON.stringify(agentPullFailure).includes(missingRemote), 'Agent pull exposed the remote path');
  git(workspace, 'remote', 'set-url', 'origin', remote);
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
  const job = await submit(token);
  assert.equal((await waitForJob(token, job.id)).state, 'FAILED');
  const state = await request<ClusterState>('/api/cluster/state', token);
  assert.equal(state.runs.find((run) => run.id === job.mlflowRunId)?.status, 'FAILED');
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
  const completed = await waitForJob(firstToken, first.id);
  assert.equal(completed.state, 'COMPLETED');
  assert.ok(completed.logs.includes('progress 2/2'));
  assert.ok(completed.logs.includes('\x1b[31mcolored\x1b[0m'));
  assert.ok(completed.logs.includes('WANDB_API_KEY=[redacted]'));
  assert.ok(!completed.logs.join('\n').includes('fake-test-value'));
  assert.equal((await waitForJob(secondToken, second.id)).state, 'COMPLETED');
  const retry = (await request<{ job: SlurmJob }>('/api/cluster/jobs/' + first.id + '/resubmit', firstToken, {})).job;
  assert.equal((await waitForJob(firstToken, retry.id)).state, 'COMPLETED');
  const observer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', observer);
  assert.equal(state.runs.filter((run) => run.status === 'FINISHED').length, 3);
  const firstRun = state.runs.find((run) => run.id === first.mlflowRunId);
  assert.deepEqual(new Set(firstRun?.notes.map((note) => note.text)), new Set(['first session', 'second session']));
  assert.equal(firstRun?.series.length, 1);
  assert.notEqual(firstRun?.duration, '00:00:00');
  assert.equal(await fs.readFile(path.join(workspace, '.hub', 'snapshots', first.snapshotId, 'value.txt'), 'utf8'), 'initial');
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
  const record = path.join(recordDir, stale.id + '.json');
  await fs.writeFile(record, JSON.stringify(stale));
  await fs.writeFile(path.join(workspace, 'train.py'), 'import time\ntime.sleep(30)\n');
  const owner = await login(workspace, 'other');
  const job = await submit(owner);
  const viewer = await login(workspace);
  const state = await request<ClusterState>('/api/cluster/state', viewer);
  await request('/api/cluster/jobs/' + job.id + '/cancel', owner, {});
  const abandoned = state.runs.find((run) => run.id === stale.id);
  assert.equal(abandoned?.status, 'UNKNOWN');
  assert.match(abandoned?.statusDetail ?? '', /No active local process/);
  assert.equal(JSON.parse(await fs.readFile(record, 'utf8')).status, 'RUNNING');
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
  await fs.writeFile(path.join(workspace, 'a.txt'), 'abc');
  await fs.writeFile(path.join(workspace, 'b.txt'), 'def');
  assert.throws(() => prepareLocalSnapshot(workspace, undefined, { files: 1, bytes: 20 }), /file or byte limit/);
  assert.throws(() => prepareLocalSnapshot(workspace, undefined, { files: 5, bytes: 5 }), /file or byte limit/);
  const manifest = prepareLocalSnapshot(workspace);
  assert.equal(manifest.totalBytes, 6);
  await fs.writeFile(path.join(snapshots, 'retained.txt'), 'abc');
  assert.throws(() => enforceLocalSnapshotBudget(snapshots, manifest, { files: 10, bytes: 8 }), /storage is full/);
  assert.throws(() => enforceLocalSnapshotBudget(snapshots, manifest, { files: 2, bytes: 100 }), /storage is full/);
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
  const fixtures = [
    ['job-oldown', 'test', 'FINISHED', old],
    ['job-recent', 'test', 'FINISHED', Date.now()],
    ['job-others', 'other', 'FINISHED', old],
    ['job-oldunk', 'test', 'RUNNING', old],
  ] as const;
  for (const [directory, owner, status, completedAt] of fixtures) {
    await fs.mkdir(path.join(copies, directory));
    const runId = 'run-' + directory;
    await fs.writeFile(path.join(records, runId + '.json'), JSON.stringify({
      id: runId, jobId: directory, user: owner, status, isBest: false, notes: [], series: [], artifacts: [],
    }));
    await fs.writeFile(path.join(markers, directory + '.json'), JSON.stringify({ owner, runId, jobId: directory, completedAt }));
  }
  await fs.mkdir(path.join(copies, 'job-idless'));
  await fs.writeFile(path.join(workspace, 'train.py'), 'print("training")\n');
  const token = await login(workspace);
  const job = await submit(token);
  assert.equal((await waitForJob(token, job.id)).state, 'COMPLETED');
  const names = await fs.readdir(copies);
  assert.ok(!names.includes('job-oldown'));
  for (const directory of ['job-recent', 'job-others', 'job-oldunk', 'job-idless']) assert.ok(names.includes(directory));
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
  const [owner, otherUser, otherWorkspace, ownerPeer] = await Promise.all([
    login(path.join(workspace, '.')), login(workspace, 'other'), login(separate), login(workspace),
  ]);
  const route = '/api/cluster/jobs/' + job.id + '/cancel';
  for (const token of [otherUser, otherWorkspace]) {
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
  const save = await fetch(origin + '/api/cluster/files/save', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'train.py', content: 'print("after")\n', expectedMtimeMs, expectedBranch: 'main' }),
  });
  assert.equal(save.status, 409);
  assert.equal((await save.json()).conflict, true);
  await assert.rejects(fs.stat(filename), { code: 'ENOENT' });

  await fs.writeFile(filename, Buffer.alloc(2 * 1024 * 1024 + 1, 'x'));
  await fs.utimes(filename, (expectedMtimeMs + 10000) / 1000, (expectedMtimeMs + 10000) / 1000);
  const conflict = await fetch(origin + '/api/cluster/files/save', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'train.py', content: 'print("after")\n', expectedMtimeMs, expectedBranch: 'main' }),
  });
  assert.equal(conflict.status, 409);
  const result = await conflict.json();
  assert.match(result.error, /2 MB/);
  assert.equal(result.serverContent, undefined);
  assert.equal((await fs.stat(filename)).size, 2 * 1024 * 1024 + 1);
});
