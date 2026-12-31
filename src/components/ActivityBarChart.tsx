// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

// ActivityBarChart：midou-ui BarChart 的应用内 fork，唯一区别是提示卡支持
// `tooltipExtra`——在系列数值下方追加一行（如「节省 ¥x.xx」），用于概览页
// 「近 7 日活跃」。其余渲染、动效、悬停翻转逻辑与上游保持一致。

import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { cx, springs, useReducedMotionPreference } from "midou-ui";

const DEFAULT_PALETTE = [
  "var(--accent-fill)",
  "var(--warn)",
  "var(--good)",
  "var(--info)",
  "var(--bad)",
];

function useContainerSize(fallbackWidth = 520, fallbackHeight = 210) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: fallbackWidth, height: fallbackHeight });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      setSize((prev) => {
        const w = nextW > 0 ? nextW : prev.width;
        const h = nextH > 0 ? nextH : prev.height;
        return w === prev.width && h === prev.height ? prev : { width: w, height: h };
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return { ref, width: size.width, height: size.height };
}

function niceMax(raw: number): number {
  if (raw <= 0) return 10;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const scaled = raw / pow;
  if (scaled <= 1) return pow;
  if (scaled <= 2) return 2 * pow;
  if (scaled <= 5) return 5 * pow;
  return 10 * pow;
}

function shortAxisNum(value: number): string {
  if (Math.abs(value) >= 10000) return `${(value / 1000).toFixed(0)}K`;
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(1)}K`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

export interface ActivityChartSeries {
  key: string;
  label: string;
  data: number[];
  color?: string;
}

/// 提示卡里追加的一行（画在系列数值下方，带上边框和小色点）。
export interface TooltipExtraRow {
  label: string;
  value: string;
  color?: string;
}

export function ActivityBarChart({
  labels,
  series,
  height = 210,
  stacked = false,
  unit = "",
  showGrid = true,
  showLegend = true,
  formatValue,
  tooltipExtra,
  stackedTotalLabel,
  className,
}: {
  labels: string[];
  series: ActivityChartSeries[];
  height?: number | "auto";
  stacked?: boolean;
  unit?: string;
  showGrid?: boolean;
  showLegend?: boolean;
  formatValue?: (v: number) => string;
  /// 按悬停的列下标返回追加行；返回 null 则该列不显示。
  tooltipExtra?: (index: number) => TooltipExtraRow | null;
  /// 堆叠模式下合计行的标签，默认「合计」。
  stackedTotalLabel?: string;
  className?: string;
}) {
  const reduced = useReducedMotionPreference();
  const isAutoHeight = height === "auto";
  const { ref, width, height: measuredHeight } = useContainerSize(540, isAutoHeight ? 140 : height);
  const chartH = isAutoHeight ? Math.max(72, measuredHeight) : height;
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const visibleSeries = useMemo(
    () =>
      series
        .map((s, idx) => ({ ...s, color: s.color ?? DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length] }))
        .filter((s) => !hidden.has(s.key)),
    [series, hidden],
  );

  const pad = showGrid
    ? { top: 14, right: 14, bottom: 26, left: 42 }
    : { top: 8, right: 6, bottom: 20, left: 6 };
  const innerW = Math.max(80, width - pad.left - pad.right);
  const innerH = Math.max(40, chartH - pad.top - pad.bottom);

  const maxVal = useMemo(() => {
    if (labels.length === 0 || visibleSeries.length === 0) return 10;
    let max = 0;
    for (let i = 0; i < labels.length; i += 1) {
      if (stacked) {
        const sum = visibleSeries.reduce((acc, s) => acc + Math.max(0, s.data[i] ?? 0), 0);
        if (sum > max) max = sum;
      } else {
        for (const s of visibleSeries) {
          const val = Math.max(0, s.data[i] ?? 0);
          if (val > max) max = val;
        }
      }
    }
    return niceMax(max * 1.12);
  }, [labels.length, visibleSeries, stacked]);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => maxVal * t);
  const yAt = (val: number) => pad.top + innerH - (Math.max(0, val) / maxVal) * innerH;
  const groupW = labels.length > 0 ? innerW / labels.length : innerW;
  const fmt = (v: number) => (formatValue ? formatValue(v) : `${shortAxisNum(v)}${unit ? ` ${unit}` : ""}`);

  const toggleSeries = (key: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (series.length - next.size > 1) next.add(key);
      return next;
    });
  };

  const hoverCenter = hoverIdx !== null ? pad.left + hoverIdx * groupW + groupW / 2 : 0;
  const flipTooltip = hoverCenter > width * 0.62;
  const extraRow = hoverIdx !== null && tooltipExtra ? tooltipExtra(hoverIdx) : null;

  return (
    <div className={cx("w-full", isAutoHeight && "flex h-full min-h-0 flex-col", className)}>
      {showLegend && series.length > 0 ? (
        <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
          {series.map((s, idx) => {
            const color = s.color ?? DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length];
            const isHidden = hidden.has(s.key);
            return (
              <button
                key={s.key}
                type="button"
                onClick={() => toggleSeries(s.key)}
                className={cx(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all duration-150",
                  isHidden
                    ? "border-line bg-transparent text-ink3/55 line-through"
                    : "border-line bg-well/75 text-ink2 hover:border-line-strong hover:text-ink",
                )}
              >
                <span
                  className="h-2 w-2 rounded-[3px]"
                  style={{ backgroundColor: color, opacity: isHidden ? 0.35 : 1 }}
                />
                <span>{s.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div
        ref={ref}
        className={cx("relative w-full select-none", isAutoHeight && "min-h-0 flex-1")}
        style={isAutoHeight ? undefined : { height: chartH }}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <svg width={width} height={chartH} className="block overflow-visible">
          {showGrid
            ? yTicks.map((tick, idx) => {
                const y = yAt(tick);
                return (
                  <g key={idx}>
                    <line
                      x1={pad.left}
                      y1={y}
                      x2={width - pad.right}
                      y2={y}
                      stroke="var(--line)"
                      strokeDasharray={idx === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={pad.left - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fill="var(--ink3)"
                      fontSize="10"
                      className="num"
                    >
                      {shortAxisNum(tick)}
                    </text>
                  </g>
                );
              })
            : (
              <line
                x1={pad.left}
                y1={pad.top + innerH}
                x2={width - pad.right}
                y2={pad.top + innerH}
                stroke="var(--line)"
              />
            )}

          {labels.map((lbl, idx) => {
            const gx = pad.left + idx * groupW;
            const isHovered = hoverIdx === idx;
            const dimmed = hoverIdx !== null && !isHovered;
            const barZone = Math.min(
              groupW * (stacked ? 0.45 : 0.66),
              stacked ? 28 : Math.max(24, visibleSeries.length * 22),
            );
            const startX = gx + (groupW - barZone) / 2;

            let stackAcc = 0;

            return (
              <g
                key={`${lbl}-${idx}`}
                onMouseEnter={() => setHoverIdx(idx)}
                style={{ cursor: "pointer" }}
              >
                <rect
                  x={gx}
                  y={pad.top}
                  width={groupW}
                  height={innerH}
                  rx="8"
                  fill={isHovered ? "color-mix(in oklab, var(--ink) 4.5%, transparent)" : "transparent"}
                />

                {visibleSeries.map((s, sIdx) => {
                  const val = Math.max(0, s.data[idx] ?? 0);
                  const h = val > 0 ? Math.max(3, (val / maxVal) * innerH) : 0;
                  if (stacked) {
                    const y = pad.top + innerH - stackAcc - h;
                    stackAcc += h;
                    return (
                      <motion.rect
                        key={s.key}
                        x={startX}
                        width={barZone}
                        rx={stacked ? 0 : sIdx === visibleSeries.length - 1 ? 5 : 2}
                        fill={s.color}
                        initial={reduced ? false : { y: pad.top + innerH, height: 0 }}
                        animate={{
                          y,
                          height: Math.max(0, h),
                          opacity: dimmed ? 0.38 : 1,
                        }}
                        transition={springs.gentle}
                      />
                    );
                  }
                  const gap = 4;
                  const bw = Math.max(
                    6,
                    (barZone - gap * (visibleSeries.length - 1)) / Math.max(1, visibleSeries.length),
                  );
                  const bx = startX + sIdx * (bw + gap);
                  const y = pad.top + innerH - h;
                  return (
                    <motion.rect
                      key={s.key}
                      x={bx}
                      width={bw}
                      rx="5"
                      fill={s.color}
                      initial={reduced ? false : { y: pad.top + innerH, height: 0 }}
                      animate={{
                        y,
                        height: Math.max(0, h),
                        opacity: dimmed ? 0.38 : 1,
                      }}
                      transition={springs.gentle}
                    />
                  );
                })}

                <text
                  x={gx + groupW / 2}
                  y={chartH - 6}
                  textAnchor="middle"
                  fill={isHovered ? "var(--ink)" : "var(--ink3)"}
                  fontSize="10.5"
                  fontWeight={isHovered ? 600 : 400}
                >
                  {lbl}
                </text>
              </g>
            );
          })}
        </svg>

        <AnimatePresence>
          {hoverIdx !== null ? (
            <motion.div
              key="tooltip"
              initial={{ opacity: 0, y: 4, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={springs.popover}
              className="glass-panel pointer-events-none absolute top-2 z-20 min-w-[152px] rounded-[11px] px-3 py-2 text-[11.5px]"
              style={
                flipTooltip
                  ? { right: Math.max(8, width - hoverCenter + 14) }
                  : { left: Math.min(width - 160, hoverCenter + 14) }
              }
            >
              <div className="mb-1.5 border-b border-line pb-1 text-[11px] font-semibold text-ink">
                {labels[hoverIdx]}
              </div>
              <div className="flex flex-col gap-1">
                {visibleSeries.map((s) => (
                  <div key={s.key} className="flex items-center justify-between gap-4">
                    <span className="inline-flex items-center gap-1.5 text-ink2">
                      <span
                        className="h-2 w-2 rounded-[3px]"
                        style={{ backgroundColor: s.color }}
                      />
                      {s.label}
                    </span>
                    <span className="num font-mono font-semibold text-ink">
                      {fmt(s.data[hoverIdx] ?? 0)}
                    </span>
                  </div>
                ))}
                {stacked && visibleSeries.length > 1 ? (
                  <div className="mt-1 flex items-center justify-between gap-4 border-t border-line pt-1 text-ink3">
                    <span>{stackedTotalLabel ?? "合计"}</span>
                    <span className="num font-mono font-semibold text-ink">
                      {fmt(visibleSeries.reduce((acc, s) => acc + (s.data[hoverIdx] ?? 0), 0))}
                    </span>
                  </div>
                ) : null}
                {extraRow ? (
                  <div className="mt-1 flex items-center justify-between gap-4 border-t border-line pt-1">
                    <span className="inline-flex items-center gap-1.5 text-ink2">
                      <span
                        className="h-2 w-2 rounded-[3px]"
                        style={{ backgroundColor: extraRow.color ?? "var(--accent)" }}
                      />
                      {extraRow.label}
                    </span>
                    <span
                      className="num font-mono font-semibold"
                      style={{ color: extraRow.color ?? "var(--accent)" }}
                    >
                      {extraRow.value}
                    </span>
                  </div>
                ) : null}
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
}