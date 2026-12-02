import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readActionResponse } from '../src/App';
import { CodePanel, getLocalFileHandle, readSyncText } from '../src/components/CodePanel';
import { AgentModal } from '../src/components/AgentModal';
import type { ClusterState } from '../src/types/cluster';

test('Windows agent upload uses the connection port and jump host', () => {
  const markup = renderToStaticMarkup(createElement(AgentModal, {
    open: true, host: 'win.example', user: 'user', windowsWorkspace: true,
    sshPort: 2222, jumpHost: 'gateway.example', onClose() {},
  }));
  assert.match(markup, /scp -P 2222 -J gateway\.example cluster_agent\.py user@win\.example:cluster_agent\.py/);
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
