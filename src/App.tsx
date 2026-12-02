import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { EditorDraft } from './components/CodePanel';
import { AnimatePresence, motion } from 'motion/react';
import type { ClusterState, EditMode, GitPushTarget, PanelId, SlurmJob } from './types/cluster';
import { LoginScreen } from './components/LoginScreen';
import { TopBar } from './components/TopBar';
import { Sidebar } from './components/Sidebar';
import { SubmitJobModal } from './components/SubmitJobModal';

const CodePanel = lazy(() => import('./components/CodePanel').then(({ CodePanel }) => ({ default: CodePanel })));
const JobsPanel = lazy(() => import('./components/JobsPanel').then(({ JobsPanel }) => ({ default: JobsPanel })));
const ResultsPanel = lazy(() => import('./components/ResultsPanel').then(({ ResultsPanel }) => ({ default: ResultsPanel })));
const TeamPanel = lazy(() => import('./components/TeamPanel').then(({ TeamPanel }) => ({ default: TeamPanel })));
const AgentModal = lazy(() => import('./components/AgentModal').then(({ AgentModal }) => ({ default: AgentModal })));

interface ActionResult {
  ok: boolean;
  status: number;
  error?: string;
  output?: string;
  warning?: string;
  state?: ClusterState;
  currentDir?: string;
  conflict?: boolean;
  serverContent?: string;
  savedMtimeMs?: number;
  syncPaused?: boolean;
  target?: GitPushTarget;
  job?: { id: string; snapshotId?: string };
}

export async function readActionResponse(response: Response): Promise<ActionResult> {
  const data: Partial<ActionResult> | null = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, status: response.status, error: 'The workspace returned an invalid response.' };
  }
  return { ...data, ok: response.ok && data.ok === true, status: response.status };
}

export default function App() {
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [state, setState] = useState<ClusterState | null>(null);
  const [drafts, setDrafts] = useState(() => new Map<string, EditorDraft>());
  const [activePanel, setActivePanel] = useState<PanelId>('code');
  const [currentDir, setCurrentDir] = useState<string>('.');
  const [inspectedSnapshotId, setInspectedSnapshotId] = useState<string | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string>('');
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [submitModalOpen, setSubmitModalOpen] = useState(false);
  const [cloneSourceJob, setCloneSourceJob] = useState<SlurmJob | null>(null);
  const [agentModalOpen, setAgentModalOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.classList.contains('dark') ? 'dark' : 'light'
  );

  const prevJobStatesRef = useRef<Map<string, string>>(new Map());
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!drafts.size) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [drafts.size]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const panel = params.get('panel');
    const job = params.get('job');
    const run = params.get('run');
    if (panel === 'code' || panel === 'jobs' || panel === 'results' || panel === 'team') {
      setActivePanel(panel);
    }
    if (job) setSelectedJobId(job);
    if (run) setSelectedRunId(run);
  }, []);

  const handleStateUpdate = useCallback(
    (next: ClusterState) => {
      for (const job of next.jobs) {
        const prev = prevJobStatesRef.current.get(job.id);
        if (prev && prev !== job.state && ['RUNNING', 'COMPLETED', 'FAILED'].includes(job.state)) {
          const msg = `Job #${job.id} (${job.name}) ${job.state === 'RUNNING' ? 'started' : job.state.toLowerCase()}`;
          showToast(msg);
          if (notificationsEnabled && 'Notification' in window && Notification.permission === 'granted') {
            new Notification('GridHelm', { body: msg });
          }
        }
        if (job.state !== 'UNKNOWN') prevJobStatesRef.current.set(job.id, job.state);
      }
      setState(next);
    },
    [notificationsEnabled, showToast]
  );

  useEffect(() => {
    if (!authToken) return;
    const controller = new AbortController();

    async function connectStream() {
      while (!controller.signal.aborted) {
        try {
          const res = await fetch('/api/cluster/events', {
            headers: { Authorization: `Bearer ${authToken}` },
            signal: controller.signal,
          });
          if (res.status === 401) {
            setAuthToken(null);
            setState(null);
            return;
          }
          if (!res.ok || !res.body) throw new Error('Workspace event stream unavailable');
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let latest: ClusterState | undefined;

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() ?? '';
            for (const frame of frames) {
              const line = frame
                .split('\n')
                .find((l) => l.startsWith('data: '));
              if (!line) continue;
              try {
                const patch = JSON.parse(line.slice(6)) as Partial<ClusterState>;
                latest = (latest ? { ...latest, ...patch } : patch) as ClusterState;
                handleStateUpdate(latest);
              } catch {}
            }
          }
        } catch {
          // Retry interrupted connections while this session is active.
        }
        if (!controller.signal.aborted) await new Promise((resolve) => window.setTimeout(resolve, 1500));
      }
    }

    connectStream();
    return () => {
      controller.abort();
    };
  }, [authToken, handleStateUpdate]);

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    document.documentElement.classList.toggle('dark', next === 'dark');
    try {
      localStorage.setItem('gridhelm-theme', next);
    } catch {}
  };

  const postAction = useCallback(
    async (url: string, body?: Record<string, unknown>): Promise<ActionResult> => {
      if (!authToken) return { ok: false, status: 401, error: 'Not authenticated' };
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        if (res.status === 401) {
          setAuthToken(null);
          setState(null);
          return { ok: false, status: 401, error: 'Session expired' };
        }
        const result = await readActionResponse(res);
        if (result.state) setState(result.state);
        return result;
      } catch {
        return { ok: false, status: 0, error: 'Could not reach the workspace.' };
      }
    },
    [authToken]
  );

  const updatePresence = useCallback(
    async (panel: PanelId, target: string) => {
      if (!authToken) return;
      try {
        await fetch('/api/cluster/presence', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ panel, target }),
        });
      } catch {}
    },
    [authToken]
  );

  useEffect(() => {
    if (!authToken) return;
    const params = new URLSearchParams(window.location.search);
    const file = params.get('file');
    if (params.get('panel') === 'code' && file) {
      void postAction('/api/cluster/files/open', { path: file }).then((result) => {
        if (!result.ok) showToast(result.error || 'Could not open the shared file.');
      }).catch(() => showToast('Could not open the shared file.'));
    } else if (params.get('panel') === 'jobs' && params.get('job')) {
      void updatePresence('jobs', 'Job #' + params.get('job'));
    } else if (params.get('panel') === 'results' && params.get('run')) {
      void updatePresence('results', params.get('run')!);
    }
  }, [authToken, postAction, showToast, updatePresence]);

  const handleSelectPanel = (panel: PanelId) => {
    setActivePanel(panel);
    const target =
      panel === 'code'
        ? state?.activeFile?.path || 'Workspace root'
        : panel === 'jobs'
        ? selectedJobId
          ? `Job #${selectedJobId}`
          : 'Jobs queue'
        : panel === 'results'
        ? selectedRunId || 'Results'
        : 'Team overview';
    updatePresence(panel, target);
  };

  const handleDisconnect = async () => {
    if (drafts.size && !window.confirm('Discard unsaved drafts and disconnect?')) return;
    if (authToken) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => {});
    }
    prevJobStatesRef.current.clear();
    setAuthToken(null);
    setState(null);
    setDrafts(new Map());
    setCurrentDir('.');
    setSelectedJobId('');
    setSelectedRunId('');
    setInspectedSnapshotId(null);
  };

  const handleCopyShareLink = async (query: string) => {
    const fullUrl = `${window.location.origin}${window.location.pathname}${query}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      showToast('Shareable deep link copied to clipboard');
    } catch {
      showToast(`Share link ready: ${query}`);
    }
  };

  const handleToggleNotifications = async () => {
    if (!notificationsEnabled && 'Notification' in window) {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        setNotificationsEnabled(true);
        showToast('Browser job notifications enabled');
        return;
      }
    }
    setNotificationsEnabled((v) => !v);
    showToast(!notificationsEnabled ? 'In-app job alerts enabled' : 'Job alerts muted');
  };

  const handleJumpToSnapshot = async (snapshotId: string) => {
    setInspectedSnapshotId(snapshotId);
    setActivePanel('code');
    showToast(`Inspecting frozen code snapshot ${snapshotId}`);
  };

  if (!authToken || !state) {
    return (
      <LoginScreen
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(token, initialState) => {
          prevJobStatesRef.current.clear();
          setDrafts(new Map());
          setAuthToken(token);
          setState(initialState);
          setCurrentDir('.');
          setSelectedJobId(initialState.jobs[0]?.id || '');
          setSelectedRunId(initialState.runs[0]?.id || '');
        }}
      />
    );
  }

  const pyScripts = state.entries
    .filter((e) => !e.isDir && e.name.endsWith('.py'))
    .map((e) => e.path);

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F7F9] dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 transition-colors duration-200">
      <TopBar
        activePanel={activePanel}
        onSelectPanel={handleSelectPanel}
        onOpenSubmit={state.connection.windowsWorkspace ? undefined : () => {
          setCloneSourceJob(null);
          setSubmitModalOpen(true);
        }}
        onToggleMobileMenu={() => setMobileMenuOpen((v) => !v)}
      />

      <div className="flex flex-1 min-h-0">
        <Sidebar
          state={state}
          theme={theme}
          onToggleTheme={toggleTheme}
          onToggleMlflowTunnel={async () => {
            const data = await postAction('/api/cluster/mlflow/tunnel');
            if (!data.ok) {
              showToast(data.error || 'Unable to open MLflow tunnel');
              return;
            }
            showToast(
              data.state?.connection?.mlflowTunnelOpen
                ? 'MLflow port-forward active on http://127.0.0.1:5000'
                : 'MLflow tunnel closed'
            );
          }}
          onRefreshConnection={async () => {
            await postAction('/api/cluster/reconnect');
            showToast('Workspace & agent state refreshed');
          }}
          onDisconnect={handleDisconnect}
          onOpenAgentModal={() => setAgentModalOpen(true)}
          onSelectPanel={handleSelectPanel}
          mobileOpen={mobileMenuOpen}
          onCloseMobile={() => setMobileMenuOpen(false)}
        />

        <main className="flex-1 min-w-0 p-4 sm:p-6 max-w-[1440px] mx-auto w-full">
          <Suspense fallback={<p role="status" className="text-sm text-slate-500 dark:text-slate-400">Loading workspace…</p>}>
          <AnimatePresence mode="wait">
            <motion.div
              key={activePanel}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.17, ease: [0.16, 1, 0.3, 1] }}
            >
              {activePanel === 'code' && (
                <CodePanel
                  state={state}
                  drafts={drafts}
                  setDrafts={setDrafts}
                  currentDir={currentDir}
                  inspectedSnapshotId={inspectedSnapshotId}
                  onClearInspectedSnapshot={() => setInspectedSnapshotId(null)}
                  onOpenFolder={async (dirPath) => {
                    const res = await postAction('/api/cluster/folder', { path: dirPath });
                    if (res.ok && typeof res.currentDir === 'string') {
                      setCurrentDir(res.currentDir);
                    }
                  }}
                  onSelectFile={async (path) => {
                    const res = await postAction('/api/cluster/files/open', { path });
                    if (!res.ok) showToast(res.error || 'Could not open file');
                    return res.ok;
                  }}
                  onCreateFile={async (path) => {
                    const res = await postAction('/api/cluster/files/create', { path, content: '' });
                    if (res.ok) showToast(`Created ${path}`);
                    else showToast(res.error || 'Could not create file');
                  }}
                  onSaveFile={async (path, content, expectedMtimeMs, options) => {
                    const res = await postAction('/api/cluster/files/save', {
                      path,
                      content,
                      expectedMtimeMs,
                      ...options,
                    });
                    if (res.syncPaused) return { syncPaused: true };
                    if (res.conflict) {
                      if (res.serverContent === undefined) showToast(res.error || 'The file changed outside GridHelm.');
                      return { conflict: true, serverContent: res.serverContent };
                    }
                    if (!res.ok) {
                      showToast(res.error || 'Save failed');
                      return {};
                    }
                    showToast(`Saved ${path}`);
                    const file = res.state?.activeFile;
                    return { savedMtimeMs: res.savedMtimeMs ?? (file?.path === path ? file.modifiedAtMs : undefined) };
                  }}
                  onAddFileNote={async (path, text) => {
                    await postAction('/api/cluster/files/note', { path, text });
                    showToast(`Added note to ${path}`);
                  }}
                  onResolveConflict={async (path, resolution) => {
                    const res = await postAction('/api/cluster/files/resolve', { path, resolution });
                    showToast(res.ok ? `Resolved conflict in ${path}` : res.error || 'Could not resolve conflict');
                  }}
                  onSwitchBranch={async (branch, create) => {
                    const res = await postAction('/api/cluster/git/branch', { branch, create });
                    if (res.ok) showToast(`${create ? 'Created' : 'Switched to'} branch ${branch}`);
                    else showToast(res.error || 'Branch operation failed');
                  }}
                  onSwitchMode={async (editMode: EditMode) => {
                    await postAction('/api/cluster/mode', { editMode });
                  }}
                  onCommit={async (message, paths, expectedBranch) => {
                    const res = await postAction('/api/cluster/git/commit', { message, paths, expectedBranch });
                    showToast(res.ok ? res.warning || 'Committed selected files' : res.error || 'Commit failed');
                    return res.ok;
                  }}
                  onPullIncoming={async () => {
                    const res = await postAction('/api/cluster/git/pull');
                    if (res.ok) showToast(res.warning || 'Pulled commits');
                    else showToast(res.error || 'Pull failed');
                  }}
                  onPush={async () => {
                    const preview = await postAction('/api/cluster/git/push-target');
                    if (!preview.ok || !preview.target) {
                      showToast(preview.error || 'Could not find a push destination');
                      return;
                    }
                    const { target } = preview;
                    const destination = `${target.remote}/${target.destination.slice('refs/heads/'.length)}`;
                    if (!window.confirm(`Push ${target.source.slice('refs/heads/'.length)} to ${destination}?`)) return;
                    const res = await postAction('/api/cluster/git/push', { target });
                    if (res.ok) showToast(res.warning || `Pushed to ${destination}`);
                    else showToast(res.error || 'Push failed');
                  }}
                  onCopyShareLink={handleCopyShareLink}
                />
              )}

              {activePanel === 'jobs' && (
                <JobsPanel
                  state={state}
                  authToken={authToken}
                  selectedJobId={selectedJobId}
                  onSelectJob={(id) => {
                    setSelectedJobId(id);
                    updatePresence('jobs', `Job #${id}`);
                  }}
                  onCancelJob={async ({ id, recordKey }) => {
                    const res = await postAction(`/api/cluster/jobs/${id}/cancel`, { recordKey: recordKey ?? null });
                    showToast(res.ok ? res.warning || `Cancellation requested for job #${id}` : res.error || `Could not cancel job #${id}`);
                  }}
                  onResubmitJob={async ({ id, recordKey }) => {
                    const res = await postAction(`/api/cluster/jobs/${id}/resubmit`, { recordKey: recordKey ?? null });
                    if (!res.ok || !res.job?.id) {
                      showToast(res.error || `Could not confirm resubmission of job #${id}`);
                      return;
                    }
                    setSelectedJobId(res.job.id);
                    showToast(`Resubmitted as job #${res.job.id}${res.warning ? '. ' + res.warning : ''}`);
                  }}
                  onCloneJob={(job) => {
                    setCloneSourceJob(job);
                    setSubmitModalOpen(true);
                  }}
                  onJumpToSnapshot={handleJumpToSnapshot}
                  onCopyShareLink={handleCopyShareLink}
                  notificationsEnabled={notificationsEnabled}
                  onToggleNotifications={handleToggleNotifications}
                />
              )}

              {activePanel === 'results' && (
                <ResultsPanel
                  state={state}
                  selectedRunId={selectedRunId}
                  onSelectRun={(id) => {
                    setSelectedRunId(id);
                    updatePresence('results', id);
                  }}
                  onToggleBest={async ({ id, recordKey, isBest }) => {
                    try {
                      const result = await postAction(`/api/cluster/runs/${id}/best`, { recordKey, selected: !isBest });
                      showToast(result.ok ? 'Updated best run selection' : result.error || 'Could not save the best-run selection.');
                    } catch {
                      showToast('Could not save the best-run selection.');
                    }
                  }}
                  onAddNote={async ({ id, recordKey }, text) => {
                    try {
                      const result = await postAction(`/api/cluster/runs/${id}/note`, { text, recordKey });
                      showToast(result.ok ? 'Saved run note' : result.error || 'Could not save the run note.');
                      return result.ok;
                    } catch {
                      showToast('Could not save the run note.');
                      return false;
                    }
                  }}
                  onToggleMlflowTunnel={async () => {
                    const data = await postAction('/api/cluster/mlflow/tunnel');
                    if (!data.ok) {
                      showToast(data.error || 'Unable to open MLflow tunnel');
                      return;
                    }
                    showToast(
                      data.state?.connection?.mlflowTunnelOpen
                        ? 'MLflow port-forward active on http://127.0.0.1:5000'
                        : 'MLflow tunnel closed'
                    );
                  }}
                  onJumpToJob={(jobId) => {
                    setSelectedJobId(jobId);
                    setActivePanel('jobs');
                  }}
                  onJumpToSnapshot={handleJumpToSnapshot}
                  onCopyShareLink={handleCopyShareLink}
                />
              )}

              {activePanel === 'team' && (
                <TeamPanel
                  state={state}
                  onNavigateTarget={async (panel, targetId) => {
                    setActivePanel(panel);
                    if (panel === 'code' && targetId) {
                      await postAction('/api/cluster/files/open', { path: targetId });
                    }
                    if (panel === 'jobs' && targetId) setSelectedJobId(targetId);
                    if (panel === 'results' && targetId) setSelectedRunId(targetId);
                  }}
                  onOpenAgentModal={() => setAgentModalOpen(true)}
                />
              )}
            </motion.div>
          </AnimatePresence>
          </Suspense>
        </main>
      </div>

      {/* Submit Job Modal */}
      <SubmitJobModal
        key={`${submitModalOpen}-${cloneSourceJob?.id ?? 'new'}`}
        open={submitModalOpen}
        localRun={state.connection.mode === 'local'}
        presets={state.presets}
        scripts={pyScripts.length > 0 ? pyScripts : ['train.py']}
        currentBranch={state.currentBranch}
        dirtyCount={state.dirtyPaths.length}
        initialClone={cloneSourceJob}
        onClose={() => setSubmitModalOpen(false)}
        onSavePreset={async (preset) => {
          await postAction('/api/cluster/presets/save', preset);
          showToast(`Saved preset "${preset.name}"`);
        }}
        onSubmit={async (payload) => {
          const data = await postAction('/api/cluster/jobs/submit', payload);
          if (data.job?.id) {
            setSelectedJobId(data.job.id);
            setActivePanel('jobs');
            showToast(data.warning || `Submitted job #${data.job.id} with snapshot ${data.job.snapshotId}`);
          } else if (!data.ok) {
            showToast(data.error || 'Job submission failed');
          }
        }}
      />

      {/* Cluster Agent Script Modal */}
      {agentModalOpen && (
        <Suspense fallback={<p role="status" className="fixed bottom-5 right-5">Loading cluster agent…</p>}>
          <AgentModal open host={state.connection.host} user={state.connection.user}
            sshPort={state.connection.sshPort} jumpHost={state.connection.jumpHost}
            windowsWorkspace={state.connection.windowsWorkspace} onClose={() => setAgentModalOpen(false)} />
        </Suspense>
      )}

      {/* Floating Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.96 }}
            transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="fixed bottom-5 right-5 z-50 glass-surface rounded-xl px-4 py-2.5 text-xs font-medium text-slate-900 dark:text-white shadow-lg"
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
