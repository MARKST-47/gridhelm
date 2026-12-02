import { useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy, Download, X } from 'lucide-react';

interface AgentModalProps {
  host: string;
  user: string;
  sshPort?: number;
  jumpHost?: string;
  windowsWorkspace?: boolean;
  onClose: () => void;
}

export function AgentModal({ host, user, sshPort = 22, jumpHost, windowsWorkspace, onClose }: AgentModalProps) {
  const [copied, setCopied] = useState(false);

  const target = user + '@' + host;
  const jump = jumpHost ? ' -J ' + jumpHost : '';
  const upload = 'scp' + (sshPort === 22 ? '' : ' -P ' + sshPort) + jump + ' cluster_agent.py ' + target;
  const sshCommand = windowsWorkspace ? upload + ':cluster_agent.py' : [
    'ssh' + (sshPort === 22 ? '' : ' -p ' + sshPort) + jump + ' ' + target + " 'mkdir -p ~/bin'",
    upload + ':bin/cluster_agent.py',
  ].join('\n');

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(sshCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-950/45 backdrop-blur-sm"
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 w-full max-w-3xl glass-surface rounded-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-900/[0.08] dark:border-white/[0.08]">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-950 dark:text-white">
                  Set up the SSH agent
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Download the file and upload it from your computer. GridHelm starts it when you connect.
                </p>
              </div>
              <button type="button" onClick={onClose} className="glass-btn p-2 cursor-pointer" aria-label="Close modal">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Run from the folder containing the download
                </span>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-3 py-2 rounded-lg bg-slate-950 text-slate-100 text-xs font-mono whitespace-pre overflow-x-auto border border-slate-800">
                    {sshCommand}
                  </code>
                  <button type="button" onClick={copyCommand} className="glass-btn px-3 py-2 text-xs cursor-pointer">
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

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
  );
}
