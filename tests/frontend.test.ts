import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { draftWorkspaceKey, readActionResponse } from '../src/App';
import { CodePanel, computeDiffRows, getLocalFileHandle, nextLocalEditorEdit, readSyncText } from '../src/components/CodePanel';
import { AgentModal } from '../src/components/AgentModal';
import { JobsPanel } from '../src/components/JobsPanel';
import { ResultsPanel } from '../src/components/ResultsPanel';
import { isSafeHttpUrl } from '../src/components/Sidebar';
import type { ClusterState, ExperimentRun } from '../src/types/cluster';

test('agent upload commands preserve the selected platform, port, and jump host', () => {
  for (const windowsWorkspace of [false, true]) {
    for (const sshPort of [22, 2222, 65000]) {
      for (const jumpHost of [undefined, 'gateway.example', 'user@gateway.example']) {
        const markup = renderToStaticMarkup(createElement(AgentModal, {
          host: 'server.example', user: 'user', windowsWorkspace, sshPort, jumpHost, onClose() {},
        }));
        const jump = jumpHost ? ` -J ${jumpHost}` : '';
        const destination = windowsWorkspace ? 'cluster_agent.py' : 'bin/cluster_agent.py';
        assert.ok(markup.includes(`scp${sshPort === 22 ? '' : ` -P ${sshPort}`}${jump} cluster_agent.py user@server.example:${destination}`));
        assert.equal(markup.includes(`ssh${sshPort === 22 ? '' : ` -p ${sshPort}`}${jump} user@server.example`), !windowsWorkspace);
      }
    }
  }
});

test('agent upload commands shell-quote untrusted characters and Sidebar blocks non-HTTP MLflow URLs', () => {
  const markup = renderToStaticMarkup(createElement(AgentModal, {
    host: 'host;rm -rf /', user: 'alice', jumpHost: '$(whoami)', onClose() {},
  }));
  assert.ok(markup.includes("&#x27;$(whoami)&#x27;"));
  assert.ok(markup.includes("&#x27;alice@host;rm -rf /&#x27;"));
  assert.equal(isSafeHttpUrl('http://127.0.0.1:5000'), true);
  assert.equal(isSafeHttpUrl('https://mlflow.internal:8443'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpUrl(''), false);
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
  for (let depth = 1; depth <= 16; depth++) {
    let nested = folder({ 'example.py': nestedFile });
    for (let index = depth - 1; index >= 0; index--) {
      nested = folder({ 'example.py': rootFile }, { ['level-' + index]: nested });
    }
    const parents = Array.from({ length: depth }, (_, index) => `level-${index}`).join('/');
    assert.equal(await getLocalFileHandle(nested, `${parents}/example.py`), nestedFile);
    assert.equal(await getLocalFileHandle(nested, `${parents}/absent/example.py`), null);
  }
});

test('a failed HTTP response cannot be displayed as a successful job action', async () => {
  for (const status of [400, 401, 403, 404, 409, 413, 429, 500, 502, 503]) {
    const error = 'Job could not be cancelled';
    const response = Response.json({ ok: true, error }, { status });
    assert.deepEqual(await readActionResponse(response), { ok: false, status, error });
  }
});

test('Local Sync accepts lossless UTF-8 and skips binary files', async () => {
  assert.equal(await readSyncText(new Blob(['\uFEFF  café\r\n'])), '\uFEFF  café\r\n');
  assert.equal(await readSyncText(new Blob([Uint8Array.of(137, 80, 78, 71)])), null);
  assert.equal(await readSyncText(new Blob(['text\0binary'])), null);
  assert.equal(await readSyncText(new Blob(['a'.repeat(2 * 1024 * 1024 + 1)])), null);
  for (const ending of ['\n', '\r\n', '\r']) {
    for (const initial of ['', '\uFEFF']) {
      const text = `${initial}  café${ending}\t測試${ending}🙂`;
      assert.equal(await readSyncText(new Blob([text])), text);
    }
  }
  for (let byte = 0; byte < 32; byte++) {
    if ([9, 10, 12, 13].includes(byte)) continue;
    assert.equal(await readSyncText(new Blob([Uint8Array.of(65, byte, 66)])), null, `byte ${byte}`);
  }
});

test('resubmission preserves the returned job ID and warning', async () => {
  for (const warning of [undefined, 'History update has not arrived']) {
    const job = { id: '352' };
    const result = await readActionResponse(Response.json({ ok: true, job, warning }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.job, job);
    assert.equal(result.warning, warning);
  }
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
  const keys = new Set<string>();
  for (const host of ['host-a', 'host-b']) {
    for (const user of ['user-a', 'user-b']) {
      for (const sshPort of [22, 2222]) {
        for (const jumpHost of [undefined, 'gateway.example']) {
          for (const worktreePath of ['/project:a', '/project b']) {
            const key = draftWorkspaceKey({ ...connection, host, user, sshPort, jumpHost, worktreePath });
            assert.ok(!keys.has(key));
            keys.add(key);
          }
        }
      }
    }
  }
  assert.equal(keys.size, 32);
});

test('results compare measured values and leave unavailable metrics blank', () => {
  const noop = () => {};
  const run = (id: string, value: number, throughput: number, measured: boolean): ExperimentRun => ({
    id, jobId: id, name: id, user: 'tester', snapshotId: 'snapshot', status: 'FINISHED', startedAt: '', duration: '00:01',
    isBest: false, params: {}, metrics: { valLoss: value, trainLoss: value, perplexity: value, tokensPerSec: throughput },
    series: measured ? [{ step: 1, trainLoss: value, valLoss: value, lr: 0.001, throughput }] : [], notes: [], artifacts: [],
  });
  for (const lower of [0.125, 1.25, 4.5]) {
    for (const otherMeasured of [false, true]) {
      for (const throughput of [0, 12, 300]) {
        const state = codeState();
        state.runs = [run('run-a', lower, throughput, true), run('run-b', lower + 2, 20, otherMeasured)];
        const markup = renderToStaticMarkup(createElement(ResultsPanel, {
          state, selectedRunId: 'run-a', onSelectRun: noop, onToggleBest: async () => {}, onAddNote: async () => true,
          onToggleMlflowTunnel: noop, onJumpToJob: noop, onJumpToSnapshot: noop, onCopyShareLink: noop,
        }));
        const row = (label: string) => {
          const text = markup.match(/<tr>[^]*?<\/tr>/g)?.find((entry) => entry.includes(`>${label}</td>`));
          assert.ok(text, label);
          return Array.from(text.matchAll(/<td class="([^"]*)">([^<]*)<\/td>/g), ([, style, value]) => ({ style, value })).slice(1);
        };
        for (const [label, digits] of [['Train Loss', 3], ['Perplexity', 2]] as const) {
          const [first, second] = row(label);
          assert.equal(first.value, lower.toFixed(digits));
          assert.equal(second.value, otherMeasured ? (lower + 2).toFixed(digits) : '—');
          assert.equal(first.style.includes('text-emerald'), otherMeasured);
          assert.equal(second.style.includes('text-emerald'), false);
        }
        const [first, second] = row('Throughput');
        assert.equal(first.value, throughput ? throughput.toLocaleString() + ' tok/s' : '—');
        assert.equal(second.value, otherMeasured ? '20 tok/s' : '—');
        assert.equal(first.style.includes('text-emerald'), otherMeasured && throughput > 20);
        assert.equal(second.style.includes('text-emerald'), otherMeasured && throughput < 20);
      }
    }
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
    state, selectedJobId: '123', onSelectJob: noop, onCancelJob: asyncNoop,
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
  for (const size of [0, 1, 2, 16, 50]) {
    const state = codeState();
    const paths = Array.from({ length: size }, (_, index) => `nested/file-${index}.py`);
    state.dirtyPaths = [...paths, ...paths.slice(0, 2)];
    const markup = renderCode(state);
    const checkboxes = markup.match(/<input\b[^>]*\btype="checkbox"[^>]*>/g) ?? [];
    assert.equal(checkboxes.length, size);
    assert.ok(checkboxes.every((checkbox) => !/\bchecked\b/.test(checkbox)));
    assert.match(markup, /Commit files \(0\)/);
    assert.match(markup, /<button\b[^>]*\btype="submit"[^>]*\bdisabled\b/);
  }
});

test('a conflict with one side missing directs the editor user to Git', () => {
  const state = codeState();
  state.conflictPaths = ['sample.py'];
  state.activeFile = {
    path: 'sample.py', name: 'sample.py', language: 'python',
    content: 'edited content\nsecond line\n', headContent: 'base content', lastModified: '', modifiedBy: 'demo',
    modifiedAtMs: 1, sizeBytes: 14, hasConflict: false,
  };
  const markup = renderCode(state);
  assert.match(markup, /GridHelm cannot resolve this conflict\./);
  assert.match(markup, /<code>git status<\/code>/);
  assert.match(markup, /<textarea[^>]*readonly/i);
  assert.match(markup, /aria-hidden="true"[^>]*whitespace-pre[^>]*>1\n2\n3<\/div>/);
});

test('undoing an editor change clears local draft (including CRLF files) so external updates are not overwritten', () => {
  const key = JSON.stringify(['main', 'train.py']);
  const originalCrlf = 'print("v1")\r\nprint("line2")\r\n';
  const originalLf = 'print("v1")\nprint("line2")\n';
  const originalMtime = 1000;

  // User edits file (textarea emits LF)
  const edited = nextLocalEditorEdit(null, key, 'print("v1-edit")\nprint("line2")\n', originalCrlf, originalMtime);
  assert.deepEqual(edited, { key, content: 'print("v1-edit")\nprint("line2")\n', mtimeMs: originalMtime });

  // User undoes edit back to original LF while server file is CRLF -> local edit must be cleared
  const undone = nextLocalEditorEdit(edited, key, originalLf, originalCrlf, originalMtime);
  assert.equal(undone, null);

  // Teammate updates file on disk (new content + new mtimeMs)
  const externalContent = 'print("teammate-v2")\r\n';
  const externalMtime = 2000;
  const displayed = undone !== null ? (undone as { content: string }).content : externalContent;
  assert.equal(displayed, externalContent);

  // If user instead keeps editing after an external refresh, mtimeMs stays pinned to originalMtime
  // so Save triggers a 409 conflict instead of silently overwriting teammate-v2
  const continued = nextLocalEditorEdit(edited, key, 'print("v1-edit-2")\n', externalContent, externalMtime);
  assert.deepEqual(continued, { key, content: 'print("v1-edit-2")\n', mtimeMs: originalMtime });

  // Diff comparison normalizes CRLF HEAD against LF textarea drafts
  const cleanRows = computeDiffRows(originalCrlf, originalLf);
  assert.equal(cleanRows.filter((row) => row.changed).length, 0);
  const editedRows = computeDiffRows(originalCrlf, 'print("v1-edit")\nprint("line2")\n');
  assert.deepEqual(editedRows.filter((row) => row.changed).map((row) => row.lineNo), [1]);
});
