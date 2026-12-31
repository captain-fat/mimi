// SPDX-License-Identifier: MIT
// 悬浮窗指标定义：键与 settings.panelMetrics / i18n panel.metricNames 一致。
// 默认集合与顺序在这里固定；用户勾选结果存 settings，空数组回落默认。

export type PanelMetricKey =
  | "prefill"
  | "decode"
  | "context"
  | "memory"
  | "kv"
  | "savings"
  | "cpu"
  | "gpu"
  | "cpuTemp"
  | "gpuTemp";

export const PANEL_METRIC_ORDER: PanelMetricKey[] = [
  "prefill",
  "decode",
  "context",
  "memory",
  "kv",
  "savings",
  "cpu",
  "gpu",
  "cpuTemp",
  "gpuTemp",
];

export const DEFAULT_PANEL_METRICS: PanelMetricKey[] = [
  "prefill",
  "decode",
  "context",
  "memory",
  "kv",
  "savings",
];

export function isPanelMetricKey(value: string): value is PanelMetricKey {
  return (PANEL_METRIC_ORDER as string[]).includes(value);
}

/// 把设置里的字符串数组规整成有序键集合：去重、去非法键、按固定顺序排。
/// 空或全非法时回落默认集合。
export function resolvePanelMetrics(saved: string[] | undefined): PanelMetricKey[] {
  if (!saved || saved.length === 0) return [...DEFAULT_PANEL_METRICS];
  const set = new Set(saved.filter(isPanelMetricKey));
  const ordered = PANEL_METRIC_ORDER.filter((key) => set.has(key));
  return ordered.length > 0 ? ordered : [...DEFAULT_PANEL_METRICS];
}