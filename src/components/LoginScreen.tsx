import { useEffect, useState } from 'react';
import { ArrowRight, ChevronDown, ChevronUp, Download, FolderGit2, Moon, Server, Sun } from 'lucide-react';
import type { ClusterConnectionMode, ClusterState } from '../types/cluster';

interface LoginScreenProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onAuthenticated: (token: string, state: ClusterState) => void;
}

export function LoginScreen({ theme, onToggleTheme, onAuthenticated }: LoginScreenProps) {
  const [launchKey] = useState(() => {
    if (typeof window === 'undefined') return '';
    const key = new URLSearchParams(window.location.hash.slice(1)).get('key');
    if (key) return key;
    try { return sessionStorage.getItem('gridhelm-launch-key') || ''; } catch { return ''; }
  });
  useEffect(() => {
    if (!launchKey || !window.location.hash) return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (!params.has('key')) return;
    try { sessionStorage.setItem('gridhelm-launch-key', launchKey); } catch {}
    params.delete('key');
    const remaining = params.toString();
    window.history.replaceState(null, '', window.location.pathname + window.location.search + (remaining ? '#' + remaining : ''));
  }, [launchKey]);
  const [mode, setMode] = useState<ClusterConnectionMode>('ssh');
  const [sshTarget, setSshTarget] = useState('');
  const [localUser, setLocalUser] = useState('');
  const [workspacePath, setWorkspacePath] = useState('');
  const [showSshOptions, setShowSshOptions] = useState(false);
  const [port, setPort] = useState('22');
  const [jumpHost, setJumpHost] = useState('');
  const [initIfEmpty, setInitIfEmpty] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleModeChange = (nextMode: ClusterConnectionMode) => {
    setMode(nextMode);
    setError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!launchKey) {
      setError('Open the GridHelm link printed in your terminal, then try again.');
      return;
    }
    setError(null);

    let payload: Record<string, unknown>;
    if (mode === 'ssh') {
      const raw = sshTarget.trim();
      const atIdx = raw.indexOf('@');
      if (atIdx <= 0 || atIdx === raw.length - 1) {
        setError('Enter SSH target as user@host (for example: user@login.cluster.example).');
        return;
      }
      const parsedUser = raw.slice(0, atIdx).trim();
      const hostPart = raw.slice(atIdx + 1).trim();
      const colonIdx = hostPart.indexOf(':');
      const parsedHost = colonIdx > 0 ? hostPart.slice(0, colonIdx) : hostPart;
      const inlinePort = colonIdx > 0 ? Number(hostPart.slice(colonIdx + 1)) : undefined;
      const parsedPort = inlinePort || Number(port) || 22;

      payload = {
        mode: 'ssh',
        user: parsedUser,
        host: parsedHost,
        port: parsedPort,
        jumpHost: jumpHost.trim() || undefined,
        workspacePath: workspacePath.trim(),
        initIfEmpty: false,
      };
    } else {
      payload = {
        mode: 'local',
        user: localUser.trim(),
        host: 'localhost',
        workspacePath: workspacePath.trim(),
        initIfEmpty,
      };
    }

    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-GridHelm-Launch-Key': launchKey },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.token || !data.state) {
        setError(data?.error || 'Unable to connect to workspace.');
        return;
      }
      try { sessionStorage.removeItem('gridhelm-launch-key'); } catch {}
      onAuthenticated(data.token, data.state);
    } catch {
      setError('Unable to reach GridHelm backend.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F7F9] dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 transition-colors duration-200">
      <header className="h-14 px-6 flex items-center justify-between border-b border-slate-900/[0.08] dark:border-white/[0.08] bg-white/75 dark:bg-[#0E131D]/80 backdrop-blur-xl">
        <span className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white">
          GridHelm
        </span>
        <button
          type="button"
          onClick={onToggleTheme}
          className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
          aria-label="Toggle color theme"
        >
          {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <div
          className="w-full max-w-md glass-surface rounded-2xl overflow-hidden animate-modal-in"
        >
          <div className="px-6 pt-6 pb-4 border-b border-slate-900/[0.07] dark:border-white/[0.07]">
            <h1 className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white">
              Connect Workspace
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {launchKey ? 'Sign in over SSH or open a local repository folder.' : 'Open the full GridHelm link printed in your terminal to connect.'}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="p-6 space-y-4">
            <div className="flex items-center p-1 rounded-xl bg-slate-900/[0.05] dark:bg-white/[0.05]">
              <button
                type="button"
                onClick={() => handleModeChange('ssh')}
                className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg text-xs font-medium transition-all duration-150 cursor-pointer ${
                  mode === 'ssh'
                    ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Server className="w-3.5 h-3.5" />
                <span>SSH Cluster</span>
              </button>
              <button
                type="button"
                onClick={() => handleModeChange('local')}
                className={`flex-1 flex items-center justify-center gap-2 py-2 rounded-lg text-xs font-medium transition-all duration-150 cursor-pointer ${
                  mode === 'local'
                    ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <FolderGit2 className="w-3.5 h-3.5" />
                <span>Local Folder</span>
              </button>
            </div>

            {mode === 'ssh' ? (
              <div className="space-y-3.5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    SSH Target
                  </span>
                  <input
                    type="text"
                    value={sshTarget}
                    onChange={(e) => setSshTarget(e.target.value)}
                    placeholder="user@login.cluster.example"
                    required
                    autoComplete="username"
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Worktree Path
                  </span>
                  <input
                    type="text"
                    value={workspacePath}
                    onChange={(e) => setWorkspacePath(e.target.value)}
                    placeholder={'~/projects/my-project or C:\\Users\\you\\my-project'}
                    required
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                  />
                </label>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  For Windows SSH, use the full drive path and copy the agent into your Windows home folder.
                </p>

                <div className="flex items-center justify-between text-xs pt-0.5">
                  <button
                    type="button"
                    onClick={() => setShowSshOptions((v) => !v)}
                    className="inline-flex items-center gap-1 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white cursor-pointer"
                  >
                    {showSshOptions ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    <span>Jump host / Port</span>
                  </button>
                  <a
                    href="/api/cluster/agent.py"
                    download="cluster_agent.py"
                    className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    <Download className="w-3 h-3" />
                    <span>cluster_agent.py</span>
                  </a>
                </div>

                {showSshOptions && (
                  <div className="grid grid-cols-3 gap-2.5 pt-1">
                    <label className="block space-y-1 col-span-2">
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                        Jump Host (-J)
                      </span>
                      <input
                        type="text"
                        value={jumpHost}
                        onChange={(e) => setJumpHost(e.target.value)}
                        placeholder="bastion.uni.edu"
                        className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
                        Port
                      </span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={port}
                        onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
                        placeholder="22"
                        className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                      />
                    </label>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3.5">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Username
                  </span>
                  <input
                    type="text"
                    value={localUser}
                    onChange={(e) => setLocalUser(e.target.value)}
                    placeholder="researcher"
                    required
                    autoComplete="username"
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Folder Path
                  </span>
                  <input
                    type="text"
                    value={workspacePath}
                    onChange={(e) => setWorkspacePath(e.target.value)}
                    placeholder="/tmp/gridhelm-workspace"
                    required
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/45"
                  />
                </label>

                <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={initIfEmpty}
                    onChange={(e) => setInitIfEmpty(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-blue-600 cursor-pointer"
                  />
                  <span>Initialize Git &amp; starter script if empty</span>
                </label>
              </div>
            )}

            {error && (
              <div className="rounded-xl p-3 bg-red-500/[0.08] border border-red-500/25 text-xs text-red-700 dark:text-red-300 leading-relaxed">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || !launchKey}
              className="w-full glass-btn-primary py-2.5 px-4 text-sm cursor-pointer disabled:opacity-60"
            >
              <span>{loading ? 'Connecting...' : 'Connect'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
