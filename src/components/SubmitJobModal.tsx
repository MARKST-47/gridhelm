import { useEffect, useState } from 'react';
import { BookmarkPlus, Play, ShieldCheck, X } from 'lucide-react';
import type { JobPreset, SlurmJob } from '../types/cluster';
import { makeSlurmScript, parseJobRequest } from '../../slurm';

interface SubmitJobModalProps {
  presets: JobPreset[];
  scripts: string[];
  currentBranch: string;
  snapshotStatus: string;
  hasUnsavedChanges: boolean;
  initialClone?: SlurmJob | null;
  localRun: boolean;
  onClose: () => void;
  onSavePreset: (preset: Omit<JobPreset, 'id'>) => Promise<void>;
  onSubmit: (payload: {
    name: string;
    script: string;
    partition: string;
    gpus: number;
    memoryGb: number;
    timeLimit: string;
    customSlurm?: string;
  }) => Promise<boolean>;
}

export function SubmitJobModal({
  presets,
  scripts,
  currentBranch,
  snapshotStatus,
  hasUnsavedChanges,
  initialClone,
  localRun,
  onClose,
  onSavePreset,
  onSubmit,
}: SubmitJobModalProps) {
  const [name, setName] = useState(initialClone ? `${initialClone.name}-v2` : 'train-run');
  const [script, setScript] = useState(initialClone?.script || scripts[0] || 'train.py');
  const [partition, setPartition] = useState(initialClone?.partition || 'gpu-a100');
  const [gpus, setGpus] = useState(initialClone?.gpus || 1);
  const [memoryGb, setMemoryGb] = useState(initialClone?.memoryGb || 64);
  const [timeLimit, setTimeLimit] = useState(initialClone?.timeLimit || '04:00:00');
  const [customSlurm, setCustomSlurm] = useState('');
  const [scriptEditedManually, setScriptEditedManually] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [savingPreset, setSavingPreset] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (localRun || scriptEditedManually) return;
    try {
      setCustomSlurm(makeSlurmScript(parseJobRequest({ name, script, partition, gpus, memoryGb, timeLimit })));
    } catch {
      setCustomSlurm('');
    }
  }, [name, partition, gpus, memoryGb, timeLimit, script, scriptEditedManually, localRun]);

  const applyPreset = (p: JobPreset) => {
    setScriptEditedManually(false);
    setScript(p.script);
    setPartition(p.partition);
    setGpus(p.gpus);
    setMemoryGb(p.memoryGb);
    setTimeLimit(p.timeLimit);
  };

  const handleSavePreset = async () => {
    setSavingPreset(true);
    try {
      await onSavePreset({
        name: localRun ? script : `${gpus} GPU · ${timeLimit.slice(0, 2)}h ${partition === 'gpu-h100' ? 'H100' : 'A100'}`,
        script,
        partition,
        gpus,
        gpuType: partition === 'gpu-h100' ? 'H100-80GB' : 'A100-80GB',
        memoryGb,
        timeLimit,
      });
    } finally {
      setSavingPreset(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !script.trim() || hasUnsavedChanges) return;
    setSubmitting(true);
    try {
      const submitted = await onSubmit({
        name: name.trim(),
        script: script.trim(),
        partition: localRun ? 'local' : partition,
        gpus: localRun ? 1 : gpus,
        memoryGb: localRun ? 64 : memoryGb,
        timeLimit: localRun ? '04:00:00' : timeLimit,
        customSlurm: !localRun && scriptEditedManually ? customSlurm : undefined,
      });
      if (submitted) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={localRun ? 'Run Local Python Job' : 'Submit Slurm Job'}>
          <div
            onClick={onClose}
            className="fixed inset-0 bg-slate-950/45 backdrop-blur-sm animate-fade-in"
          />
          <div
            className="relative z-10 w-full max-w-2xl glass-surface rounded-2xl overflow-hidden animate-modal-in"
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-900/[0.08] dark:border-white/[0.08]">
              <div>
                <h2 className="text-base font-semibold text-slate-950 dark:text-white">
                  {localRun ? 'Run Local Python Job' : 'Submit Slurm Job'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Branch {currentBranch}
                </p>
              </div>
              <button type="button" onClick={onClose} className="glass-btn p-2 cursor-pointer" aria-label="Close modal">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 space-y-5 max-h-[80vh] overflow-y-auto">
              {/* Saved Presets */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Saved Presets</span>
                  <button
                    type="button"
                    onClick={handleSavePreset}
                    disabled={savingPreset}
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                  >
                    <BookmarkPlus className="w-3.5 h-3.5" />
                    <span>{savingPreset ? 'Saving...' : 'Save Current as Preset'}</span>
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {presets.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyPreset(p)}
                      className="glass-btn px-3 py-1.5 text-xs cursor-pointer"
                    >
                      {localRun ? p.script : p.name}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Job Name</span>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                    className="w-full px-3 py-2 text-sm rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Entry Script</span>
                  <input
                    type="text"
                    list="gridhelm-script-list"
                    value={script}
                    onChange={(e) => setScript(e.target.value)}
                    required
                    placeholder="train.py"
                    className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                  />
                  <datalist id="gridhelm-script-list">
                    {scripts.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                </label>

                {!localRun && <>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Partition</span>
                    <input
                      list="slurm-partitions"
                      value={partition}
                      onChange={(e) => setPartition(e.target.value)}
                      className="w-full px-3 py-2 text-sm rounded-lg bg-white/80 dark:bg-[#161D2B] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                    />
                    <datalist id="slurm-partitions">
                      <option value="gpu-a100">gpu-a100 (NVIDIA A100 80GB)</option>
                      <option value="gpu-h100">gpu-h100 (NVIDIA H100 80GB)</option>
                    </datalist>
                  </label>

                  <div className="grid grid-cols-3 gap-2">
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">GPUs</span>
                      <select
                        value={gpus}
                        onChange={(e) => setGpus(Number(e.target.value))}
                        className="w-full px-2.5 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-[#161D2B] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                      >
                        {[1, 2, 4, 8].map((n) => (
                          <option key={n} value={n}>
                            {n}x
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">RAM</span>
                      <select
                        value={memoryGb}
                        onChange={(e) => setMemoryGb(Number(e.target.value))}
                        className="w-full px-2.5 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-[#161D2B] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                      >
                        {[32, 64, 128, 256, 512].map((m) => (
                          <option key={m} value={m}>
                            {m}G
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-xs font-medium text-slate-700 dark:text-slate-300">Time</span>
                      <input
                        type="text"
                        value={timeLimit}
                        onChange={(e) => setTimeLimit(e.target.value)}
                        className="w-full px-2.5 py-2 text-sm font-mono rounded-lg bg-white/80 dark:bg-white/[0.05] border border-slate-900/10 dark:border-white/10 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                      />
                    </label>
                  </div>
                </>}
              </div>

              {!localRun && <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                    Generated SLURM Script (Editable)
                  </span>
                  {scriptEditedManually && (
                    <button
                      type="button"
                      onClick={() => setScriptEditedManually(false)}
                      className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      Reset to generated
                    </button>
                  )}
                </div>
                <textarea
                  value={customSlurm}
                  onChange={(e) => {
                    setScriptEditedManually(true);
                    setCustomSlurm(e.target.value);
                  }}
                  rows={8}
                  spellCheck={false}
                  className="w-full p-3.5 rounded-xl bg-slate-950 text-slate-100 text-xs font-mono leading-relaxed border border-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
                />
              </div>}

              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-900/[0.08] dark:border-white/[0.08]">
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Snapshots files saved in this workspace</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="rounded-md bg-slate-500/10 px-2 py-1 text-xs" title="Only files saved in this workspace are included in the snapshot.">
                    {snapshotStatus}
                  </span>
                  <button type="button" onClick={onClose} className="glass-btn px-4 py-2 text-xs cursor-pointer">
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || hasUnsavedChanges}
                    className="glass-btn-primary px-4 py-2 text-xs cursor-pointer disabled:opacity-60"
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    <span>{submitting ? 'Submitting...' : 'Submit Snapshot & Run'}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
  );
}
