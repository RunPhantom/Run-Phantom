import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ChartTooltip, FloatingTooltip, TooltipRow, useChartA11y } from "./ChartFrame";
import { chartKeyStep, columnPath, compact, endpointIndices, linear, niceTicks, slotAt } from "./scale";
import { useElementSize } from "./use-element-size";

export interface StackSeries { id: string; label: string; color: string }

export interface StackBucket {
  key: string | number;
  /** Tooltip heading, e.g. "Today 13:00–14:00". */
  title: string;
  /** Values per series, bottom to top, in the order of `series`. */
  values: readonly number[];
  /** Only part of the bucket lies inside the window; drawn lighter so it does not read as a dip. */
  partial?: boolean;
  /** The values are not known, which is not the same as zero. */
  unknown?: boolean;
  /** Extra tooltip lines below the series values. */
  notes?: readonly string[];
}

const AXIS_MIN_W = 40;
const AXIS_H = 20;
const TOP = 6;
const GAP = 2;
const MAX_COLUMN = 14;
const RADIUS = 2;

/**
 * Stacked columns, one per time bucket. The stack's first series sits on the
 * baseline; later series stack on top, separated by a 2px surface gap. Hover or
 * arrow keys show every series for that bucket; click or Enter calls `onActivate`.
 */
export function StackedBars({ label, buckets, series, axisLabels, width: fixedWidth, height: fixedHeight, minHeight = 160, emptyLabel = "No runs in this window", onActivate, activateHint, activates = "open its runs", format = compact, integer = true }: {
  /** One-sentence summary; the chart's accessible name. */
  label: string;
  buckets: readonly StackBucket[];
  series: readonly StackSeries[];
  /** Labels for the endpoint ticks, indexed like `buckets`. */
  axisLabels: (index: number) => string;
  /** Fixed width in pixels; omit to fill the parent. */
  width?: number;
  /** Fixed plot height; omit to fill the parent's height (at least `minHeight`). */
  height?: number;
  minHeight?: number;
  emptyLabel?: string;
  onActivate?: (index: number) => void;
  /** Pointer hint in the tooltip, e.g. "Click to open these runs"; keyboard users hear "Press Enter to …". */
  activateHint?: string;
  /** Completes "press Enter to …" in the chart's key help. */
  activates?: string;
  /** Axis and tooltip values; counts by default. */
  format?: (value: number) => string;
  /** Whole-number ticks, for counts. Turn off for money. */
  integer?: boolean;
}) {
  const [ref, { width, height: measured }] = useElementSize<HTMLDivElement>(fixedWidth);
  const height = fixedHeight ?? Math.max(minHeight, measured);
  const [active, setActive] = useState<number | null>(null);
  const totals = buckets.map(bucket => bucket.values.reduce((sum, value) => sum + Math.max(0, value), 0));
  const max = Math.max(0, ...totals);
  const ticks = niceTicks(max || 1, 3, integer);
  const top = ticks[ticks.length - 1];
  // Geist Mono at 11px is about 7px per character; money ticks such as "$0.025" outgrow the default gutter.
  const axisW = Math.max(AXIS_MIN_W, Math.max(...ticks.map(tick => format(tick).length)) * 7 + 12);
  const plotW = Math.max(0, width - axisW);
  const plotH = Math.max(0, height - AXIS_H - TOP);
  const y = linear([0, top], [TOP + plotH, TOP]);
  const slot = buckets.length ? plotW / buckets.length : 0;
  const columnW = Math.max(2, Math.min(MAX_COLUMN, slot * 0.5));
  const empty = max === 0;

  const indexAt = (event: MouseEvent<HTMLDivElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left;
    return x < axisW ? null : slotAt(x - axisW, plotW, buckets.length);
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.key === "Enter" || event.key === " ") && active !== null && onActivate) { event.preventDefault(); onActivate(active); return; }
    const next = chartKeyStep(event.key, active, buckets.length);
    if (next === undefined) return;
    if (event.key !== "Escape") event.preventDefault();
    setActive(next);
    // A wide chart sits in a scrolling box. The bar that the keyboard reaches must be in view.
    const scroller = event.currentTarget.parentElement;
    if (next !== null && scroller && scroller.scrollWidth > scroller.clientWidth) scroller.scrollLeft = axisW + slot * (next + 0.5) - scroller.clientWidth / 2;
  };

  const activeBucket = active !== null ? buckets[active] : null;
  const activeX = active !== null ? axisW + slot * (active + 0.5) : 0;
  const activeLabel = activateHint ? activateHint.replace(/^Click/, "Press Enter") : "";
  const a11y = useChartA11y({
    label,
    readout: activeBucket && (!empty || activeBucket.unknown) ? stackReadout(activeBucket, series, onActivate ? activeLabel : "", format) : "",
    hint: empty ? "" : `Use the left and right arrow keys to read each bar${onActivate ? `; press Enter to ${activates}` : ""}.`,
  });

  const tooltip = (children: ReactNode) => fixedWidth ? <FloatingTooltip chart={ref} x={activeX}>{children}</FloatingTooltip> : <ChartTooltip x={activeX} width={width}>{children}</ChartTooltip>;
  const tickLabel = (tick: number) => <text key={`label-${tick}`} x={axisW - 8} y={y(tick)} dy="0.32em" textAnchor="end" className="fill-[color:var(--rp-chart-axis)] font-mono text-11 tabular-nums">{format(tick)}</text>;

  return (
    <div
      ref={ref}
      className="relative select-none outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-[color:var(--rp-focus)]"
      style={{ ...(fixedHeight ? { height: fixedHeight } : { height: "100%", minHeight }), ...(fixedWidth ? { width: fixedWidth } : {}) }}
      tabIndex={buckets.length ? 0 : -1}
      {...a11y.rootProps}
      aria-keyshortcuts="ArrowLeft ArrowRight Home End Enter"
      onPointerMove={event => setActive(indexAt(event))}
      onPointerLeave={() => setActive(null)}
      onBlur={() => setActive(null)}
      onKeyDown={key}
      onClick={event => {
        // A finger does not move over the chart before it taps, so the bar comes from the tap itself.
        const index = indexAt(event);
        if (index === null || !onActivate) return;
        onActivate(index);
        if ((event.nativeEvent as globalThis.PointerEvent).pointerType === "touch") setActive(null);
      }}
      data-stacked-bars
    >
      {/* A wide chart scrolls sideways. Its scale stays in view. */}
      {fixedWidth && <div aria-hidden="true" className="pointer-events-none sticky left-0 z-[1] h-0 w-0">
        <svg width={axisW - 4} height={TOP + plotH + 6} className="absolute left-0 top-0 bg-rp-surface">{ticks.map(tickLabel)}</svg>
      </div>}
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true" focusable="false" className="block" style={{ cursor: onActivate && !empty ? "pointer" : undefined }}>
          {ticks.map(tick => (
            <g key={tick}>
              <line x1={axisW} x2={width} y1={y(tick)} y2={y(tick)} stroke="var(--rp-chart-grid)" strokeWidth={1} shapeRendering="crispEdges" />
              {!fixedWidth && tickLabel(tick)}
            </g>
          ))}
          {active !== null && !empty && (
            <rect x={axisW + slot * active} y={TOP} width={slot} height={plotH} fill="var(--rp-chart-hover)" />
          )}
          {buckets.map((bucket, index) => {
            const x = axisW + slot * index + (slot - columnW) / 2;
            let base = 0;
            const visible = bucket.values.map((value, seriesIndex) => ({ value: Math.max(0, value), seriesIndex })).filter(item => item.value > 0);
            return (
              <g key={bucket.key} opacity={bucket.partial ? 0.55 : 1} data-bucket={index} data-partial={bucket.partial ? "true" : undefined}>
                {visible.map((item, order) => {
                  const y0 = y(base);
                  base += item.value;
                  const y1 = y(base);
                  const isTop = order === visible.length - 1;
                  const gapBelow = order > 0 ? GAP : 0;
                  const h = Math.max(1, y0 - y1 - gapBelow);
                  const d = isTop ? columnPath(x, y1, columnW, h, RADIUS) : `M${x},${y1}h${columnW}v${h}h${-columnW}Z`;
                  return <path key={series[item.seriesIndex]?.id ?? item.seriesIndex} d={d} fill={series[item.seriesIndex]?.color} />;
                })}
              </g>
            );
          })}
          <line x1={axisW} x2={width} y1={TOP + plotH} y2={TOP + plotH} stroke="var(--rp-chart-baseline)" strokeWidth={1} shapeRendering="crispEdges" />
          {endpointIndices(buckets.length).map((index, position, all) => (
            <text
              key={index}
              x={axisW + slot * (index + 0.5)}
              y={height - 4}
              textAnchor={position === 0 && all.length > 1 ? "start" : position === all.length - 1 && all.length > 1 ? "end" : "middle"}
              dx={position === 0 && all.length > 1 ? -slot / 2 : position === all.length - 1 && all.length > 1 ? slot / 2 : 0}
              className="fill-[color:var(--rp-chart-axis)] font-mono text-11"
            >
              {axisLabels(index)}
            </text>
          ))}
          {empty && (
            <text x={axisW + plotW / 2} y={TOP + plotH / 2} textAnchor="middle" dy="0.32em" className="fill-[color:var(--rp-ink-subtle)] text-13">{emptyLabel}</text>
          )}
        </svg>
      )}
      {activeBucket && (!empty || activeBucket.unknown) && (
        tooltip(<>
          <p className="mb-1 font-mono text-11 text-rp-ink-subtle">{activeBucket.title}</p>
          {!activeBucket.unknown && series.map((item, index) => (
            <TooltipRow key={item.id} color={item.color} shape="square" label={item.label} value={format(activeBucket.values[index] ?? 0)} />
          ))}
          {activeBucket.partial && <p className="mt-1 text-11 text-rp-ink-subtle">Partial: only part of this span is in the window.</p>}
          {activeBucket.notes?.map(note => <p key={note} className="mt-1 text-11 text-rp-ink-subtle">{note}</p>)}
          {onActivate && activateHint && <p className="mt-1 border-t border-rp-line-muted pt-1 text-11 text-rp-ink-subtle">{activateHint}</p>}
        </>)
      )}
      {a11y.announcer}
    </div>
  );
}

/** The tooltip as one sentence, for the live region. */
export function stackReadout(bucket: StackBucket, series: readonly StackSeries[], hint = "", format: (value: number) => string = compact): string {
  const values = series.map((item, index) => `${item.label} ${format(bucket.values[index] ?? 0)}`).join(", ");
  return [bucket.unknown ? `${bucket.title}.` : `${bucket.title}: ${values}.`, bucket.partial ? "Partial: only part of this span is in the window." : "", ...(bucket.notes ?? []).map(note => note.endsWith(".") ? note : `${note}.`), hint ? `${hint}.` : ""]
    .filter(Boolean).join(" ");
}
