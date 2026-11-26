import { useMemo, useState } from 'react';
import { Award, Check, Copy, ExternalLink, FileSpreadsheet, Image as ImageIcon, MessageSquarePlus, Search } from 'lucide-react';
import type { ClusterState, ExperimentRun } from '../types/cluster';
import { LossChart } from './LossChart';

interface ResultsPanelProps {
  state: ClusterState;
  selectedRunId: string;
  onSelectRun: (id: string) => void;
  onToggleBest: (run: ExperimentRun) => Promise<void>;
  onAddNote: (run: ExperimentRun, text: string) => Promise<boolean>;
  onToggleMlflowTunnel: () => void;
  onJumpToJob: (jobId: string) => void;
  onJumpToSnapshot: (snapshotId: string) => void;
  onCopyShareLink: (url: string) => void;
}

const runStatusLabels: Record<ExperimentRun['status'], string> = {
  FINISHED: 'Finished',
  RUNNING: 'Running',
  FAILED: 'Failed',
  PENDING: 'Queued',
  UNKNOWN: 'Unknown',
};

export function ResultsPanel({
  state,
  selectedRunId,
  onSelectRun,
  onToggleBest,
  onAddNote,
  onToggleMlflowTunnel,
  onJumpToJob,
  onJumpToSnapshot,
  onCopyShareLink,
}: ResultsPanelProps) {
  const [search, setSearch] = useState('');
  const [manualCompareIds, setManualCompareIds] = useState<string[] | null>(null);
  const [chartMetric, setChartMetric] = useState<'valLoss' | 'trainLoss' | 'throughput'>('valLoss');
  const [noteDraft, setNoteDraft] = useState('');
  const [copiedHelper, setCopiedHelper] = useState(false);

  const filteredRuns = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return state.runs;
    return state.runs.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.id.toLowerCase().includes(q) ||
        r.user.toLowerCase().includes(q) ||
        r.snapshotId.toLowerCase().includes(q)
    );
  }, [state.runs, search]);

  const activeRun =
    state.runs.find((r) => r.id === selectedRunId) || filteredRuns[0] || state.runs[0];
  const canAnnotate = state.connection.mode === 'local' || Boolean(activeRun?.recordKey);

  const compareIds = useMemo(() => {
    if (manualCompareIds !== null) {
      const valid = manualCompareIds.filter((id) => state.runs.some((r) => r.id === id));
      if (valid.length > 0) return valid;
    }
    return state.runs.slice(0, 2).map((r) => r.id);
  }, [manualCompareIds, state.runs]);

  const comparedRuns = useMemo(() => {
    const matched = state.runs.filter((r) => compareIds.includes(r.id));
    return matched.length > 0 ? matched : activeRun ? [activeRun] : [];
  }, [state.runs, compareIds, activeRun]);

  const paramKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const r of comparedRuns) {
      for (const k of Object.keys(r.params)) {
        if (k !== 'snapshot') keys.add(k);
      }
    }
    return Array.from(keys);
  }, [comparedRuns]);

  const bestMetrics = useMemo(() => {
    const measured = comparedRuns.filter((run) => run.series.length > 0);
    if (measured.length < 2) return null;
    return {
      minVal: Math.min(...measured.map((r) => r.metrics.valLoss)),
      minTrain: Math.min(...measured.map((r) => r.metrics.trainLoss)),
      minPpl: Math.min(...measured.map((r) => r.metrics.perplexity)),
      maxTput: Math.max(...measured.map((r) => r.metrics.tokensPerSec)),
    };
  }, [comparedRuns]);

  const toggleCompare = (id: string) => {
    const current = compareIds;
    if (current.includes(id)) {
      if (current.length > 1) {
        setManualCompareIds(current.filter((x) => x !== id));
      }
      return;
    }
    if (current.length >= 4) {
      setManualCompareIds([...current.slice(1), id]);
    } else {
      setManualCompareIds([...current, id]);
    }
  };

  const handleNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRun || !canAnnotate || !noteDraft.trim()) return;
    const submittedDraft = noteDraft;
    if (await onAddNote(activeRun, submittedDraft.trim())) {
      setNoteDraft((current) => current === submittedDraft ? '' : current);
    }
  };

  const oneLineHelper = 'print(f"train_loss={loss:.6f} val_loss={val:.6f}", flush=True)';

  const copyHelper = async () => {
    try {
      await navigator.clipboard.writeText(oneLineHelper);
      setCopiedHelper(true);
      setTimeout(() => setCopiedHelper(false), 1800);
    } catch {}
  };

  const renderCsvPreview = (csvText: string) => {
    const rows = csvText
      .trim()
      .split('\n')
      .map((line) => line.split(','));
    const headers = rows[0] || [];
    const body = rows.slice(1);
    return (
      <div className="overflow-x-auto rounded-lg border border-slate-900/[0.07] dark:border-white/[0.07]">
        <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
          <thead>
            <tr className="bg-slate-900/[0.03] dark:bg-white/[0.04] border-b border-slate-900/[0.07] dark:border-white/[0.07]">
              {headers.map((h, i) => (
                <th key={i} className="px-3 py-2 font-semibold text-slate-600 dark:text-slate-300">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-900/[0.05] dark:divide-white/[0.05]">
            {body.map((r, rIdx) => (
              <tr key={rIdx}>
                {r.map((cell, cIdx) => (
                  <td key={cIdx} className="px-3 py-1.5 text-slate-700 dark:text-slate-300">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const renderPlotPreview = (points: number[], caption: string) => {
    const w = 420;
    const h = 110;
    const min = Math.min(...points);
    const max = Math.max(...points, min + 0.1);
    const coords = points
      .map((v, i) => {
        const x = 16 + (i / Math.max(1, points.length - 1)) * (w - 32);
        const y = h - 16 - ((v - min) / (max - min)) * (h - 32);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    return (
      <div className="p-3 rounded-lg border border-slate-900/[0.07] dark:border-white/[0.07] bg-white/60 dark:bg-[#0B0F17]/60 space-y-2">
        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
          <ImageIcon className="w-3.5 h-3.5" />
          <span>{caption}</span>
        </div>
        <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-24">
          <polyline
            fill="none"
            stroke="#2563EB"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={coords}
          />
          {points.map((v, i) => {
            const x = 16 + (i / Math.max(1, points.length - 1)) * (w - 32);
            const y = h - 16 - ((v - min) / (max - min)) * (h - 32);
            return <circle key={i} cx={x} cy={y} r="3" fill="#2563EB" />;
          })}
        </svg>
      </div>
    );
  };

  const baselineRun = comparedRuns[0];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full sm:w-72">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search runs, snapshots, users..."
            className="w-full pl-8 pr-3 py-2 text-xs rounded-lg glass-surface focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center p-1 rounded-lg bg-slate-900/[0.05] dark:bg-white/[0.05]">
            {([
              { id: 'valLoss', label: 'Val Loss' },
              { id: 'trainLoss', label: 'Train Loss' },
              { id: 'throughput', label: 'Tokens/sec' },
            ] as const).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setChartMetric(m.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium cursor-pointer whitespace-nowrap ${
                  chartMetric === m.id
                    ? 'bg-white dark:bg-[#1D2535] text-slate-950 dark:text-white shadow-sm'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={onToggleMlflowTunnel}
            className={`px-3 py-2 text-xs cursor-pointer ${
              state.connection.mlflowTunnelOpen ? 'glass-btn-primary' : 'glass-btn'
            }`}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>
              {state.connection.mlflowTunnelOpen ? 'MLflow Tunnel Active (:5000)' : 'Open MLflow'}
            </span>
          </button>
        </div>
      </div>

      {/* Built-in Mini Charts + Side-by-Side Comparison */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-stretch">
        <div className="xl:col-span-6 glass-surface rounded-xl p-4 flex flex-col justify-between gap-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-950 dark:text-white">
              Run Curve Comparison
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Comparing {comparedRuns.length} run(s) · Check up to 4 runs below to overlay
            </p>
          </div>
          <LossChart runs={comparedRuns} metricKey={chartMetric} />
          <div className="pt-2 border-t border-slate-900/[0.06] dark:border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <code className="font-mono text-slate-600 dark:text-slate-400 truncate max-w-full sm:max-w-[75%]">
              {oneLineHelper}
            </code>
            <button type="button" onClick={copyHelper} className="glass-btn px-2.5 py-1 text-[11px] cursor-pointer">
              {copiedHelper ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              <span>{copiedHelper ? 'Copied' : 'Copy Helper'}</span>
            </button>
          </div>
        </div>

        <div className="xl:col-span-6 glass-surface rounded-xl p-4 overflow-x-auto">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h2 className="font-display text-sm font-semibold text-slate-950 dark:text-white">
              Side-by-Side Run Comparison
            </h2>
            {state.runs.length >= 2 && (
              <button
                type="button"
                onClick={() => setManualCompareIds(null)}
                className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              >
                Compare Latest 2
              </button>
            )}
          </div>
          {comparedRuns.length > 0 ? (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-900/[0.07] dark:border-white/[0.07] text-slate-500 dark:text-slate-400">
                  <th className="py-2 pr-3 font-medium">Metric / Param</th>
                  {comparedRuns.map((r, idx) => (
                    <th key={r.id} className="py-2 px-2 font-mono font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                      {r.id}
                      {idx === 0 && comparedRuns.length > 1 && (
                        <span className="ml-1 font-sans text-[10px] font-normal text-slate-400">
                          (base)
                        </span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-900/[0.05] dark:divide-white/[0.05] font-mono tabular-nums">
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Status</td>
                  {comparedRuns.map((run) => (
                    <td key={run.id} className="py-2 px-2 text-slate-700 dark:text-slate-300">{runStatusLabels[run.status]}</td>
                  ))}
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Val Loss</td>
                  {comparedRuns.map((r, idx) => {
                    const measured = r.series.length > 0;
                    const isBest = measured && bestMetrics && r.metrics.valLoss === bestMetrics.minVal;
                    const delta = measured && idx > 0 && baselineRun?.series.length ? r.metrics.valLoss - baselineRun.metrics.valLoss : null;
                    return (
                      <td
                        key={r.id}
                        className={`py-2 px-2 font-semibold whitespace-nowrap ${
                          isBest ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {measured ? r.metrics.valLoss.toFixed(3) : '—'}
                        {delta !== null && delta !== 0 && (
                          <span className="ml-1 text-[10px] font-normal opacity-80">
                            ({delta > 0 ? `+${delta.toFixed(3)}` : delta.toFixed(3)})
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Train Loss</td>
                  {comparedRuns.map((r) => {
                    const isBest = r.series.length > 0 && bestMetrics && r.metrics.trainLoss === bestMetrics.minTrain;
                    return (
                      <td
                        key={r.id}
                        className={`py-2 px-2 ${
                          isBest ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {r.series.length ? r.metrics.trainLoss.toFixed(3) : '—'}
                      </td>
                    );
                  })}
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Perplexity</td>
                  {comparedRuns.map((r) => {
                    const isBest = r.series.length > 0 && bestMetrics && r.metrics.perplexity === bestMetrics.minPpl;
                    return (
                      <td
                        key={r.id}
                        className={`py-2 px-2 ${
                          isBest ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {r.series.length ? r.metrics.perplexity.toFixed(2) : '—'}
                      </td>
                    );
                  })}
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Throughput</td>
                  {comparedRuns.map((r) => {
                    const measured = r.series.length > 0 && r.metrics.tokensPerSec > 0;
                    const isBest = measured && bestMetrics && r.metrics.tokensPerSec === bestMetrics.maxTput;
                    return (
                      <td
                        key={r.id}
                        className={`py-2 px-2 whitespace-nowrap ${
                          isBest ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {measured ? r.metrics.tokensPerSec.toLocaleString() + ' tok/s' : '—'}
                      </td>
                    );
                  })}
                </tr>
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Duration</td>
                  {comparedRuns.map((r) => (
                    <td key={r.id} className="py-2 px-2 text-slate-700 dark:text-slate-300">
                      {r.duration}
                    </td>
                  ))}
                </tr>
                {paramKeys.map((k) => (
                  <tr key={k}>
                    <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400 capitalize">
                      {k.replace(/_/g, ' ')}
                    </td>
                    {comparedRuns.map((r) => (
                      <td key={r.id} className="py-2 px-2 text-slate-700 dark:text-slate-300">
                        {r.params[k] !== undefined ? String(r.params[k]) : '—'}
                      </td>
                    ))}
                  </tr>
                ))}
                <tr>
                  <td className="py-2 pr-3 font-sans text-slate-500 dark:text-slate-400">Code Snapshot</td>
                  {comparedRuns.map((r) => (
                    <td key={r.id} className="py-2 px-2">
                      <button
                        type="button"
                        onClick={() => onJumpToSnapshot(r.snapshotId)}
                        className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                      >
                        {r.snapshotId}
                      </button>
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400 py-8 text-center">
              Run metrics and side-by-side comparisons will appear here as jobs log train/val loss.
            </p>
          )}
        </div>
      </div>

      {/* Runs List + Selected Run Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 glass-surface rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-900/[0.07] dark:border-white/[0.07] text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center justify-between">
            <span>Experiment Runs (Newest First)</span>
            <span className="text-[11px] font-normal text-slate-400">Check to compare</span>
          </div>
          <div className="divide-y divide-slate-900/[0.05] dark:divide-white/[0.05]">
            {filteredRuns.map((run) => {
              const selected = activeRun?.id === run.id;
              const isCompared = compareIds.includes(run.id);
              return (
                <div
                  key={run.id}
                  onClick={() => onSelectRun(run.id)}
                  className={`px-4 py-3 flex items-center justify-between gap-3 cursor-pointer transition-colors ${
                    selected
                      ? 'bg-blue-600/[0.06] dark:bg-blue-500/[0.10]'
                      : 'hover:bg-slate-900/[0.025] dark:hover:bg-white/[0.025]'
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <input
                      type="checkbox"
                      checked={isCompared}
                      onChange={() => toggleCompare(run.id)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`Compare ${run.name}`}
                      className="mt-1 rounded border-slate-300 dark:border-slate-700 text-blue-600 cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {run.name}
                        </span>
                        {run.isBest && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 shrink-0">
                            <Award className="w-3 h-3" />
                            <span>Best</span>
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                        {run.id} · Job #{run.jobId} · {runStatusLabels[run.status]} · {run.user} · {run.startedAt}
                      </div>
                    </div>
                  </div>
                  <div className="text-right font-mono tabular-nums shrink-0">
                    <div className="text-xs font-semibold text-slate-900 dark:text-white">
                      {run.series.length ? run.metrics.valLoss.toFixed(3) : '—'}
                    </div>
                    <div className="text-[11px] text-slate-400 dark:text-slate-500">val_loss</div>
                  </div>
                </div>
              );
            })}
            {filteredRuns.length === 0 && (
              <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                No experiment runs recorded yet. Submit a job to automatically track metrics and code snapshots.
              </div>
            )}
          </div>
        </div>

        {activeRun && (
          <div className="lg:col-span-7 glass-surface rounded-xl p-4 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-900/[0.07] dark:border-white/[0.07]">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                    {activeRun.name}
                  </h3>
                  <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                    {activeRun.id}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mt-1">
                  <button
                    type="button"
                    onClick={() => onJumpToJob(activeRun.jobId)}
                    className="font-mono text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    Job #{activeRun.jobId}
                  </button>
                  <span>·</span>
                  <button
                    type="button"
                    onClick={() => onJumpToSnapshot(activeRun.snapshotId)}
                    className="font-mono text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    {activeRun.snapshotId}
                  </button>
                  <span>·</span>
                  <span className="font-mono tabular-nums">{activeRun.duration}</span>
                  <span>·</span>
                  <span>{runStatusLabels[activeRun.status]}</span>
                </div>
                {activeRun.statusDetail && (
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-300">{activeRun.statusDetail}</p>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onCopyShareLink(`?panel=results&run=${activeRun.id}`)}
                  className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>Share</span>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleBest(activeRun)}
                  disabled={!canAnnotate}
                  className={`px-3 py-1.5 text-xs cursor-pointer ${
                    activeRun.isBest ? 'glass-btn-primary' : 'glass-btn'
                  }`}
                >
                  <Award className="w-3.5 h-3.5" />
                  <span>{activeRun.isBest ? 'Marked Best' : 'Mark as Best'}</span>
                </button>
              </div>
            </div>

            <div className="space-y-3">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                <FileSpreadsheet className="w-3.5 h-3.5 text-slate-400" />
                <span>Artifacts &amp; Inline Previews</span>
              </div>
              {activeRun.artifacts.map((art) => (
                <div key={art.name} className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-mono font-medium text-slate-800 dark:text-slate-200">
                      {art.name}
                    </span>
                    <span className="text-[11px] font-mono text-slate-400">{art.size}</span>
                  </div>
                  {art.type === 'csv' ? (
                    renderCsvPreview(art.preview)
                  ) : art.type === 'plot' && art.plotPoints ? (
                    renderPlotPreview(art.plotPoints, art.preview)
                  ) : (
                    <pre className="p-3 rounded-lg bg-slate-900/[0.04] dark:bg-white/[0.04] font-mono text-xs text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
                      {art.preview}
                    </pre>
                  )}
                </div>
              ))}
            </div>

            <div className="pt-3 border-t border-slate-900/[0.07] dark:border-white/[0.07] space-y-3">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                {state.connection.mode === 'ssh' ? 'Private Run Notes' : 'Run Notes'}
              </div>
              <form onSubmit={handleNoteSubmit} className="flex gap-2">
                <input
                  type="text"
                  value={noteDraft}
                  maxLength={4000}
                  disabled={!canAnnotate}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  placeholder="Add an observation about this run..."
                  className="flex-1 px-3 py-1.5 text-xs rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                />
                <button
                  type="submit"
                  disabled={!canAnnotate || !noteDraft.trim()}
                  className="glass-btn px-3 py-1.5 text-xs cursor-pointer disabled:opacity-45"
                >
                  <MessageSquarePlus className="w-3.5 h-3.5" />
                  <span>Add Note</span>
                </button>
              </form>
              <div className="space-y-2">
                {activeRun.notes.map((n) => (
                  <div
                    key={n.id}
                    className="p-2.5 rounded-lg bg-slate-900/[0.03] dark:bg-white/[0.03] text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-medium text-slate-800 dark:text-slate-200">{n.author}</span>
                      <span>{n.timestamp}</span>
                    </div>
                    <p className="text-slate-700 dark:text-slate-300">{n.text}</p>
                  </div>
                ))}
                {activeRun.notes.length === 0 && (
                  <p className="text-xs text-slate-400 dark:text-slate-500">
                    No notes recorded on this run yet.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
