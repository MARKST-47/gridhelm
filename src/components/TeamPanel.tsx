import { ArrowUpRight, Download, FolderGit2, Shield, Terminal } from 'lucide-react';
import type { ClusterState, PanelId } from '../types/cluster';
import { Avatar } from './Avatar';

interface TeamPanelProps {
  state: ClusterState;
  onNavigateTarget: (panel: PanelId, targetId?: string) => void;
  onOpenAgentModal: () => void;
}

function getPresenceState(updatedAtMs: number): { label: string; isActive: boolean } {
  const ageSec = Math.max(0, Math.floor((Date.now() - updatedAtMs) / 1000));
  if (ageSec < 120) {
    return {
      label: ageSec < 10 ? 'Active now' : `Active · ${ageSec}s ago`,
      isActive: true,
    };
  }
  const mins = Math.floor(ageSec / 60);
  if (mins < 60) {
    return {
      label: `Last seen ${mins}m ago`,
      isActive: false,
    };
  }
  const hrs = Math.floor(mins / 60);
  return {
    label: `Last seen ${hrs}h ago`,
    isActive: false,
  };
}

export function TeamPanel({ state, onNavigateTarget, onOpenAgentModal }: TeamPanelProps) {
  const activeCount = state.team.filter((m) => Date.now() - m.updatedAtMs < 120_000).length;

  return (
    <div className="space-y-4">
      {/* Team Presence Grid */}
      <div className="glass-surface rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-950 dark:text-white">
              Workspace Heartbeat (.hub/)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Each person writes only their own small JSON heartbeat in .hub/presence_&lt;name&gt;.json — active within 2 min of last heartbeat.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            {activeCount} / {state.team.length} active recently
          </span>
        </div>

        {state.team.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
            {state.team.map((member) => {
              const presence = getPresenceState(member.updatedAtMs);
              return (
                <div
                  key={member.id}
                  className="p-3.5 rounded-xl border border-slate-900/[0.08] dark:border-white/[0.08] bg-white/40 dark:bg-white/[0.02] space-y-3"
                >
                  <div className="flex items-center gap-3">
                    <Avatar name={member.name} size="lg" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-slate-950 dark:text-white truncate">
                        {member.name}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {member.role}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5 pt-2 border-t border-slate-900/[0.06] dark:border-white/[0.06] text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Status</span>
                      <span
                        className={`font-mono text-[11px] font-medium tabular-nums ${
                          presence.isActive
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {presence.label}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Viewing</span>
                      <button
                        type="button"
                        onClick={() => onNavigateTarget(member.currentPanel)}
                        className="font-mono text-blue-600 dark:text-blue-400 hover:underline truncate cursor-pointer"
                      >
                        {member.viewingTarget}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">Worktree</span>
                      <span className="font-mono text-slate-700 dark:text-slate-300 truncate">
                        {member.worktree}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-slate-500 dark:text-slate-400 py-4">
            No teammate heartbeat files found in .hub/ yet.
          </p>
        )}
      </div>

      {/* Activity Feed + Lightweight Cluster Agent Card */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        <div className="lg:col-span-7 glass-surface rounded-xl p-4 space-y-3">
          <h3 className="font-display text-sm font-semibold text-slate-950 dark:text-white">
            Team Activity Feed (.hub/activity.jsonl)
          </h3>
          <div className="divide-y divide-slate-900/[0.06] dark:divide-white/[0.06]">
            {state.activities.map((act) => (
              <button
                key={act.id}
                type="button"
                onClick={() => onNavigateTarget(act.targetPanel, act.targetId)}
                className="w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-900/[0.025] dark:hover:bg-white/[0.025] px-2 -mx-2 rounded-lg transition-colors cursor-pointer"
              >
                <div className="text-xs text-slate-700 dark:text-slate-300 min-w-0">
                  <span className="font-semibold text-slate-950 dark:text-white">{act.actor}</span>{' '}
                  <span>{act.action}</span>{' '}
                  <span className="font-mono text-blue-600 dark:text-blue-400">{act.target}</span>
                </div>
                <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400 dark:text-slate-500 shrink-0">
                  <span>{act.timestamp}</span>
                  <ArrowUpRight className="w-3.5 h-3.5" />
                </div>
              </button>
            ))}
            {state.activities.length === 0 && (
              <p className="text-xs text-slate-500 dark:text-slate-400 py-6 text-center">
                No workspace actions recorded yet. Commits, job launches, and run notes appear here automatically.
              </p>
            )}
          </div>
        </div>

        <div className="lg:col-span-5 glass-surface rounded-xl p-4 flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <h3 className="font-display text-sm font-semibold text-slate-950 dark:text-white">
              Lightweight Agent &amp; Cluster Etiquette
            </h3>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
              GridHelm keeps a single reused connection to your workspace or zero-dependency Python 3 agent on the cluster login node. Jobs are owned by SLURM (or the local runner), so disconnecting never kills running work.
            </p>

            <div className="space-y-2 pt-2 border-t border-slate-900/[0.06] dark:border-white/[0.06] text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Terminal className="w-3.5 h-3.5" /> Agent Footprint
                </span>
                <span className="font-mono tabular-nums text-slate-800 dark:text-slate-200">
                  {state.connection.agentRamMb} MB RAM · PID {state.connection.agentPid}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <FolderGit2 className="w-3.5 h-3.5" /> Scheduler
                </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {state.connection.slurmVersion}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  <Shield className="w-3.5 h-3.5" /> Authentication
                </span>
                <span className="font-mono text-slate-800 dark:text-slate-200">
                  {state.connection.mode === 'ssh' ? 'SSH Keys + Jump Host' : 'Local Session Token'}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-2">
            <button
              type="button"
              onClick={onOpenAgentModal}
              className="glass-btn px-3 py-2 text-xs cursor-pointer"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>Inspect cluster_agent.py</span>
            </button>
            <a
              href="/api/cluster/agent.py"
              download="cluster_agent.py"
              className="glass-btn-primary px-3 py-2 text-xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download Agent</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
