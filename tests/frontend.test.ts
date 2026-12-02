import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { draftWorkspaceKey, readActionResponse } from '../src/App';
import { CodePanel, getLocalFileHandle, readSyncText } from '../src/components/CodePanel';
import { AgentModal } from '../src/components/AgentModal';
import { JobsPanel } from '../src/components/JobsPanel';
import type { ClusterState } from '../src/types/cluster';

test('Windows agent upload uses the connection port and jump host', () => {
  const markup = renderToStaticMarkup(createElement(AgentModal, {
    host: 'win.example', user: 'user', windowsWorkspace: true,
    sshPort: 2222, jumpHost: 'gateway.example', onClose() {},
  }));
  assert.match(markup, /scp -P 2222 -J gateway\.example cluster_agent\.py user@win\.example:cluster_agent\.py/);
});

test('Linux agent setup shows upload commands for the configured SSH connection', () => {
  const markup = renderToStaticMarkup(createElement(AgentModal, {
    host: 'linux.example', user: 'user', sshPort: 2222, jumpHost: 'gateway.example', onClose() {},
  }));
  assert.match(markup, /ssh -p 2222 -J gateway\.example user@linux\.example/);
  assert.match(markup, /scp -P 2222 -J gateway\.example cluster_agent\.py user@linux\.example:bin\/cluster_agent\.py/);
});

function folder(
  files: Record<string, FileSystemFileHandle>,
  folders: Record<string, FileSystemDirectoryHandle> = {},
): FileSystemDirectoryHandle {
  return {
    async getDirectoryHandle(name: string) {
      if (!folders[name]) throw new DOMException('Missing folder', 'NotFoundError');
      return folders[name];
    },
    async getFileHandle(name: string) {
      if (!files[name]) throw new DOMException('Missing file', 'NotFoundError');
      return files[name];
    },
  } as FileSystemDirectoryHandle;
}

test('local sync resolves a nested file only through its exact directories', async () => {
  const rootFile = { name: 'example.py' } as FileSystemFileHandle;
  const nestedFile = { name: 'example.py' } as FileSystemFileHandle;
  const root = folder({ 'example.py': rootFile }, { nested: folder({ 'example.py': nestedFile }) });

  assert.equal(await getLocalFileHandle(root, 'example.py'), rootFile);
  assert.equal(await getLocalFileHandle(root, 'nested/example.py'), nestedFile);
  assert.equal(await getLocalFileHandle(root, 'missing/example.py'), null);
});

test('a failed HTTP response cannot be displayed as a successful job action', async () => {
  const response = Response.json({ ok: true, error: 'Job could not be cancelled' }, { status: 409 });
  assert.deepEqual(await readActionResponse(response), {
    ok: false,
    status: 409,
    error: 'Job could not be cancelled',
  });
});

test('Local Sync accepts lossless UTF-8 and skips binary files', async () => {
  assert.equal(await readSyncText(new Blob(['\uFEFF  café\r\n'])), '\uFEFF  café\r\n');
  assert.equal(await readSyncText(new Blob([Uint8Array.of(137, 80, 78, 71)])), null);
  assert.equal(await readSyncText(new Blob(['text\0binary'])), null);
  assert.equal(await readSyncText(new Blob(['a'.repeat(2 * 1024 * 1024 + 1)])), null);
});

test('resubmission preserves the returned job ID and warning', async () => {
  const response = Response.json({ ok: true, job: { id: '352' }, warning: 'History has not caught up' });
  const result = await readActionResponse(response);
  assert.equal(result.ok, true);
  assert.equal(result.job?.id, '352');
  assert.equal(result.warning, 'History has not caught up');
});

function codeState(): ClusterState {
  return {
    connection: {
      mode: 'local', user: 'tester', host: 'localhost', worktreePath: '/repo', sshConnected: false,
      agentPid: 0, agentRamMb: 0, mlflowTunnelOpen: false, mlflowLocalUrl: '', slurmAvailable: false,
      slurmVersion: '', lastSyncMs: 0,
    },
    currentBranch: 'main',
    branches: ['main'],
    editMode: 'browser',
    entries: [],
    dirtyPaths: ['first.py', 'nested/second.py'],
    conflictPaths: [],
    activeFile: null,
    commits: [],
    incomingUpdate: null,
    snapshots: [],
    jobs: [],
    presets: [],
    gpus: [],
    runs: [],
    team: [],
    activities: [],
  };
}

test('draft recovery keys include the SSH server, account, port, and workspace', () => {
  const connection = { ...codeState().connection, mode: 'ssh' as const };
  assert.equal(draftWorkspaceKey(connection), draftWorkspaceKey({ ...connection, sshPort: 22, sshConnected: true }));
  for (const change of [{ host: 'different' }, { user: 'different' }, { sshPort: 2222 }, { worktreePath: '/other' }]) {
    assert.notEqual(draftWorkspaceKey(connection), draftWorkspaceKey({ ...connection, ...change }));
  }
});

test('the Jobs panel directs array logs to SSH instead of showing an unrelated log', () => {
  const state = codeState();
  state.connection.mode = 'ssh';
  state.jobs = [{
    id: '123', name: 'array training', user: 'tester', runnerType: 'slurm', arrayJob: true,
    script: 'train.py', partition: 'gpu', gpus: 1, gpuType: 'GPU', memoryGb: 16,
    state: 'RUNNING', timeLimit: '01:00:00', node: 'gpu01', runtime: '00:00:00',
    runtimeSeconds: 0, estimatedStart: '', submittedAt: '', snapshotId: 'snap-123', mlflowRunId: '',
    progress: null, logs: ['single allocation output'], slurmScript: '',
  }];
  const noop = () => {};
  const asyncNoop = async () => {};
  const markup = renderToStaticMarkup(createElement(JobsPanel, {
    state, authToken: '', selectedJobId: '123', onSelectJob: noop, onCancelJob: asyncNoop,
    onResubmitJob: asyncNoop, onCloneJob: noop, onJumpToSnapshot: noop, onCopyShareLink: noop,
    notificationsEnabled: false, onToggleNotifications: noop,
  }));
  assert.match(markup, /View individual Slurm task logs over SSH/);
  assert.doesNotMatch(markup, /single allocation output/);
});

function renderCode(state: ClusterState) {
  const noop = () => {};
  const asyncNoop = async () => {};
  return renderToStaticMarkup(createElement(CodePanel, {
    state, currentDir: '.', inspectedSnapshotId: null,
    drafts: new Map(), setDrafts: noop,
    onClearInspectedSnapshot: noop, onOpenFolder: asyncNoop, onSelectFile: asyncNoop,
    onCreateFile: asyncNoop, onSaveFile: async () => ({}), onAddFileNote: asyncNoop,
    onResolveConflict: asyncNoop, onSwitchBranch: asyncNoop, onSwitchMode: asyncNoop,
    onCommit: async () => false, onPullIncoming: asyncNoop, onPush: asyncNoop, onCopyShareLink: noop,
  }));
}

test('changed files start unselected in the commit controls', () => {
  const markup = renderCode(codeState());
  const checkboxes = markup.match(/<input\b[^>]*\btype="checkbox"[^>]*>/g);
  assert.equal(checkboxes?.length, 2);
  assert.ok(checkboxes?.every((checkbox) => !/\bchecked\b/.test(checkbox)));
  assert.match(markup, /Commit files \(0\)/);
  assert.match(markup, /<button\b[^>]*\btype="submit"[^>]*\bdisabled\b/);
});

test('a conflict with one side missing directs the editor user to Git', () => {
  const state = codeState();
  state.conflictPaths = ['sample.py'];
  state.activeFile = {
    path: 'sample.py', name: 'sample.py', language: 'python',
    content: 'edited content', headContent: 'base content', lastModified: '', modifiedBy: 'demo',
    modifiedAtMs: 1, sizeBytes: 14, hasConflict: false,
  };
  const markup = renderCode(state);
  assert.match(markup, /GridHelm cannot resolve this conflict\./);
  assert.match(markup, /<code>git status<\/code>/);
  assert.match(markup, /<textarea[^>]*readonly/i);
});
