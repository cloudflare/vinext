"use client";

/**
 * Supported-surface and overall pass rates over time. One point per recorded
 * run, oldest left to newest right. Pure SVG — no ECharts dependency.
 *
 * The chart respects a router filter, owned by CompatibilityVersionProvider
 * and passed down by CompatibilityViews.
 * Each TrendPoint carries per-router rollups (`all` / `app` / `pages` / `both`
 * / `unknown`); the active filter picks which slice to plot. That keeps the
 * query work on the server (one round-trip producing all five series) and the
 * filter switch on the client (instant — just a re-selection from existing
 * data, no fetch).
 *
 * "app" and "pages" series include parity ("both") tests, mirroring how the
 * grid's filters work. See compatibility-views.tsx for the rationale.
 *
 * Every Next.js version's runs share one time axis. The selected version is
 * drawn on top at full strength with hoverable points; the other versions stay
 * visible but faded for comparison.
 */
import { useMemo, useState } from "react";
import type { RouterFilter } from "./router-buckets";

type SeriesCounts = {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  supportedPassed: number;
  supportedFailed: number;
};

export type TrendPoint = {
  createdAt: number;
  reconstructed: boolean;
  /**
   * Counts per router bucket for this run. "app" and "pages" include parity
   * suites; "both" is parity-only; "all" is the run-level totals (matches
   * compat_runs.{total,passed,failed,skipped}).
   */
  byRouter: Record<RouterFilter, SeriesCounts>;
};

/** One Next.js version's runs. */
export type TrendSeries = {
  nextRef: string;
  points: TrendPoint[];
};

const W = 800;
const H = 280;
const PADDING = { top: 16, right: 16, bottom: 28, left: 40 };
const MIN_RATE = 0.5;
const SUPPORTED_COLOR = "#2da44e";
const OVERALL_COLOR = "#0969da";
/** Opacity of the versions that aren't selected. */
const FADED_OPACITY = 0.25;

function yForRate(rate: number, plotH: number): number {
  return PADDING.top + ((1 - Math.max(rate, MIN_RATE)) / (1 - MIN_RATE)) * plotH;
}

// Date formatting is pinned to en-US so server and client agree (this is a
// client component, so SSR runs in node which defaults to en-US, while the
// browser uses the visitor's locale — that mismatch breaks hydration).
const SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const FULL_DATETIME = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
  timeZoneName: "short",
});

function formatDate(ms: number): string {
  return SHORT_DATE.format(new Date(ms));
}

function formatDateTime(ms: number): string {
  return FULL_DATETIME.format(new Date(ms));
}

/**
 * Pass rate as a 0..1 ratio (NOT a percentage). Excludes skipped tests and
 * returns 0 when nothing ran (rather than NaN).
 *
 * Distinct name from `bucketPassRate` (in router-buckets.ts) which returns
 * 0..100 — the chart needs a ratio for plotting Y coordinates, while the
 * stat cards need a percentage for display.
 */
function computePassRateRatio(passed: number, failed: number): number {
  const denom = passed + failed;
  return denom > 0 ? passed / denom : 0;
}

export function CompatibilityLineChart({
  series,
  selected,
  filter = "all",
}: {
  series: readonly TrendSeries[];
  /** The version drawn at full strength; the others are faded. */
  selected: string;
  /**
   * Which router series to plot. Defaults to "all" (run-level totals) so the
   * component still works standalone.
   */
  filter?: RouterFilter;
}) {
  const [hover, setHover] = useState<{ index: number; x: number; y: number } | null>(null);

  // Reduce TrendPoint to both pass-rate definitions for the selected router.
  // Recomputed when filter changes, but that's a cheap O(n) over the recorded runs.
  const rated = useMemo(
    () =>
      series.map(({ nextRef, points }) => ({
        nextRef,
        points: points.map((p) => {
          const counts = p.byRouter[filter];
          return {
            createdAt: p.createdAt,
            reconstructed: p.reconstructed,
            counts,
            overallPassRate: computePassRateRatio(counts.passed, counts.failed),
            supportedPassRate: computePassRateRatio(counts.supportedPassed, counts.supportedFailed),
          };
        }),
      })),
    [series, filter],
  );

  const view = useMemo(() => {
    const xs = rated.flatMap((s) => s.points.map((p) => p.createdAt));
    if (xs.length === 0) return null;
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const xRange = maxX - minX || 1;
    const plotW = W - PADDING.left - PADDING.right;
    const plotH = H - PADDING.top - PADDING.bottom;
    const xFor = (createdAt: number) =>
      minX === maxX
        ? PADDING.left + plotW / 2
        : PADDING.left + ((createdAt - minX) / xRange) * plotW;
    const lines = rated.map((s) => ({
      nextRef: s.nextRef,
      xy: s.points.map((p) => ({
        x: xFor(p.createdAt),
        overallY: yForRate(p.overallPassRate, plotH),
        supportedY: yForRate(p.supportedPassRate, plotH),
      })),
    }));
    return { lines, minX, maxX, plotH };
  }, [rated]);

  if (!view) {
    return (
      <div className="text-sm text-kumo-subtle">
        No historical data yet. Once multiple runs are recorded, a trend line will appear here.
      </div>
    );
  }

  const selectedPoints = rated.find((s) => s.nextRef === selected)?.points ?? [];
  const selectedLine = view.lines.find((l) => l.nextRef === selected);
  // Faded versions first so the selected one is drawn on top.
  const orderedLines = [
    ...view.lines.filter((l) => l.nextRef !== selected),
    ...(selectedLine ? [selectedLine] : []),
  ];
  const pathFor = (xy: { x: number; y: number }[]) =>
    xy.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");

  const yTicks = [MIN_RATE, 0.6, 0.7, 0.8, 0.9, 1];
  const plotH = view.plotH;
  const xLabels = [...new Set([view.minX, (view.minX + view.maxX) / 2, view.maxX])];

  return (
    <div className="relative">
      <svg
        role="img"
        aria-label={`Supported and overall compatibility pass rates over time for Next.js ${selected}, from 50% to 100%`}
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        style={{ maxWidth: "100%", display: "block" }}
      >
        {/* Y gridlines + labels */}
        {yTicks.map((t) => {
          const y = yForRate(t, plotH);
          return (
            <g key={t}>
              <line
                x1={PADDING.left}
                x2={W - PADDING.right}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeOpacity={0.1}
                strokeDasharray="2 3"
              />
              <text
                x={PADDING.left - 6}
                y={y + 3}
                fontSize={10}
                textAnchor="end"
                fill="currentColor"
                fillOpacity={0.55}
              >
                {Math.round(t * 100)}%
              </text>
            </g>
          );
        })}

        {/* X-axis date labels (first, middle, last) */}
        {xLabels.map((ms) => (
          <text
            key={ms}
            x={
              view.minX === view.maxX
                ? PADDING.left + (W - PADDING.left - PADDING.right) / 2
                : PADDING.left +
                  ((ms - view.minX) / (view.maxX - view.minX)) * (W - PADDING.left - PADDING.right)
            }
            y={H - 8}
            fontSize={10}
            textAnchor="middle"
            fill="currentColor"
            fillOpacity={0.55}
          >
            {formatDate(ms)}
          </text>
        ))}

        {orderedLines.map((line) => {
          const opacity = line.nextRef === selected ? 1 : FADED_OPACITY;
          return (
            <g key={line.nextRef} strokeOpacity={opacity}>
              {/* Overall raw rate, including deferred and out-of-scope files. */}
              <path
                d={pathFor(line.xy.map((p) => ({ x: p.x, y: p.overallY })))}
                fill="none"
                stroke={OVERALL_COLOR}
                strokeWidth={2}
                strokeLinejoin="round"
              />
              {/* Supported-surface rate. */}
              <path
                d={pathFor(line.xy.map((p) => ({ x: p.x, y: p.supportedY })))}
                fill="none"
                stroke={SUPPORTED_COLOR}
                strokeWidth={2}
                strokeLinejoin="round"
              />
              {/* A one-run version draws no line, so mark its run with dots. */}
              {line.nextRef !== selected && line.xy.length === 1 ? (
                <>
                  <circle
                    cx={line.xy[0].x}
                    cy={line.xy[0].overallY}
                    r={3}
                    fill={OVERALL_COLOR}
                    fillOpacity={opacity}
                  />
                  <circle
                    cx={line.xy[0].x}
                    cy={line.xy[0].supportedY}
                    r={3}
                    fill={SUPPORTED_COLOR}
                    fillOpacity={opacity}
                  />
                </>
              ) : null}
            </g>
          );
        })}

        {/* Points for the selected version only. */}
        {selectedLine?.xy.map((p, i) => (
          <circle
            key={selectedPoints[i].createdAt}
            cx={p.x}
            cy={p.supportedY}
            r={4}
            fill={SUPPORTED_COLOR}
            stroke="var(--color-kumo-base, #fff)"
            strokeWidth={1.5}
            onMouseEnter={() => setHover({ index: i, x: p.x, y: p.supportedY })}
            onMouseLeave={() => setHover(null)}
            style={{ cursor: "pointer" }}
          />
        ))}
      </svg>

      {hover && selectedPoints[hover.index] ? (
        <div
          className="pointer-events-none absolute z-10 rounded-md bg-kumo-elevated px-3 py-2 text-xs text-kumo-default shadow-lg ring ring-kumo-hairline"
          style={{
            left: `${(hover.x / W) * 100}%`,
            top: `${(hover.y / H) * 100}%`,
            transform: "translate(-50%, calc(-100% - 8px))",
          }}
        >
          {(() => {
            const p = selectedPoints[hover.index];
            const supportedDenom = p.counts.supportedPassed + p.counts.supportedFailed;
            const overallDenom = p.counts.passed + p.counts.failed;
            return (
              <>
                <div className="font-medium">
                  {(p.supportedPassRate * 100).toFixed(1)}% supported
                </div>
                <div className="text-kumo-subtle">
                  {p.counts.supportedPassed}/{supportedDenom} supported tests passed
                </div>
                <div className="mt-1 font-medium">
                  {(p.overallPassRate * 100).toFixed(1)}% overall
                </div>
                <div className="text-kumo-subtle">
                  {p.counts.passed}/{overallDenom} tests passed
                  {p.counts.skipped > 0 ? `, ${p.counts.skipped} skipped` : ""}
                </div>
                <div className="mt-1 text-kumo-subtle">
                  Next.js {selected} · {formatDateTime(p.createdAt)}
                </div>
                {p.reconstructed ? (
                  <div className="text-kumo-subtle">Reconstructed from a historical commit</div>
                ) : null}
              </>
            );
          })()}
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-4 text-xs text-kumo-subtle">
        <span className="flex items-center gap-2">
          <span className="h-0.5 w-5 bg-[#2da44e]" aria-hidden="true" /> Supported
        </span>
        <span className="flex items-center gap-2">
          <span className="h-0.5 w-5 bg-[#0969da]" aria-hidden="true" /> Overall
        </span>
        {series.length > 1
          ? series.map(({ nextRef }) => (
              <span
                key={nextRef}
                className="flex items-center gap-2"
                style={{ opacity: nextRef === selected ? 1 : FADED_OPACITY + 0.25 }}
              >
                <span className="h-0.5 w-5 bg-current" aria-hidden="true" /> Next.js {nextRef}
                {nextRef === selected ? "" : " (faded)"}
              </span>
            ))
          : null}
      </div>
    </div>
  );
}
