import { Menu, Play } from 'lucide-react';
import type { PanelId } from '../types/cluster';

interface TopBarProps {
  activePanel: PanelId;
  onSelectPanel: (panel: PanelId) => void;
  onOpenSubmit?: () => void;
  onToggleMobileMenu: () => void;
}

const NAV_ITEMS: { id: PanelId; label: string }[] = [
  { id: 'code', label: 'Code' },
  { id: 'jobs', label: 'Jobs & GPUs' },
  { id: 'results', label: 'Results' },
  { id: 'team', label: 'Team' },
];

export function TopBar({
  activePanel,
  onSelectPanel,
  onOpenSubmit,
  onToggleMobileMenu,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 flex items-center justify-between gap-8 bg-white/80 dark:bg-[#0E131D]/82 backdrop-blur-xl border-b border-slate-900/[0.08] dark:border-white/[0.08]">
      {/* Zone 1: Single text element wordmark */}
      <div className="flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={onToggleMobileMenu}
          aria-label="Toggle workspace sidebar"
          className="lg:hidden glass-btn p-2 text-slate-700 dark:text-slate-200"
        >
          <Menu className="w-4 h-4" />
        </button>
        <a
          href="#code"
          onClick={(e) => {
            e.preventDefault();
            onSelectPanel('code');
          }}
          className="font-display text-lg font-bold tracking-tight text-slate-950 dark:text-white whitespace-nowrap shrink-0"
        >
          GridHelm
        </a>
      </div>

      {/* Zone 2: 4 single-line text nav links */}
      <nav className="flex items-center gap-5 sm:gap-7 overflow-x-auto no-scrollbar">
        {NAV_ITEMS.map((item) => {
          const active = activePanel === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectPanel(item.id)}
              className={`relative py-4 text-sm font-medium transition-colors duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                active
                  ? 'text-slate-950 dark:text-white'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {item.label}
              {active && (
                <span className="absolute inset-x-0 bottom-0 h-[2px] bg-blue-600 dark:bg-blue-400 rounded-full" />
              )}
            </button>
          );
        })}
      </nav>

      {/* Zone 3: 1 primary CTA button */}
      {onOpenSubmit && <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onOpenSubmit}
          className="glass-btn-primary px-4 py-2 text-xs sm:text-sm cursor-pointer"
        >
          <Play className="w-3.5 h-3.5 fill-current" />
          <span>Submit Job</span>
        </button>
      </div>}
    </header>
  );
}
