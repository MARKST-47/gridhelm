import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  Copy,
  FileCode2,
  FilePlus2,
  Folder,
  FolderSync,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Laptop,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Save,
  Upload,
} from 'lucide-react';
import type { ClusterState, EditMode } from '../types/cluster';

interface CodePanelProps {
  state: ClusterState;
  drafts: Map<string, EditorDraft>;
  setDrafts: Dispatch<SetStateAction<Map<string, EditorDraft>>>;
  currentDir: string;
  inspectedSnapshotId: string | null;
  onClearInspectedSnapshot: () => void;
  onOpenFolder: (dirPath: string) => Promise<void>;
  onSelectFile: (path: string) => Promise<boolean | void>;
  onCreateFile: (path: string) => Promise<void>;
  onSaveFile: (
    path: string,
    content: string,
    expectedMtimeMs?: number,
    options?: { force?: boolean; sync?: boolean; expectedBranch?: string }
  ) => Promise<{ conflict?: boolean; serverContent?: string; savedMtimeMs?: number; syncPaused?: boolean }>;
  onAddFileNote: (path: string, text: string) => Promise<void>;
  onResolveConflict: (path: string, resolution: 'current' | 'incoming' | 'both') => Promise<void>;
  onSwitchBranch: (branch: string, create?: boolean) => Promise<void>;
  onSwitchMode: (mode: EditMode) => Promise<void>;
  onCommit: (message: string, paths: string[], expectedBranch: string) => Promise<boolean>;
  onPullIncoming: () => Promise<void>;
  onPush: () => Promise<void>;
  onCopyShareLink: (url: string) => void;
}

type CodeViewMode = 'editor' | 'diff' | 'merge';
export type EditorDraft = { branch: string; content: string; mtimeMs: number };

export async function readSyncText(file: Blob): Promise<string | null> {
  if (file.size > 2 * 1024 * 1024) return null;
  const bytes = await file.arrayBuffer();
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\x00-\x08\x0B\x0E-\x1F]/.test(text) ? null : text;
  } catch {
    return null;
  }
}

export async function getLocalFileHandle(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<FileSystemFileHandle | null> {
  const parts = path.split('/');
  const filename = parts.pop();
  if (!filename) return null;
  let directory = root;
  try {
    for (const part of parts) directory = await directory.getDirectoryHandle(part);
    return await directory.getFileHandle(filename);
  } catch {
    return null;
  }
}

export interface LocalEditorEdit {
  key: string;
  content: string;
  mtimeMs: number;
}

const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n');

export function computeDiffRows(headContent: string, draft: string) {
  const oldLines = normalizeNewlines(headContent).split('\n');
  const newLines = normalizeNewlines(draft).split('\n');
  return Array.from({ length: Math.max(oldLines.length, newLines.length) }, (_, index) => {
    const oldText = oldLines[index] ?? '';
    const newText = newLines[index] ?? '';
    return { lineNo: index + 1, oldText, newText, changed: oldText !== newText };
  });
}

export function nextLocalEditorEdit(
  current: LocalEditorEdit | null,
  key: string,
  content: string,
  serverContent: string,
  baseMtimeMs: number,
): LocalEditorEdit | null {
  if (normalizeNewlines(content) === normalizeNewlines(serverContent)) return null;
  return {
    key,
    content,
    mtimeMs: current?.key === key ? current.mtimeMs : baseMtimeMs,
  };
}

export function CodePanel({
  state,
  drafts,
  setDrafts,
  currentDir,
  inspectedSnapshotId,
  onClearInspectedSnapshot,
  onOpenFolder,
  onSelectFile,
  onCreateFile,
  onSaveFile,
  onAddFileNote,
  onResolveConflict,
  onSwitchBranch,
  onSwitchMode,
  onCommit,
  onPullIncoming,
  onPush,
  onCopyShareLink,
}: CodePanelProps) {
  const activeFile = state.activeFile;
  const dirtyPaths = useMemo(() => new Set(state.dirtyPaths), [state.dirtyPaths]);
  const conflictPaths = useMemo(() => new Set(state.conflictPaths), [state.conflictPaths]);
  const unsupportedConflict = Boolean(activeFile && conflictPaths.has(activeFile.path) && !activeFile.hasConflict);
  const rebase = activeFile?.rebaseConflict;
  const currentLabel = rebase ? 'Upstream / Rebase Base' : rebase === false ? 'Current Branch' : 'Left Version';
  const incomingLabel = rebase ? 'My Commit' : rebase === false ? 'Incoming Change' : 'Right Version';
  const draftKey = JSON.stringify([state.currentBranch, activeFile?.path]);
  const edit = drafts.get(draftKey);
  const committedDraft = edit?.content ?? normalizeNewlines(activeFile?.content ?? '');
  const [localEdit, setLocalEdit] = useState<LocalEditorEdit | null>(null);
  const activeLocalEdit = localEdit?.key === draftKey ? localEdit : null;
  const draft = activeLocalEdit ? activeLocalEdit.content : committedDraft;
  const draftSyncTimerRef = useRef<number | null>(null);
  const pendingDraftRef = useRef<{ key: string; content: string; baseContent: string; branch: string; mtimeMs: number } | null>(null);
  const [conflict, setConflict] = useState<{ key: string; content: string } | null>(null);
  const saveConflict = conflict?.key === draftKey ? conflict.content : null;

  const commitDraftToParent = (key: string, content: string, baseContent: string, branch: string, mtimeMs: number) => {
    setDrafts((current) => {
      const next = new Map(current);
      if (normalizeNewlines(content) === normalizeNewlines(baseContent)) next.delete(key);
      else next.set(key, { branch, content, mtimeMs: current.get(key)?.mtimeMs ?? mtimeMs });
      return next;
    });
  };

  const flushDraft = () => {
    const pending = pendingDraftRef.current;
    if (!pending) return;
    if (draftSyncTimerRef.current) {
      window.clearTimeout(draftSyncTimerRef.current);
      draftSyncTimerRef.current = null;
    }
    pendingDraftRef.current = null;
    commitDraftToParent(pending.key, pending.content, pending.baseContent, pending.branch, pending.mtimeMs);
  };

  useEffect(() => {
    return () => {
      if (draftSyncTimerRef.current) window.clearTimeout(draftSyncTimerRef.current);
    };
  }, []);

  const clearDraft = () => {
    if (draftSyncTimerRef.current) {
      window.clearTimeout(draftSyncTimerRef.current);
      draftSyncTimerRef.current = null;
    }
    pendingDraftRef.current = null;
    setLocalEdit((current) => (current?.key === draftKey ? null : current));
    setDrafts((current) => {
      if (!current.has(draftKey)) return current;
      const next = new Map(current);
      next.delete(draftKey);
      return next;
    });
  };

  const setDraft = (content: string) => {
    if (!activeFile) return;
    const baseMtimeMs = edit?.mtimeMs ?? activeLocalEdit?.mtimeMs ?? activeFile.modifiedAtMs;
    const nextEdit = nextLocalEditorEdit(activeLocalEdit, draftKey, content, activeFile.content, baseMtimeMs);
    if (!nextEdit) {
      clearDraft();
      return;
    }
    setLocalEdit(nextEdit);
    if (draftSyncTimerRef.current) window.clearTimeout(draftSyncTimerRef.current);
    pendingDraftRef.current = {
      key: draftKey,
      content: nextEdit.content,
      baseContent: activeFile.content,
      branch: state.currentBranch,
      mtimeMs: nextEdit.mtimeMs,
    };
    draftSyncTimerRef.current = window.setTimeout(flushDraft, 150);
  };
  const [viewMode, setViewMode] = useState<CodeViewMode>(
    activeFile?.hasConflict ? 'merge' : 'editor'
  );
  const [commitMsg, setCommitMsg] = useState('');
  const commitScope = JSON.stringify([state.connection.host, state.connection.worktreePath, state.currentBranch]);
  const [commitSelection, setCommitSelection] = useState<{ scope: string; paths: string[] } | null>(null);
  const [committing, setCommitting] = useState(false);
  const [fileNoteDraft, setFileNoteDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [showIncomingDiff, setShowIncomingDiff] = useState(false);
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [localFolder, setLocalFolder] = useState<{
    branch: string;
    handle: FileSystemDirectoryHandle;
    mtimes: Map<string, { local: number; remote: number }>;
  } | null>(null);
  const localFolderName = localFolder?.handle.name ?? null;
  const [localSyncStatus, setLocalSyncStatus] = useState<string | null>(null);

  const syncBusyRef = useRef(false);
  const currentSyncRef = useRef({ entries: state.entries, conflictPaths, onSaveFile });

  useEffect(() => {
    setCommitSelection(null);
  }, [commitScope]);

  useEffect(() => {
    setCommitSelection((selection) => {
      if (!selection) return selection;
      const remaining = selection.paths.filter((path) => dirtyPaths.has(path));
      return remaining.length === selection.paths.length ? selection : { ...selection, paths: remaining };
    });
  }, [dirtyPaths]);

  useEffect(() => {
    currentSyncRef.current = { entries: state.entries, conflictPaths, onSaveFile };
  }, [state.entries, conflictPaths, onSaveFile]);

  useEffect(() => {
    if (activeFile?.hasConflict) {
      setViewMode('merge');
    } else {
      setViewMode((current) => (current === 'merge' ? 'editor' : current));
    }
  }, [draftKey, activeFile?.hasConflict]);

  useEffect(() => {
    if (state.editMode !== 'local-sync' || !localFolder) return;
    if (localFolder.branch !== state.currentBranch) {
      setLocalFolder(null);
      setLocalSyncStatus('Branch changed. Choose the local folder again to resume syncing.');
      return;
    }
    const { handle: root, mtimes, branch } = localFolder;
    let stopped = false;

    const timer = window.setInterval(async () => {
      if (syncBusyRef.current || document.visibilityState === 'hidden') return;
      syncBusyRef.current = true;
      const { entries, conflictPaths, onSaveFile: save } = currentSyncRef.current;
      try {
        for (const entry of entries) {
          if (stopped) break;
          if (entry.isDir || conflictPaths.has(entry.path)) continue;
          const fh = await getLocalFileHandle(root, entry.path);
          if (stopped) break;
          if (!fh) continue;
          const diskFile = await fh.getFile();
          if (stopped) break;
          const prevMtime = mtimes.get(entry.path);
          if (!prevMtime) {
            mtimes.set(entry.path, { local: diskFile.lastModified, remote: entry.mtimeMs });
          } else if (diskFile.lastModified !== prevMtime.local) {
            const text = await readSyncText(diskFile);
            if (stopped) break;
            if (text === null) {
              mtimes.set(entry.path, { local: diskFile.lastModified, remote: prevMtime.remote });
              setLocalSyncStatus('Skipped: only UTF-8 text up to 2 MB can be synced (' + entry.path + ').');
              continue;
            }
            const result = await save(entry.path, text, prevMtime.remote, { sync: true, expectedBranch: branch });
            if (result.syncPaused) {
              if (!stopped) {
                setLocalFolder(null);
                setLocalSyncStatus('Branch changed. Choose the local folder again to resume syncing.');
              }
              break;
            }
            if (result.conflict || result.savedMtimeMs !== undefined) {
              mtimes.set(entry.path, { local: diskFile.lastModified, remote: result.savedMtimeMs ?? prevMtime.remote });
              if (!stopped) setLocalSyncStatus((result.conflict ? 'Remote file changed: ' : 'Synced ') + entry.path);
            }
          }
        }
      } catch {
        // Ignore transient directory scan error
      } finally {
        syncBusyRef.current = false;
      }
    }, 800);

    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [state.editMode, state.currentBranch, localFolder]);

  const handlePickLocalFolder = async () => {
    const picker = (window as unknown as { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    if (!picker) {
      setLocalSyncStatus('Your browser or embedded iframe blocks local folder access. Open GridHelm directly in Chrome/Edge on localhost.');
      return;
    }
    try {
      const handle = await picker();
      setLocalFolder({ branch: state.currentBranch, handle, mtimes: new Map() });
      setLocalSyncStatus(`Watching local folder "${handle.name}" every 800ms`);
    } catch {
      setLocalSyncStatus('Folder selection cancelled.');
    }
  };

  const isDirtyEditor = Boolean(activeFile && normalizeNewlines(draft) !== normalizeNewlines(activeFile.content));
  const hasUncommittedChanges = activeFile
    ? (activeFile.headUnavailable
      ? dirtyPaths.has(activeFile.path)
      : normalizeNewlines(activeFile.content) !== normalizeNewlines(activeFile.headContent))
    : false;
  const dirtyFilesCount = state.dirtyPaths.length;
  const selectedCommitPaths = useMemo(() => commitSelection?.scope === commitScope
    ? commitSelection.paths.filter((path) => dirtyPaths.has(path)) : [], [commitSelection, commitScope, dirtyPaths]);
  const commitFileChoices = useMemo(() => {
    const selectedCommitPathSet = new Set(selectedCommitPaths);
    return Array.from(dirtyPaths, (path) => (
      <label key={path} className="flex items-center gap-2 px-2 py-1.5 text-xs">
        <input
          type="checkbox"
          checked={selectedCommitPathSet.has(path)}
          onChange={(event) => {
            const checked = event.target.checked;
            setCommitSelection({ scope: commitScope, paths: checked
              ? [...selectedCommitPaths, path] : selectedCommitPaths.filter((selected) => selected !== path) });
          }}
        />
        <span className="font-mono break-all">{path}</span>
      </label>
    ));
  }, [commitScope, dirtyPaths, selectedCommitPaths]);

  const activePath = activeFile?.path;
  const fileRows = useMemo(() => state.entries.map((entry) => {
    if (entry.isDir) {
      return (
        <button
          key={entry.path}
          type="button"
          onClick={() => onOpenFolder(entry.path)}
          className="w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.04] cursor-pointer"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Folder className="w-3.5 h-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
            <span className="truncate font-mono">{entry.name}/</span>
          </span>
        </button>
      );
    }

    const selected = activePath === entry.path;
    const isDirty = dirtyPaths.has(entry.path);
    const isConflict = conflictPaths.has(entry.path);
    return (
      <button
        key={entry.path}
        type="button"
        onClick={() => onSelectFile(entry.path)}
        className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer ${
          selected
            ? 'bg-blue-600/10 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 font-medium'
            : 'text-slate-700 dark:text-slate-300 hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.04]'
        }`}
      >
        <span className="flex items-center gap-2 min-w-0">
          <FileCode2 className="w-3.5 h-3.5 shrink-0 opacity-75" />
          <span className="truncate font-mono">{entry.name}</span>
        </span>
        <span className="font-mono text-[11px] shrink-0">
          {isConflict ? (
            <span className="text-amber-600 dark:text-amber-400 font-semibold">!</span>
          ) : isDirty ? (
            <span className="text-blue-600 dark:text-blue-400 font-semibold">M</span>
          ) : null}
        </span>
      </button>
    );
  }), [state.entries, activePath, dirtyPaths, conflictPaths, onOpenFolder, onSelectFile]);

  const selfId = state.connection.user.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
  const concurrentViewer = activeFile
    ? state.team.find(
        (m) =>
          m.id !== selfId &&
          Date.now() - m.updatedAtMs < 120_000 &&
          m.currentPanel === 'code' &&
          m.viewingTarget === activeFile.path
      )
    : undefined;

  const inspectedSnapshot = inspectedSnapshotId
    ? state.snapshots.find((s) => s.id === inspectedSnapshotId) || null
    : null;

  const headContent = activeFile?.headContent;
  const headUnavailable = Boolean(activeFile?.headUnavailable);
  const diffRows = useMemo(() => {
    if (viewMode !== 'diff' || headContent === undefined || headUnavailable) return [];
    return computeDiffRows(headContent, draft);
  }, [viewMode, headContent, headUnavailable, draft]);

  const handleSave = async (force = false) => {
    if (!activeFile || !isDirtyEditor || saving || unsupportedConflict) return;
    flushDraft();
    setSaving(true);
    try {
      const expectedMtimeMs = edit?.mtimeMs ?? activeLocalEdit?.mtimeMs ?? activeFile.modifiedAtMs;
      const res = await onSaveFile(activeFile.path, draft, expectedMtimeMs, { force, expectedBranch: state.currentBranch });
      if (res.conflict && res.serverContent !== undefined) {
        setConflict({ key: draftKey, content: res.serverContent });
      } else if (res.savedMtimeMs !== undefined) {
        clearDraft();
        setConflict(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCommitSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commitMsg.trim() || !selectedCommitPaths.length || committing) return;
    setCommitting(true);
    try {
      if (await onCommit(commitMsg.trim(), selectedCommitPaths, state.currentBranch)) {
        setCommitMsg('');
        setCommitSelection(null);
      }
    } finally {
      setCommitting(false);
    }
  };

  const handleFileNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeFile || !fileNoteDraft.trim()) return;
    await onAddFileNote(activeFile.path, fileNoteDraft.trim());
    setFileNoteDraft('');
  };

  const handleCreateFileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFileName.trim()) return;
    const prefix = currentDir && currentDir !== '.' ? `${currentDir}/` : '';
    const fullRel = newFileName.includes('/') ? newFileName.trim() : `${prefix}${newFileName.trim()}`;
    await onCreateFile(fullRel);
    setNewFileName('');
    setCreatingFile(false);
  };

  const handleCreateBranchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBranchName.trim()) return;
    await onSwitchBranch(newBranchName.trim(), true);
    setNewBranchName('');
    setCreatingBranch(false);
  };

  const parentDir =
    currentDir && currentDir !== '.'
      ? currentDir.includes('/')
        ? currentDir.slice(0, currentDir.lastIndexOf('/'))
        : '.'
      : null;

  const linesCount = viewMode === 'editor' && activeFile ? draft.split('\n').length : 0;
  const lineNumbers = useMemo(() => Array.from({ length: linesCount }, (_, index) => index + 1).join('\n'), [linesCount]);

  return (
    <div className="space-y-4">
      {/* Inspected Reproducible Snapshot Banner */}
      {inspectedSnapshot && (
        <div className="glass-surface rounded-xl p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs">
              <span className="font-mono font-semibold text-blue-600 dark:text-blue-400">
                {inspectedSnapshot.id}
              </span>
              <span className="text-slate-500 dark:text-slate-400">
                {' '}· Frozen from commit {inspectedSnapshot.commitHash} ({inspectedSnapshot.branch}) · {inspectedSnapshot.patchSummary}
              </span>
            </div>
            <button
              type="button"
              onClick={onClearInspectedSnapshot}
              className="glass-btn px-2.5 py-1 text-xs cursor-pointer"
            >
              Close Snapshot
            </button>
          </div>
          <pre className="p-3 rounded-lg bg-slate-950 text-slate-100 font-mono text-xs overflow-x-auto border border-slate-800">
            {inspectedSnapshot.diffPreview}
          </pre>
        </div>
      )}

      {/* Incoming Changes Banner */}
      {state.incomingUpdate && (
        <div className="glass-surface rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-sm text-slate-800 dark:text-slate-100">
            <GitPullRequest className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
            <span>{state.incomingUpdate.summary}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowIncomingDiff((v) => !v)}
              className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
            >
              {showIncomingDiff ? 'Hide Commits' : 'Review Commits'}
            </button>
            <button
              type="button"
              onClick={onPullIncoming}
              className="glass-btn-primary px-3 py-1.5 text-xs cursor-pointer"
            >
              Pull {state.incomingUpdate.commitsCount} Commits
            </button>
          </div>
        </div>
      )}

      {showIncomingDiff && state.incomingUpdate && (
        <div className="glass-surface rounded-xl p-4 space-y-2">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
            Incoming commits on {state.incomingUpdate.branch}
          </div>
          <div className="space-y-1.5 font-mono text-xs">
            {state.incomingUpdate.commits.map((c) => (
              <div key={c.hash} className="text-slate-700 dark:text-slate-300">
                <span className="text-blue-600 dark:text-blue-400">{c.shortHash}</span> · {c.author}: {c.message} ({c.timestamp})
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Top Code Workspace Controls */}
      <div className="glass-surface rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center p-1 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
            <button
              type="button"
              onClick={() => onSwitchMode('browser')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-all duration-150 cursor-pointer whitespace-nowrap ${
                state.editMode === 'browser'
                  ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Edit in Browser
            </button>
            <button
              type="button"
              onClick={() => onSwitchMode('local-sync')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all duration-150 cursor-pointer whitespace-nowrap ${
                state.editMode === 'local-sync'
                  ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Laptop className="w-3.5 h-3.5" />
              <span>Local Sync</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900/[0.04] dark:bg-white/[0.04] border border-slate-900/[0.07] dark:border-white/[0.07]">
            <GitBranch className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
            <select
              aria-label="Select git branch"
              value={state.currentBranch}
              onChange={(e) => onSwitchBranch(e.target.value, false)}
              className="bg-transparent text-xs font-mono font-medium text-slate-800 dark:text-slate-200 focus:outline-none cursor-pointer"
            >
              {state.branches.map((b) => (
                <option key={b} value={b} className="dark:bg-[#131924]">
                  {b}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setCreatingBranch((v) => !v)}
              title="Create new branch"
              className="text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {creatingBranch && (
            <form onSubmit={handleCreateBranchSubmit} className="flex items-center gap-1.5">
              <input
                type="text"
                value={newBranchName}
                onChange={(e) => setNewBranchName(e.target.value)}
                placeholder="feat/new-branch"
                className="w-36 px-2.5 py-1 text-xs font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
              />
              <button type="submit" className="glass-btn px-2.5 py-1 text-xs cursor-pointer">
                Create
              </button>
            </form>
          )}

          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {dirtyFilesCount} modified · {state.connection.lastSyncMs} ms
          </span>
        </div>

        <form onSubmit={handleCommitSubmit} className="flex flex-wrap items-center gap-2">
          <details className="relative">
            <summary className="glass-btn px-3 py-1.5 text-xs cursor-pointer">
              Commit files ({selectedCommitPaths.length})
            </summary>
            <fieldset className="absolute right-0 z-20 mt-1 w-64 max-h-64 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#1D2535] p-2 shadow-md" disabled={committing}>
              <legend className="sr-only">Choose files to commit</legend>
              {commitFileChoices}
              {dirtyPaths.size === 0 && <p className="px-2 py-1.5 text-xs">No changed files</p>}
            </fieldset>
          </details>
          <input
            type="text"
            value={commitMsg}
            disabled={committing}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder="Commit message..."
            className="w-48 sm:w-56 px-3 py-1.5 text-xs rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
          <button
            type="submit"
            disabled={!commitMsg.trim() || !selectedCommitPaths.length || committing}
            className="glass-btn px-3 py-1.5 text-xs cursor-pointer disabled:opacity-45"
          >
            <GitCommitHorizontal className="w-3.5 h-3.5" />
            <span>Commit</span>
          </button>
          <button
            type="button"
            onClick={onPullIncoming}
            className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
          >
            <GitPullRequest className="w-3.5 h-3.5" />
            <span>Pull</span>
          </button>
          <button
            type="button"
            onClick={onPush}
            className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Push</span>
          </button>
        </form>
      </div>

      {/* Main Split: Lazy Folder Explorer + Editor/Diff */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        <div className="lg:col-span-3 glass-surface rounded-xl p-3 flex flex-col justify-between">
          <div className="space-y-1">
            <div className="px-2 py-1 text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-between gap-2">
              <span className="truncate font-mono">
                {currentDir === '.' ? '/' : `/${currentDir}`}
              </span>
              <button
                type="button"
                onClick={() => setCreatingFile((v) => !v)}
                className="glass-btn px-2 py-1 text-[11px] cursor-pointer shrink-0"
                title="Create new file"
              >
                <FilePlus2 className="w-3 h-3" />
                <span>New</span>
              </button>
            </div>

            {creatingFile && (
              <form onSubmit={handleCreateFileSubmit} className="p-1.5 flex gap-1.5">
                <input
                  type="text"
                  value={newFileName}
                  onChange={(e) => setNewFileName(e.target.value)}
                  placeholder="script.py"
                  className="flex-1 min-w-0 px-2.5 py-1 text-xs font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                />
                <button type="submit" className="glass-btn-primary px-2.5 py-1 text-xs cursor-pointer">
                  Add
                </button>
              </form>
            )}

            {parentDir !== null && (
              <button
                type="button"
                onClick={() => onOpenFolder(parentDir)}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.04] cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
                <span className="font-mono">..</span>
              </button>
            )}

            {fileRows}

            {state.entries.length === 0 && (
              <p className="px-2 py-4 text-xs text-slate-400 dark:text-slate-500">
                Folder is empty. Click New to create a file.
              </p>
            )}
          </div>

          <div className="mt-5 pt-3 border-t border-slate-900/[0.07] dark:border-white/[0.07] space-y-2">
            <span className="px-1 text-xs font-semibold text-slate-500 dark:text-slate-400">
              Recent Commits
            </span>
            <div className="space-y-2">
              {state.commits.slice(0, 4).map((c) => (
                <div key={c.hash} className="px-1 text-xs">
                  <div className="text-slate-800 dark:text-slate-200 truncate font-medium">
                    {c.message}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                    {c.shortHash} · {c.author} · {c.timestamp}
                  </div>
                </div>
              ))}
              {state.commits.length === 0 && (
                <div className="px-1 text-[11px] text-slate-400 dark:text-slate-500">
                  No commits on this branch yet.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Code Editor / Side-by-Side Diff / Visual Merge */}
        <div className="lg:col-span-9 glass-surface rounded-xl overflow-hidden flex flex-col">
          {activeFile ? (
            <>
              <div className="px-4 py-2.5 border-b border-slate-900/[0.07] dark:border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 text-xs">
                  <span className="font-mono font-semibold text-slate-900 dark:text-white">
                    {activeFile.path}
                  </span>
                  <span className="text-slate-400 dark:text-slate-500 tabular-nums">
                    {activeFile.sizeBytes} B · {activeFile.lastModified}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center p-0.5 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
                    <button
                      type="button"
                      onClick={() => setViewMode('editor')}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                        viewMode === 'editor'
                          ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Editor
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('diff')}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                        viewMode === 'diff'
                          ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Side-by-Side Diff
                    </button>
                    {activeFile.hasConflict && (
                      <button
                        type="button"
                        onClick={() => setViewMode('merge')}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                          viewMode === 'merge'
                            ? 'bg-amber-500 text-white shadow-xs'
                            : 'text-amber-600 dark:text-amber-400'
                        }`}
                      >
                        Visual Merge
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => onCopyShareLink(`?panel=code&file=${encodeURIComponent(activeFile.path)}`)}
                    className="glass-btn px-2.5 py-1.5 text-xs cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Share</span>
                  </button>

                  {state.editMode === 'browser' ? (
                    <button
                      type="button"
                      onClick={() => handleSave(false)}
                      disabled={!isDirtyEditor || saving || unsupportedConflict}
                      className="glass-btn-primary px-3 py-1.5 text-xs cursor-pointer disabled:opacity-45"
                    >
                      <Save className="w-3.5 h-3.5" />
                      <span>{unsupportedConflict ? 'Resolve in Git' : saving ? 'Saving...' : isDirtyEditor ? 'Save' : 'Saved'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handlePickLocalFolder}
                      className="glass-btn-primary px-3 py-1.5 text-xs cursor-pointer"
                    >
                      <FolderSync className="w-3.5 h-3.5" />
                      <span>{localFolderName ? `Watching ${localFolderName}` : 'Select Local Folder'}</span>
                    </button>
                  )}
                </div>
              </div>

              {unsupportedConflict && (
                <p role="alert" className="px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 text-xs text-amber-800 dark:text-amber-200">
                  GridHelm cannot resolve this conflict. Run <code>git status</code> in a terminal, resolve it there, then refresh GridHelm.
                </p>
              )}

              {concurrentViewer && (
                <div className="px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Edit safety notice: {concurrentViewer.name} also has {activeFile.path} open right now.
                  </span>
                </div>
              )}

              {saveConflict !== null && (
                <div className="px-4 py-2.5 bg-red-500/10 border-b border-red-500/20 flex flex-wrap items-center justify-between gap-2 text-xs text-red-800 dark:text-red-200">
                  <span>Conflict detected: {activeFile.path} changed on disk since you opened it.</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        if (await onSelectFile(activeFile.path)) {
                          clearDraft();
                          setConflict(null);
                        }
                      }}
                      className="glass-btn px-2.5 py-1 text-xs cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Reload Server</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSave(true)}
                      className="glass-btn-danger px-2.5 py-1 text-xs cursor-pointer"
                    >
                      Overwrite Server
                    </button>
                  </div>
                </div>
              )}

              {state.editMode === 'local-sync' && (
                <div className="px-4 py-2 bg-blue-500/[0.07] border-b border-blue-500/15 flex flex-wrap items-center justify-between gap-2 text-xs text-blue-800 dark:text-blue-200">
                  <span>
                    {localSyncStatus ||
                      'Select a local folder to sync changes to files listed here.'}
                  </span>
                </div>
              )}

              {viewMode === 'editor' && (
                <div className="flex flex-1 min-h-[380px] max-h-[500px] overflow-auto bg-white/50 dark:bg-[#0B0F17]/60 font-mono text-xs leading-6">
                  <div aria-hidden="true" className="py-3 px-3 text-right select-none whitespace-pre text-slate-400 dark:text-slate-600 border-r border-slate-900/[0.06] dark:border-white/[0.06] tabular-nums">
                    {lineNumbers}
                  </div>
                  <textarea
                    aria-label={`Code editor for ${activeFile.path}`}
                    value={draft}
                    readOnly={saving || unsupportedConflict}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={flushDraft}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault();
                        flushDraft();
                        if (isDirtyEditor) handleSave(false);
                      }
                    }}
                    spellCheck={false}
                    className="flex-1 p-3 bg-transparent text-slate-900 dark:text-slate-100 resize-none focus:outline-none leading-6 font-mono min-w-0"
                  />
                </div>
              )}

              {viewMode === 'diff' && (
                <div className="flex-1 min-h-[380px] max-h-[500px] overflow-auto font-mono text-xs">
                  <div className="grid grid-cols-2 border-b border-slate-900/[0.07] dark:border-white/[0.07] bg-slate-900/[0.03] dark:bg-white/[0.03] text-[11px] font-sans font-medium text-slate-500 dark:text-slate-400">
                    <div className="px-4 py-2 border-r border-slate-900/[0.07] dark:border-white/[0.07]">
                      HEAD ({state.commits[0]?.shortHash || 'HEAD'})
                    </div>
                    <div className="px-4 py-2">
                      Working Tree ({hasUncommittedChanges || isDirtyEditor ? 'Modified' : headUnavailable ? 'Diff Unavailable' : 'Clean'})
                    </div>
                  </div>
                  {headUnavailable ? (
                    <div className="p-6 text-center text-xs font-sans text-slate-500 dark:text-slate-400">
                      HEAD revision exceeds 2 MB. Diff comparison is unavailable in the browser.
                    </div>
                  ) : diffRows.map((row) => (
                    <div
                      key={row.lineNo}
                      className={`grid grid-cols-2 border-b border-slate-900/[0.03] dark:border-white/[0.03] ${
                        row.changed ? 'bg-blue-500/[0.04]' : ''
                      }`}
                    >
                      <div
                        className={`px-3 py-0.5 flex gap-3 border-r border-slate-900/[0.07] dark:border-white/[0.07] overflow-x-auto ${
                          row.changed ? 'bg-red-500/[0.08] text-red-900 dark:text-red-200' : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        <span className="w-6 shrink-0 text-right opacity-50 tabular-nums">{row.lineNo}</span>
                        <span className="whitespace-pre">{row.oldText}</span>
                      </div>
                      <div
                        className={`px-3 py-0.5 flex gap-3 overflow-x-auto ${
                          row.changed ? 'bg-emerald-500/[0.08] text-emerald-900 dark:text-emerald-200' : 'text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <span className="w-6 shrink-0 text-right opacity-50 tabular-nums">{row.lineNo}</span>
                        <span className="whitespace-pre">{row.newText}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {viewMode === 'merge' && activeFile.hasConflict && (
                <div className="p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                        Visual Merge Resolver · {activeFile.path}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {activeFile.rebaseConflict
                          ? 'Pull paused while replaying your local commit. Choose which version to keep.'
                          : 'Choose which version of this conflict to keep.'}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onResolveConflict(activeFile.path, 'current')}
                        className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
                      >
                        {rebase ? 'Keep Upstream' : rebase === false ? 'Accept Current' : 'Keep Left'}
                      </button>
                      <button
                        type="button"
                        onClick={() => onResolveConflict(activeFile.path, 'incoming')}
                        className="glass-btn-primary px-3 py-1.5 text-xs cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>{rebase ? 'Keep My Commit' : rebase === false ? 'Accept Incoming' : 'Keep Right'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onResolveConflict(activeFile.path, 'both')}
                        className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
                      >
                        Accept Both
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 font-mono text-xs">
                    <div className="rounded-xl border border-slate-900/[0.08] dark:border-white/[0.08] overflow-hidden">
                      <div className="px-3 py-2 bg-slate-900/[0.04] dark:bg-white/[0.04] font-sans text-xs font-medium text-slate-700 dark:text-slate-200">
                        {currentLabel}
                      </div>
                      <pre className="p-3 overflow-x-auto text-slate-800 dark:text-slate-200 leading-relaxed max-h-[340px]">
                        {activeFile.content}
                      </pre>
                    </div>
                    <div className="rounded-xl border border-blue-500/25 overflow-hidden">
                      <div className="px-3 py-2 bg-blue-500/10 font-sans text-xs font-medium text-blue-800 dark:text-blue-200">
                        {incomingLabel}
                      </div>
                      <pre className="p-3 overflow-x-auto text-slate-800 dark:text-slate-200 leading-relaxed max-h-[340px]">
                        {activeFile.incomingContent}
                      </pre>
                    </div>
                  </div>
                </div>
              )}

              <div className="px-4 py-3 border-t border-slate-900/[0.07] dark:border-white/[0.07] space-y-2.5 bg-slate-900/[0.015] dark:bg-white/[0.015]">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    File Notes ({activeFile.notes?.length || 0})
                  </span>
                  <span className="text-[11px] text-slate-400 dark:text-slate-500">Stored in .hub/</span>
                </div>
                <form onSubmit={handleFileNoteSubmit} className="flex gap-2">
                  <input
                    type="text"
                    value={fileNoteDraft}
                    onChange={(e) => setFileNoteDraft(e.target.value)}
                    placeholder={`Leave a note on ${activeFile.name}...`}
                    className="flex-1 px-3 py-1.5 text-xs rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                  />
                  <button
                    type="submit"
                    disabled={!fileNoteDraft.trim()}
                    className="glass-btn px-3 py-1.5 text-xs cursor-pointer disabled:opacity-45"
                  >
                    <MessageSquarePlus className="w-3.5 h-3.5" />
                    <span>Add Note</span>
                  </button>
                </form>
                {activeFile.notes && activeFile.notes.length > 0 && (
                  <div className="space-y-1.5">
                    {activeFile.notes.map((n) => (
                      <div key={n.id} className="text-xs text-slate-700 dark:text-slate-300">
                        <span className="font-semibold text-slate-900 dark:text-white">{n.author}</span>{' '}
                        <span className="text-[11px] text-slate-400">({n.timestamp}):</span> {n.text}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 min-h-[380px] flex flex-col items-center justify-center p-8 text-center space-y-2">
              <FileCode2 className="w-7 h-7 text-slate-400" />
              <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
                Select a file to edit or inspect diffs
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm">
                Choose any file from the worktree explorer on the left, or click New to create a Python training script.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
