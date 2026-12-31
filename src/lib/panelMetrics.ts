// SPDX-License-Identifier: MIT
// 悬浮窗指标定义：键与 settings.panelMetrics / i18n panel.metricNames 一致。
// 指标按组呈现（推理性能 / 上下文与缓存 / 系统资源）：选择器平铺勾选、
// 组名只是不可点的分隔标签；卡片网格按组分段，组间分割线。默认集合为
// 每组前两个；用户勾选结果存 settings，空数组回落默认。

export type PanelMetricKey =
  // 推理性能
  | "prefill"
  | "decode"
  | "ttft"
  | "queue"
  // 上下文与缓存
  | "context"
  | "kv"
  | "savings"
  | "draft"
  // 系统资源
  | "memory"
  | "cpuGpu"
  | "temps"
  | "swap";

export interface PanelMetricGroup {
  id: "perf" | "cache" | "sys";
  keys: PanelMetricKey[];
}

/// 分组顺序即呈现顺序；组内顺序即默认勾选的取舍顺序（前两个入默认集）。
export const PANEL_METRIC_GROUPS: PanelMetricGroup[] = [
  { id: "perf", keys: ["prefill", "decode", "ttft", "queue"] },
  { id: "cache", keys: ["context", "kv", "savings", "draft"] },
  { id: "sys", keys: ["memory", "cpuGpu", "temps", "swap"] },
];

export const PANEL_METRIC_ORDER: PanelMetricKey[] = PANEL_METRIC_GROUPS.flatMap(
  (group) => group.keys,
);

/// 默认集合对齐原型：性能组前 3（含首字延迟）、缓存组前 3、系统组
/// 内存一格——共 7 张，最大组 3 张定窗宽，头部 chip 也不会挤。
export const DEFAULT_PANEL_METRICS: PanelMetricKey[] = [
  "prefill",
  "decode",
  "ttft",
  "context",
  "kv",
  "savings",
  "memory",
];

/// 旧版独立键 → 合并键：CPU/GPU 占用合并为一格、温度合并为一格。
/// 老用户保存过的勾选自动迁移，不会凭空消失。
const LEGACY_KEY_MAP: Record<string, PanelMetricKey> = {
  cpu: "cpuGpu",
  gpu: "cpuGpu",
  cpuTemp: "temps",
  gpuTemp: "temps",
};

export function isPanelMetricKey(value: string): value is PanelMetricKey {
  return (PANEL_METRIC_ORDER as string[]).includes(value);
}

/// 把设置里的字符串数组规整成有序键集合：去重、迁移旧键、去非法键、
/// 按分组顺序排。空或全非法时回落默认集合。
export function resolvePanelMetrics(saved: string[] | undefined): PanelMetricKey[] {
  if (!saved || saved.length === 0) return [...DEFAULT_PANEL_METRICS];
  const set = new Set<PanelMetricKey>();
  for (const value of saved) {
    if (isPanelMetricKey(value)) set.add(value);
    else if (value in LEGACY_KEY_MAP) set.add(LEGACY_KEY_MAP[value]);
  }
  const ordered = PANEL_METRIC_ORDER.filter((key) => set.has(key));
  return ordered.length > 0 ? ordered : [...DEFAULT_PANEL_METRICS];
}

/// 每组可见卡片数：供窗口宽度计算（宽度按卡片最多的组定，卡片定宽）。
export function groupVisibleCounts(
  selected: PanelMetricKey[],
): number[] {
  const set = new Set(selected);
  return PANEL_METRIC_GROUPS.map((group) =>
    group.keys.filter((key) => set.has(key)).length,
  );
}