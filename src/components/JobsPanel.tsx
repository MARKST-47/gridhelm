import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  BellOff,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Play,
  RotateCcw,
  Search,
  Square,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { ClusterState, JobState, SlurmJob } from '../types/cluster';

interface JobsPanelProps {
  state: ClusterState;
  selectedJobId: string;
  onSelectJob: (id: string) => void;
  onCancelJob: (job: SlurmJob) => Promise<void>;
  onResubmitJob: (job: SlurmJob) => Promise<void>;
  onDiagnose?: (jobId: string, question: string, signal: AbortSignal) => Promise<{ category?: string; analysis?: string; error?: string }>;
  onCloneJob: (job: SlurmJob) => void;
  onJumpToSnapshot: (snapshotId: string) => void;
  onCopyShareLink: (url: string) => void;
  notificationsEnabled: boolean;
  onToggleNotifications: () => void;
}

type JobFilter = 'all' | 'mine' | 'running' | 'queued' | 'failed' | 'unknown';
type JobsSubView = 'queue' | 'gpus';
type InspectorTab = 'logs' | 'script' | 'diagnose';
const ansiColors = ['#94a3b8', '#f87171', '#4ade80', '#facc15', '#60a5fa', '#e879f9', '#22d3ee', '#f8fafc'];
const sgr = /\x1b\[[\d;]*m/g;
const plainLog = (line: string) => line.replace(sgr, '');

function colorLog(line: string) {
  let color: string | undefined;
  return line.split(/(\x1b\[[\d;]*m)/).map((part, index) => {
    if (index % 2 === 0) return color ? <span key={index} style={{ color }}>{part}</span> : part;
    for (const code of part.slice(2, -1).split(';').map(Number)) {
      if (code === 0 || code === 39) color = undefined;
      else if (code >= 30 && code <= 37) color = ansiColors[code - 30];
      else if (code >= 90 && code <= 97) color = ansiColors[code - 90];
    }
    return null;
  });
}

function JobStateLabel({ state }: { state: JobState }) {
  if (state === 'RUNNING') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
        <Play className="w-3 h-3 fill-current" />
        <span>Running</span>
      </span>
    );
  }
  if (state === 'PENDING') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
        <Clock className="w-3 h-3" />
        <span>Queued</span>
      </span>
    );
  }
  if (state === 'COMPLETED') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
        <CheckCircle2 className="w-3 h-3" />
        <span>Completed</span>
      </span>
    );
  }
  if (state === 'FAILED') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400">
        <AlertCircle className="w-3 h-3" />
        <span>Failed</span>
      </span>
    );
  }
  if (state === 'UNKNOWN') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
        <AlertCircle className="w-3 h-3" />
        <span>Unknown</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
      <XCircle className="w-3 h-3" />
      <span>Cancelled</span>
    </span>
  );
}

function extractProgressFromLogs(job: SlurmJob) {
  if (job.progress) return job.progress;
  for (let i = job.logs.length - 1; i >= 0; i--) {
    const line = plainLog(job.logs[i]);
    const tqdmMatch = line.match(/(\d+)%\|[^|]*\|\s*(\d+)\/(\d+)\s*\[[^<]*<([^,\]]+)/);
    if (tqdmMatch) {
      return {
        current: Number(tqdmMatch[2]),
        total: Number(tqdmMatch[3]),
        label: `${tqdmMatch[1]}% (${tqdmMatch[2]}/${tqdmMatch[3]})`,
        eta: tqdmMatch[4].trim(),
      };
    }
    const epochMatch = line.match(/Epoch\s+(\d+)\/(\d+)/i);
    if (epochMatch) {
      return {
        current: Number(epochMatch[1]),
        total: Number(epochMatch[2]),
        label: `Epoch ${epochMatch[1]}/${epochMatch[2]}`,
        eta: 'Estimating...',
      };
    }
  }
  return null;
}

export function JobsPanel({
  state,
  selectedJobId,
  onSelectJob,
  onCancelJob,
  onResubmitJob,
  onDiagnose,
  onCloneJob,
  onJumpToSnapshot,
  onCopyShareLink,
  notificationsEnabled,
  onToggleNotifications,
}: JobsPanelProps) {
  const [filter, setFilter] = useState<JobFilter>('all');
  const [subView, setSubView] = useState<JobsSubView>('queue');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('logs');
  const [logSearch, setLogSearch] = useState('');
  const [question, setQuestion] = useState('');
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnosisResult, setDiagnosisResult] = useState<{
    jobId: string;
    category: string;
    analysis: string;
  } | null>(null);
  const [diagnosisError, setDiagnosisError] = useState<{ jobId: string; message: string } | null>(null);
  const diagnoseAbortRef = useRef<AbortController | null>(null);

  const logEndRef = useRef<HTMLDivElement | null>(null);
  const windowsWorkspace = state.connection.windowsWorkspace;
  const isCluster = state.connection.mode === 'ssh' && !windowsWorkspace;
  const queueHealth = state.connection.slurmQueue;
  const queueIsFresh = !isCluster || queueHealth?.status === 'fresh';
  const [expandedArrays, setExpandedArrays] = useState<Set<string>>(() => new Set());

  const filteredJobs = useMemo(() => {
    return state.jobs.filter((j) => {
      if (filter === 'mine') return j.user === state.connection.user;
      if (filter === 'running') return j.state === 'RUNNING';
      if (filter === 'queued') return j.state === 'PENDING';
      if (filter === 'failed') return j.state === 'FAILED';
      if (filter === 'unknown') return j.state === 'UNKNOWN';
      return true;
    });
  }, [state.jobs, filter, state.connection.user]);

  const queueRows = useMemo(() => {
    const groups = new Map<string, SlurmJob[]>();
    for (const job of filteredJobs) {
      const base = /^(\d+)_(?:\d+|\[[^\]]+\])$/.exec(job.id)?.[1];
      const key = base ? 'array:' + base : job.id;
      const group = groups.get(key);
      if (group) group.push(job);
      else groups.set(key, [job]);
    }
    return Array.from(groups, ([key, jobs]) => {
      const expanded = expandedArrays.has(key);
      return (expanded ? jobs : jobs.slice(0, 1)).map((job, index) => ({
        job, key, expanded, summary: index === 0 && jobs.length > 1 ? jobs : undefined,
      }));
    }).flat();
  }, [filteredJobs, expandedArrays]);

  const selectedJob =
    state.jobs.find((j) => j.id === selectedJobId) || filteredJobs[0] || state.jobs[0];
  const selectedArray = selectedJob?.runnerType === 'slurm' && (
    selectedJob.arrayJob || selectedJob.id.includes('_') ||
    state.jobs.some((job) => job.id.startsWith(selectedJob.id + '_'))
  );

  const progressByJobId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof extractProgressFromLogs>>();
    for (const job of state.jobs) {
      map.set(job.id, extractProgressFromLogs(job));
    }
    return map;
  }, [state.jobs]);

  const detectedProgress = selectedJob ? (progressByJobId.get(selectedJob.id) ?? null) : null;

  const runningCount = state.jobs.filter((j) => j.state === 'RUNNING').length;
  const queuedCount = state.jobs.filter((j) => j.state === 'PENDING').length;

  const filteredLogs = useMemo(() => {
    if (!selectedJob) return [];
    const q = logSearch.trim().toLowerCase();
    const tail = selectedJob.logs.slice(-200);
    if (!q) return tail;
    return tail.filter((line) => plainLog(line).toLowerCase().includes(q));
  }, [selectedJob, logSearch]);

  useEffect(() => {
    if (inspectorTab === 'logs' && !logSearch) {
      logEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [selectedJob?.id, selectedJob?.logs.length, selectedJob?.logs.at(-1), inspectorTab, logSearch]);

  useEffect(() => {
    return () => {
      diagnoseAbortRef.current?.abort();
    };
  }, []);

  const runFailureHelper = async () => {
    if (!selectedJob || !onDiagnose) return;
    diagnoseAbortRef.current?.abort();
    const controller = new AbortController();
    diagnoseAbortRef.current = controller;
    const jobId = selectedJob.id;
    setDiagnosing(true);
    setDiagnosisError(null);
    setInspectorTab('diagnose');
    try {
      const data = await onDiagnose(jobId, question, controller.signal);
      if (controller.signal.aborted) return;
      if (data.error || !data.category || !data.analysis) {
        setDiagnosisError({ jobId, message: data.error || 'Failure analysis failed.' });
        return;
      }
      setDiagnosisResult({ jobId, category: data.category, analysis: data.analysis });
    } catch {
      if (!controller.signal.aborted) {
        setDiagnosisError({ jobId, message: 'Unable to reach server failure helper.' });
      }
    } finally {
      if (!controller.signal.aborted) setDiagnosing(false);
    }
  };

  const gpuNodes = useMemo(() => {
    const map = new Map<string, typeof state.gpus>();
    for (const gpu of state.gpus) {
      const list = map.get(gpu.node) || [];
      list.push(gpu);
      map.set(gpu.node, list);
    }
    return Array.from(map.entries());
  }, [state.gpus]);

  return (
    <div className="space-y-4">
      {/* 4-Column Cluster KPI Strip */}
      <div className="glass-surface rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-900/[0.07] dark:divide-white/[0.07]">
        <div className="px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Running Jobs</div>
          <div className="text-xl font-semibold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
            {runningCount}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Queued Jobs</div>
          <div className="text-xl font-semibold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
            {queuedCount}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">GPUs Detected</div>
          <div className="text-xl font-semibold font-mono tabular-nums text-slate-950 dark:text-white mt-0.5">
            {state.gpus.length}
          </div>
        </div>
        <div className="px-4 py-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">Scheduler</div>
          <div className="text-xs font-mono font-semibold text-slate-950 dark:text-white mt-1.5 truncate">
            {windowsWorkspace ? 'Unavailable' : isCluster || state.connection.slurmAvailable ? 'SLURM' : 'Local Python Runner'}
          </div>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center p-1 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
            {(['all', 'mine', 'running', 'queued', 'failed', 'unknown'] as JobFilter[]).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => {
                  setFilter(f);
                  setSubView('queue');
                }}
                className={`px-3 py-1.5 rounded-md text-xs font-medium capitalize transition-all duration-150 cursor-pointer whitespace-nowrap ${
                  filter === f && subView === 'queue'
                    ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {f}
              </button>
            ))}
          </div>

          <div className="flex items-center p-1 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
            <button
              type="button"
              onClick={() => setSubView('queue')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap ${
                subView === 'queue'
                  ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {isCluster || state.connection.slurmAvailable ? 'SLURM Queue' : 'Job Queue'}
            </button>
            <button
              type="button"
              onClick={() => setSubView('gpus')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap ${
                subView === 'gpus'
                  ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" />
              <span>GPU Utilization</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={onToggleNotifications}
          className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
        >
          {notificationsEnabled ? (
            <Bell className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
          ) : (
            <BellOff className="w-3.5 h-3.5" />
          )}
          <span>{notificationsEnabled ? 'Job Alerts On' : 'Enable Job Alerts'}</span>
        </button>
      </div>

      {subView === 'queue' && isCluster && (
        <p role="status" className="px-4 pb-2 text-xs text-slate-600 dark:text-slate-300">
          {!queueHealth ? 'Waiting for the first Slurm queue update.'
            : queueHealth.status === 'unavailable' ? 'Slurm queue unavailable. No update has been verified.'
            : (queueHealth.status === 'stale' ? 'Slurm queue is stale. Last verified update: ' : 'Slurm queue updated at ')
              + new Date(queueHealth.lastSuccessAt!).toLocaleTimeString()}
        </p>
      )}
      {subView === 'gpus' ? (
        gpuNodes.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {gpuNodes.map(([node, devices]) => {
              return (
                <div key={node} className="glass-surface rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="font-mono text-sm font-semibold text-slate-900 dark:text-white">
                        {node}
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {devices[0].model}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {devices.map((gpu) => (
                      <div
                        key={`${gpu.node}-${gpu.index}`}
                        className="pt-2.5 border-t border-slate-900/[0.06] dark:border-white/[0.06] space-y-1.5"
                      >
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                            GPU {gpu.index}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-900/[0.07] dark:bg-white/[0.08] overflow-hidden">
                          <div
                            className="h-full rounded-full bg-blue-600 dark:bg-blue-400 transition-all duration-300"
                            style={{ width: `${gpu.utilizationPct}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          <span>Util {gpu.utilizationPct}%</span>
                          <span>
                            VRAM {gpu.memoryUsedGb}/{gpu.memoryTotalGb}G
                          </span>
                          <span>
                            {gpu.tempC}°C · {gpu.powerW}W
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="glass-surface rounded-xl p-10 text-center space-y-1.5">
            <Cpu className="w-7 h-7 text-slate-400 mx-auto" />
            <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
              No NVIDIA GPUs detected on {state.connection.host}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              nvidia-smi returned no devices on this machine. Connect to a GPU login node via SSH to monitor live VRAM and utilization.
            </p>
          </div>
        )
      ) : (
        <div className="space-y-4">
          <div className="glass-surface rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-900/[0.07] dark:border-white/[0.07] text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    <th className="py-2.5 px-4">Job ID</th>
                    <th className="py-2.5 px-3">Name &amp; User</th>
                    <th className="py-2.5 px-3">State</th>
                    <th className="py-2.5 px-3">Snapshot</th>
                    <th className="py-2.5 px-3">Node &amp; Resources</th>
                    <th className="py-2.5 px-3 text-right">Runtime</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-900/[0.05] dark:divide-white/[0.05] text-xs">
                  {queueRows.map(({ job, key, expanded, summary }) => {
                    const selected = selectedJob?.id === job.id;
                    const rowProgress = progressByJobId.get(job.id) ?? null;
                    const collapsed = Boolean(summary && !expanded);
                    const stateCounts = collapsed && summary ? Array.from(summary.reduce((acc, entry) => {
                      acc.set(entry.state, (acc.get(entry.state) ?? 0) + 1);
                      return acc;
                    }, new Map<JobState, number>()).entries()) : null;
                    const actionable = !collapsed && (!isCluster || /^\d+(?:_\d+)?$/.test(job.id));
                    const canRetry = job.user === state.connection.user &&
                      (job.retryable ?? (job.runnerType === 'local-process' && job.snapshotId.startsWith('snap-')));
                    return (
                      <tr
                        key={job.id}
                        onClick={() => { if (!collapsed) onSelectJob(job.id); }}
                        className={`cursor-pointer transition-colors ${
                          selected
                            ? 'bg-blue-600/[0.06] dark:bg-blue-500/[0.10]'
                            : 'hover:bg-slate-900/[0.025] dark:hover:bg-white/[0.025]'
                        }`}
                      >
                        <td className="py-2.5 px-4 font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
                          {summary && (
                            <button type="button" aria-expanded={expanded} className="glass-btn px-2 py-1 text-[11px] mr-2"
                              onClick={(event) => {
                                event.stopPropagation();
                                setExpandedArrays((current) => {
                                  const next = new Set(current);
                                  if (expanded) next.delete(key);
                                  else next.add(key);
                                  return next;
                                });
                              }}>
                              #{key.slice(6)} · {summary.length} rows {expanded ? '−' : '+'}
                            </button>
                          )}
                          {!collapsed && '#' + job.id}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {job.name}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {job.user} · {job.script}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          {stateCounts ? stateCounts.map(([status, count]) => (
                            <div key={status}><JobStateLabel state={status} /> · {count}</div>
                          )) : <JobStateLabel state={job.state} />}
                          {!collapsed && rowProgress && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                              {rowProgress.label}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToSnapshot(job.snapshotId);
                            }}
                            className="font-mono text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                          >
                            {job.snapshotId}
                          </button>
                        </td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {!collapsed && <div>{job.node}</div>}
                          {!collapsed && <div className="flex flex-wrap gap-1">
                            {(job.resourceLabels?.length ? job.resourceLabels : job.runnerType === 'local-process'
                              ? ['CPU/Local'] : job.gpus ? [job.gpus + '× ' + job.gpuType.split('-')[0]] : []).map((label) => (
                              <span key={label} className="rounded bg-slate-500/10 px-1.5 py-0.5 text-[11px]">{label}</span>
                            ))}
                          </div>}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          <div>{job.runtime}</div>
                          <div className="text-[11px] text-slate-400 dark:text-slate-500">
                            {job.estimatedStart}
                          </div>
                        </td>
                        <td
                          className="py-2.5 px-4 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center gap-1.5">
                            {actionable && queueIsFresh && (job.state === 'RUNNING' || job.state === 'PENDING') && (
                              <button
                                type="button"
                                onClick={() => onCancelJob(job)}
                                className="glass-btn-danger px-2.5 py-1 text-[11px] cursor-pointer"
                              >
                                <Square className="w-3 h-3 fill-current" />
                                <span>Cancel</span>
                              </button>
                            )}
                            {actionable && canRetry && (
                              <button
                                type="button"
                                onClick={() => onResubmitJob(job)}
                                className="glass-btn px-2.5 py-1 text-[11px] cursor-pointer"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Resubmit</span>
                              </button>
                            )}
                            {actionable && <button
                              type="button"
                              onClick={() => onCloneJob(job)}
                              className="glass-btn px-2.5 py-1 text-[11px] cursor-pointer"
                            >
                              Clone
                            </button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredJobs.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
                        {windowsWorkspace ? 'Job submission requires a Slurm cluster.' : 'No jobs in queue yet. Click Submit Job in the header to freeze a code snapshot and run a script.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {selectedJob && (
            <div className="glass-surface rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-900/[0.07] dark:border-white/[0.07] flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-mono text-sm font-semibold text-slate-950 dark:text-white">
                    Job #{selectedJob.id} · {selectedJob.name}
                  </span>
                  <JobStateLabel state={selectedJob.state} />
                  <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                    {selectedJob.runnerType === 'local-process'
                      ? selectedJob.snapshotId
                      : [selectedJob.partition, ...(selectedJob.resourceLabels ?? []), selectedJob.snapshotId].join(' · ')}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <div className="flex items-center p-0.5 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
                    <button
                      type="button"
                      onClick={() => setInspectorTab('logs')}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                        inspectorTab === 'logs'
                          ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      Live Logs
                    </button>
                    <button
                      type="button"
                      onClick={() => setInspectorTab('script')}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                        inspectorTab === 'script'
                          ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {selectedJob.runnerType === 'local-process' ? 'Entry Script' : 'Slurm Script'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setInspectorTab('diagnose')}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer ${
                        inspectorTab === 'diagnose'
                          ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-xs'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      <span>Failure Helper</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => onCopyShareLink(`?panel=jobs&job=${encodeURIComponent(selectedJob.id)}`)}
                    className="glass-btn px-2.5 py-1.5 text-xs cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Link</span>
                  </button>
                </div>
              </div>

              {selectedJob.failureReason && (
                <div className="px-4 py-2.5 bg-red-500/[0.08] border-b border-red-500/20 flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-red-800 dark:text-red-200">
                    <span className="font-semibold">Failure summary: </span>
                    {selectedJob.failureReason}
                  </div>
                  <button
                    type="button"
                    onClick={() => runFailureHelper()}
                    disabled={diagnosing}
                    className="glass-btn-primary px-3 py-1.5 text-xs cursor-pointer"
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    <span>{diagnosing ? 'Checking...' : 'Explain Failure'}</span>
                  </button>
                </div>
              )}

              {detectedProgress && (
                <div className="px-4 py-2.5 border-b border-slate-900/[0.06] dark:border-white/[0.06] flex items-center gap-4">
                  <span className="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300 shrink-0">
                    {detectedProgress.label}
                  </span>
                  <div className="flex-1 h-2 rounded-full bg-slate-900/[0.07] dark:bg-white/[0.08] overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        selectedJob.state === 'FAILED'
                          ? 'bg-red-500'
                          : 'bg-blue-600 dark:bg-blue-400'
                      }`}
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round((detectedProgress.current / Math.max(1, detectedProgress.total)) * 100)
                        )}%`,
                      }}
                    />
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                    ETA {detectedProgress.eta}
                  </span>
                </div>
              )}

              {inspectorTab === 'logs' && selectedArray && (
                <p className="p-4 text-sm text-slate-600 dark:text-slate-300">
                  View individual Slurm task logs over SSH. For jobs submitted through GridHelm, look in the run directory under .hub/runs/.
                </p>
              )}
              {inspectorTab === 'logs' && !selectedArray && (
                <div className="p-4 space-y-3">
                  <div className="relative max-w-xs">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={logSearch}
                      onChange={(e) => setLogSearch(e.target.value)}
                      placeholder="Filter log lines..."
                      className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-slate-900/[0.04] dark:bg-white/[0.05] border border-slate-900/[0.08] dark:border-white/[0.08] focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                    />
                  </div>
                  {selectedJob.logs.length > 0 && <button type="button" className="glass-btn px-2 py-1 text-xs"
                    onClick={() => {
                      const url = URL.createObjectURL(new Blob([selectedJob.logs.slice(-200).map(plainLog).join('\n')], { type: 'text/plain' }));
                      const link = document.createElement('a');
                      link.href = url;
                      link.download = 'gridhelm-log-tail.txt';
                      link.click();
                      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }}>Download log tail</button>}
                  <div className="rounded-xl bg-slate-950 text-slate-200 p-3.5 font-mono text-xs leading-6 max-h-64 overflow-y-auto space-y-0.5 border border-slate-800">
                    {filteredLogs.map((line, i) => {
                      const isErr =
                        line.includes('Error') ||
                        line.includes('error') ||
                        line.includes('Traceback') ||
                        line.includes('EXITED') ||
                        line.includes('TIME LIMIT');
                      return (
                        <div
                          key={i}
                          className={
                            isErr
                              ? 'text-red-300 bg-red-500/15 px-2 -mx-2 rounded'
                              : 'text-slate-200'
                          }
                        >
                          <span className="whitespace-pre-wrap break-words">{colorLog(line)}</span>
                        </div>
                      );
                    })}
                    {filteredLogs.length === 0 && (
                      <div className="text-slate-500">No log lines available yet.</div>
                    )}
                    <div ref={logEndRef} />
                  </div>
                </div>
              )}

              {inspectorTab === 'script' && (
                <div className="p-4">
                  <pre className="rounded-xl bg-slate-950 text-slate-100 p-4 font-mono text-xs leading-relaxed overflow-x-auto border border-slate-800">
                    {selectedJob.runnerType === 'local-process' ? selectedJob.script : selectedJob.slurmScript}
                  </pre>
                </div>
              )}

              {inspectorTab === 'diagnose' && (
                <div className="p-4 space-y-4">
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={question}
                      onChange={(e) => setQuestion(e.target.value)}
                      placeholder="Check OOM, time limit, cancelled reason, or Python error..."
                      className="flex-1 px-3 py-2 text-xs rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                    />
                    <button
                      type="button"
                      onClick={() => runFailureHelper()}
                      disabled={diagnosing}
                      className="glass-btn-primary px-4 py-2 text-xs cursor-pointer disabled:opacity-50"
                    >
                      <Wrench className="w-3.5 h-3.5" />
                      <span>{diagnosing ? 'Analyzing...' : 'Analyze Job'}</span>
                    </button>
                  </div>

                  {diagnosisError && diagnosisError.jobId === selectedJob.id && (
                    <div className="rounded-xl p-3.5 bg-red-500/[0.08] border border-red-500/20 text-xs text-red-800 dark:text-red-200">
                      {diagnosisError.message}
                    </div>
                  )}

                  {diagnosisResult && diagnosisResult.jobId === selectedJob.id && (
                    <div className="rounded-xl p-4 bg-slate-900/[0.03] dark:bg-white/[0.03] border border-slate-900/[0.08] dark:border-white/[0.08] space-y-2">
                      <div className="text-xs font-semibold text-slate-900 dark:text-white">
                        {diagnosisResult.category}
                      </div>
                      <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                        {diagnosisResult.analysis}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
