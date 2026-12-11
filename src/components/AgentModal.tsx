import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, X } from 'lucide-react';

interface AgentModalProps {
  host: string;
  user: string;
  sshPort?: number;
  jumpHost?: string;
  windowsWorkspace?: boolean;
  onClose: () => void;
}

const SAFE_SHELL_TOKEN = /^[a-zA-Z0-9._@:/-]+$/;

function shellQuote(value: string): string {
  return SAFE_SHELL_TOKEN.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

export function AgentModal({ host, user, sshPort = 22, jumpHost, windowsWorkspace, onClose }: AgentModalProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [onClose]);

  const rawTarget = user + '@' + host;
  const target = shellQuote(rawTarget);
  const jump = jumpHost ? ' -J ' + shellQuote(jumpHost) : '';
  const port = Number.isInteger(sshPort) && sshPort > 0 && sshPort <= 65535 ? sshPort : 22;
  const upload = 'scp' + (port === 22 ? '' : ' -P ' + port) + jump + ' cluster_agent.py ';
  const sshCommand = windowsWorkspace
    ? upload + shellQuote(rawTarget + ':cluster_agent.py')
    : [
        'ssh' + (port === 22 ? '' : ' -p ' + port) + jump + ' ' + target + " 'mkdir -p ~/bin'",
        upload + shellQuote(rawTarget + ':bin/cluster_agent.py'),
      ].join('\n');

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(sshCommand);
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Set up the SSH agent">
      <div
        onClick={onClose}
        className="fixed inset-0 bg-slate-950/45 backdrop-blur-sm animate-fade-in"
      />
      <div className="relative z-10 w-full max-w-3xl glass-surface rounded-2xl overflow-hidden animate-modal-in">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-900/[0.08] dark:border-white/[0.08]">
          <div>
            <h2 className="text-base font-semibold text-slate-950 dark:text-white">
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
      </div>
    </div>
  );
}
