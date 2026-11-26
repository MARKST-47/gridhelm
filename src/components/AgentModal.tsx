import { useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Check, Copy, Download, X } from 'lucide-react';
import { CLUSTER_AGENT_PY } from '../data/agentScript';

interface AgentModalProps {
  open: boolean;
  host: string;
  user: string;
  sshPort?: number;
  jumpHost?: string;
  windowsWorkspace?: boolean;
  onClose: () => void;
}

export function AgentModal({ open, host, user, sshPort = 22, jumpHost, windowsWorkspace, onClose }: AgentModalProps) {
  const [copied, setCopied] = useState(false);

  const sshCommand = windowsWorkspace
    ? `scp${sshPort === 22 ? '' : ` -P ${sshPort}`}${jumpHost ? ` -J ${jumpHost}` : ''} cluster_agent.py ${user}@${host}:cluster_agent.py`
    : `ssh -o ServerAliveInterval=30 -L 5000:127.0.0.1:5000 ${user}@${host} "GRIDHELM_WORKSPACE=~/project/workspaces/${user} python3 ~/bin/cluster_agent.py"`;

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(sshCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-950/45 backdrop-blur-sm"
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 w-full max-w-3xl glass-surface rounded-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-900/[0.08] dark:border-white/[0.08]">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                  GridHelm cluster_agent.py · Zero-Dependency Python 3
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Standard library only · No root required · Under 30 MB RAM over single SSH stdio stream
                </p>
              </div>
              <button type="button" onClick={onClose} className="glass-btn p-2 cursor-pointer" aria-label="Close modal">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  {windowsWorkspace ? 'Upload the downloaded agent from its folder' : 'Single Reused SSH Tunnel + Agent Launch'}
                </span>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-3 py-2 rounded-lg bg-slate-950 text-slate-100 text-xs font-mono overflow-x-auto border border-slate-800">
                    {sshCommand}
                  </code>
                  <button type="button" onClick={copyCommand} className="glass-btn px-3 py-2 text-xs cursor-pointer">
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

              <pre className="p-4 rounded-xl bg-slate-950 text-slate-100 text-xs font-mono leading-relaxed max-h-80 overflow-auto border border-slate-800">
                {CLUSTER_AGENT_PY}
              </pre>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-900/[0.08] dark:border-white/[0.08]">
                <button type="button" onClick={onClose} className="glass-btn px-4 py-2 text-xs cursor-pointer">
                  Close
                </button>
                <a
                  href="/api/cluster/agent.py"
                  download="cluster_agent.py"
                  className="glass-btn-primary px-4 py-2 text-xs"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download cluster_agent.py</span>
                </a>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
