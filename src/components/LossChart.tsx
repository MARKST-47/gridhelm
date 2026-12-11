import { useMemo, useState } from 'react';
import type { ExperimentRun } from '../types/cluster';

interface LossChartProps {
  runs: ExperimentRun[];
  metricKey: 'valLoss' | 'trainLoss' | 'throughput';
}

const PALETTE = ['#2563EB', '#16A34A', '#D97706', '#9333EA'];

export function LossChart({ runs, metricKey }: LossChartProps) {
  const [hoverStep, setHoverStep] = useState<number | null>(null);

  const width = 640;
  const height = 220;
  const pad = { top: 18, right: 20, bottom: 32, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const { minX, maxX, minY, maxY, yTicks, xTicks } = useMemo(() => {
    let minStep = Infinity;
    let maxStep = -Infinity;
    let rawMinY = Infinity;
    let rawMaxY = -Infinity;
    let count = 0;
    for (const r of runs) {
      for (const p of r.series) {
        count++;
        if (p.step < minStep) minStep = p.step;
        if (p.step > maxStep) maxStep = p.step;
        const y = p[metricKey];
        if (y < rawMinY) rawMinY = y;
        if (y > rawMaxY) rawMaxY = y;
      }
    }
    if (count === 0) {
      return { minX: 0, maxX: 1000, minY: 0, maxY: 3, yTicks: [0, 1, 2, 3], xTicks: [0, 500, 1000] };
    }
    if (maxStep < minStep + 100) maxStep = minStep + 100;
    const span = Math.max(0.1, rawMaxY - rawMinY);
    const lo = Math.max(0, rawMinY - span * 0.12);
    const hi = rawMaxY + span * 0.12;
    const yt = [0, 1, 2, 3].map((i) => lo + ((hi - lo) * i) / 3);
    const xt = [0, 1, 2, 3, 4].map((i) => Math.round(minStep + ((maxStep - minStep) * i) / 4));
    return { minX: minStep, maxX: maxStep, minY: lo, maxY: hi, yTicks: yt, xTicks: xt };
  }, [runs, metricKey]);

  const scaleX = (x: number) => pad.left + ((x - minX) / Math.max(1, maxX - minX)) * plotW;
  const scaleY = (y: number) => pad.top + plotH - ((y - minY) / Math.max(0.0001, maxY - minY)) * plotH;

  const formatY = (val: number) => {
    if (metricKey === 'throughput') return `${Math.round(val / 1000)}k`;
    return val.toFixed(2);
  };

  return (
    <div className="w-full select-none">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-4 text-xs">
          {runs.map((run, idx) => (
            <div key={run.id} className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
              <span
                className="inline-block w-3 h-0.5 rounded-full"
                style={{ backgroundColor: PALETTE[idx % PALETTE.length] }}
              />
              <span className="font-medium">{run.name}</span>
              <span className="text-slate-400 dark:text-slate-500 font-mono tabular-nums">{run.id}</span>
            </div>
          ))}
        </div>
        {hoverStep !== null && (
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
            Step {hoverStep}
          </div>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto overflow-visible"
        onMouseLeave={() => setHoverStep(null)}
      >
        {/* Horizontal gridlines */}
        {yTicks.map((tick, idx) => {
          const y = scaleY(tick);
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                className="stroke-slate-200 dark:stroke-slate-800"
                strokeWidth="1"
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-slate-400 dark:fill-slate-500 text-[10px] font-mono tabular-nums"
              >
                {formatY(tick)}
              </text>
            </g>
          );
        })}

        {/* X axis ticks */}
        {xTicks.map((tick, idx) => {
          const x = scaleX(tick);
          return (
            <text
              key={idx}
              x={x}
              y={height - 8}
              textAnchor="middle"
              className="fill-slate-400 dark:fill-slate-500 text-[10px] font-mono tabular-nums"
            >
              {tick}
            </text>
          );
        })}

        {/* Series paths */}
        {runs.map((run, rIdx) => {
          const color = PALETTE[rIdx % PALETTE.length];
          const pts = run.series
            .map((p) => `${scaleX(p.step).toFixed(1)},${scaleY(p[metricKey]).toFixed(1)}`)
            .join(' ');
          return (
            <g key={run.id}>
              {run.series.length > 1 && (
                <polyline
                  fill="none"
                  stroke={color}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={pts}
                />
              )}
              {run.series.map((p) => {
                const cx = scaleX(p.step);
                const cy = scaleY(p[metricKey]);
                const active = hoverStep === p.step;
                return (
                  <g key={`${run.id}-${p.step}`} onMouseEnter={() => setHoverStep(p.step)}>
                    <circle cx={cx} cy={cy} r={10} fill="transparent" className="cursor-pointer" />
                    <circle
                      cx={cx}
                      cy={cy}
                      r={active ? 4.5 : 3}
                      fill={color}
                      className="transition-all duration-150"
                    />
                    {active && (
                      <text
                        x={cx}
                        y={cy - 10}
                        textAnchor="middle"
                        className="fill-slate-900 dark:fill-white text-[10px] font-mono font-semibold tabular-nums"
                      >
                        {formatY(p[metricKey])}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
