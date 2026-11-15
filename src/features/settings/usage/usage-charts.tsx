'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { formatCompactNumber } from '@/lib/utils/format';

import { OTHER_MODELS_LABEL, type DailySeriesRow } from '@/lib/llm/model-usage';

export interface ModelBarRow {
  model: string;
  promptTokens: number;
  completionTokens: number;
}

interface ChartColors {
  /** One per series, in the order the caller passes them. */
  series: string[];
  grid: string;
  label: string;
  tooltipBg: string;
  tooltipBorder: string;
}

/** Palette slots that exist as tokens; `其他模型` uses the neutral one. */
const SERIES_TOKENS = ['--c1', '--c2', '--c3', '--c4'] as const;

/**
 * Colours come from the design tokens, not from literals: the SVG has to follow
 * the active theme, and a hard-coded series colour would drift from the badges
 * on the same page. The chart is mounted only after this read, because a chart
 * drawn with the previous theme's colours would need a full re-render anyway.
 */
function readColors(): ChartColors {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(name).trim() || 'currentColor';
  return {
    series: SERIES_TOKENS.map(token),
    grid: token('--border'),
    label: token('--muted'),
    tooltipBg: token('--panel'),
    tooltipBorder: token('--border'),
  };
}

const TOOLTIP_STYLE = (colors: ChartColors): CSSProperties => ({
  backgroundColor: colors.tooltipBg,
  border: `1px solid ${colors.tooltipBorder}`,
  borderRadius: 8,
  fontSize: 11,
  color: 'inherit',
});

const AXIS_TICK = (colors: ChartColors) => ({ fill: colors.label, fontSize: 10 });

/**
 * The palette slot for a series index. `noUncheckedIndexedAccess` makes every
 * lookup optional; a fifth series wraps around to the first colour, which stays
 * legible because only the line chart ever exceeds the palette.
 */
const paletteAt = (colors: ChartColors, index: number): string =>
  colors.series[index % colors.series.length] ?? colors.label;

/**
 * The aggregate bucket is not a model: it gets the neutral token and a dashed
 * stroke so it cannot be mistaken for one of the four palette-coloured series.
 * Wrapping the palette would hand it the same colour as the top model.
 */
function seriesColor(colors: ChartColors, name: string, index: number): string {
  return name === OTHER_MODELS_LABEL ? colors.label : paletteAt(colors, index);
}

/**
 * A legend we draw ourselves. Recharts' <Legend> renders its swatch as an <svg>,
 * which the full-width rule below would stretch into a giant block; an HTML
 * legend keeps the swatch a fixed 8px and lets the model id truncate inside the
 * same box as the rest of the page.
 */
function ChartLegend({
  entries,
}: {
  entries: ReadonlyArray<{ label: string; color: string }>;
}) {
  return (
    <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted">
      {entries.map((entry) => (
        <li key={entry.label} className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: entry.color }}
          />
          <span className="truncate" title={entry.label}>
            {entry.label}
          </span>
        </li>
      ))}
    </ul>
  );
}

function useChartColors(): ChartColors | null {
  const [colors, setColors] = useState<ChartColors | null>(null);

  useEffect(() => {
    const sync = () => setColors(readColors());
    sync();

    // The theme is switched by rewriting `data-theme` on <html>; without this
    // the SVG would keep the colours of whichever theme was active on mount.
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  return colors;
}

export interface UsageLineChartProps {
  rows: readonly DailySeriesRow[];
  /** Column name per line; the first four are the palette slots. */
  series: readonly string[];
  /**
   * Axis label per bucket key. The key is the full local day (or hour) so two
   * ranges never collide; the label is the short form to draw (`11-05`, `09:00`).
   */
  labels?: ReadonlyMap<string, string>;
}

/**
 * Daily token volume per model. A line chart answers "did usage spike, and
 * which model caused it", so the x axis is time and the y axis is tokens — not
 * calls, which would flatten a few huge requests into the same height as many
 * small ones.
 */
export function UsageLineChart({ rows, series, labels }: UsageLineChartProps) {
  const colors = useChartColors();
  if (colors === null) return <div aria-hidden className="h-[260px]" />;

  return (
    <div
      role="img"
      aria-label="每日 token 用量折线图"
      className="w-full [&_svg]:h-auto [&_svg]:w-full"
    >
      <LineChart width={760} height={260} data={rows as DailySeriesRow[]} margin={{ right: 12 }}>
        <CartesianGrid stroke={colors.grid} strokeDasharray="3 3" vertical={false} />
        <XAxis
          dataKey="date"
          tick={AXIS_TICK(colors)}
          tickLine={false}
          axisLine={false}
          // 24 hourly points cannot all be labelled; recharts drops ticks that
          // would overlap, which is why `interval` stays at its default here.
          {...(labels === undefined ? {} : { tickFormatter: (key: string) => labels.get(key) ?? key })}
        />
        <YAxis
          tick={AXIS_TICK(colors)}
          tickLine={false}
          axisLine={false}
          width={44}
          tickFormatter={formatCompactNumber}
        />
        <Tooltip
          contentStyle={TOOLTIP_STYLE(colors)}
          formatter={(value) => `${Number(value).toLocaleString('zh-CN')} tokens`}
        />
        {series.map((name, index) => (
          <Line
            key={name}
            type="monotone"
            dataKey={name}
            stroke={seriesColor(colors, name, index)}
            strokeWidth={name === OTHER_MODELS_LABEL ? 1.2 : 1.8}
            {...(name === OTHER_MODELS_LABEL ? { strokeDasharray: '4 3' } : {})}
            dot={false}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
      <ChartLegend
        entries={series.map((name, index) => ({
          label: name,
          color: seriesColor(colors, name, index),
        }))}
      />
    </div>
  );
}

export interface UsageBarChartProps {
  rows: readonly ModelBarRow[];
}

/**
 * Token volume per model, split into input and output. Bars rather than lines
 * because the models are categorical — the comparison is "which model costs the
 * most", not a trend. Horizontal would need rotated labels for long ids, so the
 * chart keeps a vertical layout and truncates the tick text.
 */
export function UsageBarChart({ rows }: UsageBarChartProps) {
  const colors = useChartColors();
  if (colors === null) return <div aria-hidden className="h-[280px]" />;

  const height = Math.max(200, rows.length * 34 + 60);

  return (
    <div
      role="img"
      aria-label="每个模型的 token 用量柱状图"
      className="w-full [&_svg]:h-auto [&_svg]:w-full"
    >
      <BarChart width={760} height={height} data={rows as ModelBarRow[]} margin={{ right: 12 }}>
        <CartesianGrid stroke={colors.grid} strokeDasharray="3 3" vertical={false} />
        <XAxis
          dataKey="model"
          tick={AXIS_TICK(colors)}
          tickLine={false}
          axisLine={false}
          interval={0}
          tickFormatter={(value: string) => (value.length > 18 ? `${value.slice(0, 17)}…` : value)}
        />
        <YAxis
          tick={AXIS_TICK(colors)}
          tickLine={false}
          axisLine={false}
          width={44}
          tickFormatter={formatCompactNumber}
        />
        <Tooltip
          contentStyle={TOOLTIP_STYLE(colors)}
          formatter={(value) => `${Number(value).toLocaleString('zh-CN')} tokens`}
        />
        <Bar
          dataKey="promptTokens"
          name="输入"
          stackId="tokens"
          fill={paletteAt(colors, 0)}
          isAnimationActive={false}
        />
        <Bar
          dataKey="completionTokens"
          name="输出"
          stackId="tokens"
          fill={paletteAt(colors, 1)}
          radius={[4, 4, 0, 0]}
          isAnimationActive={false}
        />
      </BarChart>
      <ChartLegend
        entries={[
          { label: '输入', color: paletteAt(colors, 0) },
          { label: '输出', color: paletteAt(colors, 1) },
        ]}
      />
    </div>
  );
}
