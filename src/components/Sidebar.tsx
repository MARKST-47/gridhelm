import { ExternalLink, LogOut, Moon, RefreshCw, Sun, Terminal, X } from 'lucide-react';
import type { ClusterState, PanelId } from '../types/cluster';
import { Avatar } from './Avatar';

interface SidebarProps {
  state: ClusterState;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onToggleMlflowTunnel: () => void;
  onRefreshConnection: () => void;
  onDisconnect: () => void;
  onOpenAgentModal: () => void;
  onSelectPanel: (panel: PanelId) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function isSafeHttpUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function Sidebar({
  state,
  theme,
  onToggleTheme,
  onToggleMlflowTunnel,
  onRefreshConnection,
  onDisconnect,
  onOpenAgentModal,
  onSelectPanel,
  mobileOpen,
  onCloseMobile,
}: SidebarProps) {
  const { connection, team, jobs, gpus } = state;
  const runningCount = jobs.filter((j) => j.state === 'RUNNING').length;

  const content = (
    <aside className="w-[248px] h-full flex flex-col justify-between bg-white/60 dark:bg-[#0E131D]/75 backdrop-blur-xl border-r border-slate-900/[0.08] dark:border-white/[0.08] p-4 select-none">
      <div className="space-y-6 overflow-y-auto pr-0.5">
        {/* Cluster Connection */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Cluster Connection
            </span>
            <button
              type="button"
              onClick={onCloseMobile}
              aria-label="Close sidebar"
              className="lg:hidden glass-btn p-1.5"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="glass-surface rounded-xl p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {connection.user}@{connection.host}
                </p>
                <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate mt-0.5">
                  {connection.worktreePath}
                </p>
              </div>
              <button
                type="button"
                onClick={onRefreshConnection}
                title="Refresh workspace & agent state"
                className="glass-btn p-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="pt-2 border-t border-slate-900/[0.06] dark:border-white/[0.06] flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
              <span>{connection.mode === 'ssh' ? 'Live SSH' : 'Local Workspace'}</span>
              <span className="font-mono">{connection.agentRamMb} MB</span>
            </div>
            <button
              type="button"
              onClick={onDisconnect}
              className="w-full glass-btn py-1.5 px-2.5 text-xs cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Disconnect</span>
            </button>
          </div>
        </div>

        {/* Live Cluster Snapshot */}
        <div className="space-y-2">
          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
            Cluster Summary
          </span>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                onSelectPanel('jobs');
                onCloseMobile();
              }}
              className="glass-surface rounded-xl p-2.5 text-left hover:border-blue-500/35 transition-colors cursor-pointer"
            >
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Active Jobs</div>
              <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                {runningCount}
              </div>
            </button>
            <button
              type="button"
              onClick={() => {
                onSelectPanel('jobs');
                onCloseMobile();
              }}
              className="glass-surface rounded-xl p-2.5 text-left hover:border-blue-500/35 transition-colors cursor-pointer"
            >
              <div className="text-[11px] text-slate-500 dark:text-slate-400">GPUs Detected</div>
              <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-0.5">
                {gpus.length}
              </div>
            </button>
          </div>
        </div>

        {/* MLflow Tunnel */}
        <div className="space-y-2">
          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
            Experiment Server
          </span>
          <div className="glass-surface rounded-xl p-3 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-800 dark:text-slate-200">MLflow UI</span>
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                {connection.mlflowTunnelOpen ? 'Ready' : 'Idle'}
              </span>
            </div>
            <button
              type="button"
              onClick={onToggleMlflowTunnel}
              className={`w-full py-2 px-3 text-xs cursor-pointer ${
                connection.mlflowTunnelOpen ? 'glass-btn-primary' : 'glass-btn'
              }`}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>{connection.mlflowTunnelOpen ? 'Disconnect MLflow' : 'Connect to MLflow'}</span>
            </button>
            {connection.mlflowTunnelOpen && isSafeHttpUrl(connection.mlflowLocalUrl) && (
              <a
                href={connection.mlflowLocalUrl}
                target="_blank"
                rel="noreferrer"
                className="block text-[11px] font-mono text-blue-600 dark:text-blue-400 truncate hover:underline"
              >
                {connection.mlflowLocalUrl}
              </a>
            )}
          </div>
        </div>

        {/* Team Presence */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
              Team Presence
            </span>
            <button
              type="button"
              onClick={() => {
                onSelectPanel('team');
                onCloseMobile();
              }}
              className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              View all
            </button>
          </div>
          <div className="space-y-2">
            {team.map((member) => {
              const isRecent = Date.now() - member.updatedAtMs < 120_000;
              return (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => {
                    onSelectPanel(member.currentPanel);
                    onCloseMobile();
                  }}
                  className="w-full flex items-center gap-2.5 p-1.5 rounded-lg hover:bg-slate-900/[0.04] dark:hover:bg-white/[0.05] transition-colors text-left cursor-pointer"
                >
                  <Avatar name={member.name} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                        {member.name}
                      </span>
                      <span className="text-[10px] font-mono text-slate-400 dark:text-slate-500 shrink-0">
                        {isRecent ? 'Active' : 'Away'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {member.viewingTarget}
                    </div>
                  </div>
                </button>
              );
            })}
            {team.length === 0 && (
              <p className="text-[11px] text-slate-400 dark:text-slate-500 px-1">
                No heartbeat files in .hub/ yet.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Footer Utilities */}
      <div className="pt-4 mt-4 border-t border-slate-900/[0.08] dark:border-white/[0.08] space-y-2">
        {connection.mode === 'ssh' && <button
          type="button"
          onClick={onOpenAgentModal}
          className="w-full glass-btn py-2 px-3 text-xs justify-start cursor-pointer"
        >
          <Terminal className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
          <span>SSH agent setup</span>
        </button>}

        <div className="flex items-center p-1 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
          <button
            type="button"
            onClick={() => theme === 'dark' && onToggleTheme()}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium transition-all duration-150 cursor-pointer ${
              theme === 'light'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Sun className="w-3.5 h-3.5" />
            <span>Light</span>
          </button>
          <button
            type="button"
            onClick={() => theme === 'light' && onToggleTheme()}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs font-medium transition-all duration-150 cursor-pointer ${
              theme === 'dark'
                ? 'bg-[#1D2535] text-white shadow-sm'
                : 'text-slate-500 hover:text-slate-900'
            }`}
          >
            <Moon className="w-3.5 h-3.5" />
            <span>Dark</span>
          </button>
        </div>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden lg:block h-[calc(100vh-3.5rem)] sticky top-14 shrink-0">{content}</div>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-950/40 backdrop-blur-xs" onClick={onCloseMobile} />
          <div className="relative z-10 h-full">{content}</div>
        </div>
      )}
    </>
  );
}
