// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useTranslation } from "react-i18next";

import {
  cx,
  easings,
  Icon,
  MarqueeText,
  Pill,
  PulseDot,
  springs,
  Spinner,
  toast,
  type Tone,
} from "midou-ui";
import { TraySessionList } from "../components/PanelTrayParts";
import { api, errorMessage } from "../lib/api";
import { isImageModel } from "../lib/capabilities";
import {
  displayModel,
  duration,
  gb,
  memory,
  rate,
  tokens,
  tokensShort,
  todayKey,
} from "../lib/format";
import {
  appendSeriesPoint,
  estimateSavings,
  useAnimatedNumber,
  useDocumentVisible,
  useNowTick,
  useStabilizedLiveRate,
} from "../lib/overviewMetrics";
import {
  PANEL_METRIC_ORDER,
  resolvePanelMetrics,
  type PanelMetricKey,
} from "../lib/panelMetrics";
import type { EngineView, MetricsSnapshot, RateSample } from "../lib/types";
import { useApp } from "../store";
import { buildActiveRows, SAVINGS_VIEW_STORAGE_KEY, type ActiveRow } from "./Overview";

const POLL_MS = 1000;

/// 透明度感知曲线：挡位是标称值，实际背景不透明度按平方根映射调实——
/// 线性 80% 在亮色桌面上观感偏透。20→45%、40→63%、60→77%、80→89%、100→100%。
function surfaceAlpha(level: number): number {
  return Math.round(Math.sqrt(level) * 100);
}

/// 相位点颜色：与 PanelTrayParts 的 statusToneColor 同口径（那里未导出）。
const statusToneColor: Record<Tone, string> = {
  neutral: "var(--ink3)",
  accent: "var(--accent-fill)",
  good: "var(--good)",
  bad: "var(--bad)",
  warn: "var(--warn)",
  info: "var(--info)",
};

const EMPTY_METRICS: MetricsSnapshot = {
  recent: [],
  samples: [],
  active: [],
  usage: { days: {} },
  liveTps: 0,
};

function runtimeRunning(runtime: EngineView["runtime"] | undefined): boolean {
  return runtime
    ? runtime.state !== "stopped" && runtime.state !== "failed"
    : false;
}

function runtimeStatusTone(
  state: EngineView["runtime"]["state"] | undefined,
): Tone {
  switch (state) {
    case "ready":
      return "good";
    case "starting":
    case "loading":
      return "warn";
    case "unreachable":
    case "failed":
      return "bad";
    default:
      return "neutral";
  }
}

function hidePanel() {
  try {
    void getCurrentWindow().hide().catch(() => undefined);
  } catch {
    // 非 Tauri 环境（纯浏览器预览）没有窗口可隐藏。
  }
}

export function PanelPage() {
  const { t } = useTranslation();
  const snapshot = useApp((state) => state.snapshot);
  const fatal = useApp((state) => state.fatal);
  const selectedEngineId = useApp((state) => state.selectedEngine);
  const selectedModel = useApp((state) => state.selectedModel);
  const selectEngine = useApp((state) => state.selectEngine);
  const engineThroughput = useApp((state) => state.engineThroughput);
  // 解码速率读 store 的共享稳定管线，与概览大卡、顶栏保持同一份数字。
  const decodeLive = useApp((state) => state.liveDecodeRate);
  const refresh = useApp((state) => state.refresh);
  const visible = useDocumentVisible();

  const [metrics, setMetrics] = useState<MetricsSnapshot | null>(null);
  const [metricsAtMs, setMetricsAtMs] = useState<number>(() => Date.now());
  const [systemMemory, setSystemMemory] = useState<{
    usedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [prefillSeries, setPrefillSeries] = useState<RateSample[]>([]);
  const prefillSeriesRef = useRef<RateSample[]>([]);
  const prefillValueRef = useRef<number | null>(null);
  const lastRefreshRef = useRef(0);
  // 悬浮窗专属状态：钉住（默认开，失焦不收起）、透明度、指标选择弹层、
  // 系统读数（CPU/GPU/温度）。
  const [pinned, setPinned] = useState(true);
  const [opacity, setOpacity] = useState(1);
  const [pickerOpen, setPickerOpen] = useState(false);
  // 透明度挡位弹层（20/40/60/80/100）：无极滑杆去掉后的离散选项。
  const [opacityOpen, setOpacityOpen] = useState(false);
  // 极简模式：指标合并成单行窄条，窗口宽度随指标数加宽。
  const [minimal, setMinimal] = useState(false);
  const [systemReadings, setSystemReadings] = useState<{
    cpuUsage: number | null;
    gpuUsage: number | null;
    cpuTempC: number | null;
    gpuTempC: number | null;
  } | null>(null);
  // 窗口尺寸随内容走：高度 = 内容高（头部+指标+活跃会话+底缘），宽度 =
  // 极简模式量窄条内容宽（指标多时加宽适配），普通模式回落 420。一次
  // set_panel_size 同步两维，避免高度/宽度两个命令互相覆盖。
  const contentRef = useRef<HTMLDivElement | null>(null);
  const minimalRef = useRef<HTMLDivElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const opacityRef = useRef<HTMLDivElement | null>(null);
  const lastSizeRef = useRef({ width: 0, height: 0 });
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const el = contentRef.current;
    if (!el) return;
    const sync = () => {
      // 弹层打开时窗口临时加高装下弹层（弹层 absolute 不占布局高，
      // 内容高度量不到它）：内容高 + 弹层高 + 间距。指标筛选与透明度
      // 挡位两个弹层同一套处理。
      const picker = pickerRef.current;
      const pickerHeight = picker && pickerOpen ? Math.ceil(picker.getBoundingClientRect().height) + 8 : 0;
      const opacityMenu = opacityRef.current;
      const opacityHeight =
        opacityMenu && opacityOpen ? Math.ceil(opacityMenu.getBoundingClientRect().height) + 8 : 0;
      const height =
        Math.ceil(el.getBoundingClientRect().height) + pickerHeight + opacityHeight;
      const bar = minimalRef.current;
      // 极简模式：窄条每行最多 5 格（max-content 网格，宽度由内容定），
      // 窗口宽直接量窄条自身 offsetWidth，再加窗口内边距(p-2=8×2)
      // +卡片内边距(p-2.5=10×2)+余量(≈4)。scrollWidth 量的是被窗口
      // 压后的宽，不可靠；窄条自己 shrink-0 + max-content 不被压。
      let barWidth = 0;
      if (minimal && bar) {
        barWidth = bar.offsetWidth + 4;
      }
      const width = minimal && bar ? barWidth + 36 : 420;
      const prev = lastSizeRef.current;
      // 诊断：窄条量宽日志。
      console.log(`[panel] size sync: width=${width} height=${height} bar=${Boolean(bar)} minimal=${minimal} picker=${pickerHeight} opacity=${opacityHeight}`);
      if (
        (height > 0 && Math.abs(height - prev.height) >= 2) ||
        Math.abs(width - prev.width) >= 2
      ) {
        lastSizeRef.current = { width, height };
        void invoke("set_panel_size", { width, height }).catch(() => undefined);
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    // 窄条自身尺寸变化（指标增减）也要触发重算。
    if (minimalRef.current) observer.observe(minimalRef.current);
    return () => observer.disconnect();
  }, [snapshot, minimal, pickerOpen, opacityOpen]);

  // 设置到达后同步钉住、透明度与极简模式到窗口；用户改动时写回设置。
  const settings = snapshot?.settings;
  useEffect(() => {
    if (!settings) return;
    setPinned(settings.panelPinned);
    setOpacity(settings.panelOpacity);
    setMinimal(settings.panelMinimal);
  }, [settings]);

  // 方案 A：透明度只透背景——卡片表面色按挡位调淡（color-mix），
  // 文字/图标/边框保持全不透明；窗口 alpha 恒为 1，不再走
  // set_panel_opacity 的全窗口半透（文字也跟着透，观感远透于标称挡位）。

  const handleTogglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      void api.setPanelPinned(next).catch(() => undefined);
      return next;
    });
  }, []);

  // 透明度挡位：写回设置持久化（与极简模式同套路），窗口 alpha 由
  // opacity 的同步 effect 调 set_panel_opacity 生效。
  const OPACITY_LEVELS = [1, 0.8, 0.6, 0.4, 0.2] as const;
  const handleOpacityLevel = useCallback(
    (level: number) => {
      setOpacity(level);
      setOpacityOpen(false);
      if (settings) {
        void api
          .updateSettings({ ...settings, panelOpacity: level })
          .catch(() => undefined);
      }
    },
    [settings],
  );

  // 极简模式开关：写回设置持久化；窗口宽度由内容量出后同步。
  const handleToggleMinimal = useCallback(() => {
    setMinimal((prev) => {
      const next = !prev;
      if (settings) {
        void api
          .updateSettings({ ...settings, panelMinimal: next })
          .catch(() => undefined);
      }
      return next;
    });
  }, [settings]);

  // 头部拖拽：左键按下、目标不是按钮类控件时调 drag_panel 命令原生拖拽。
  // 不走 getCurrentWindow().startDragging()（tao 路径）的两个坑：
  // 1) tao 的 drag_window 拿 NSApp.currentEvent 喂 performWindowDragWithEvent，
  //    IPC 晚到（快速点击）时 mousedown 已派发完、currentEvent 是 mouseUp，
  //    AppKit 照样开一个模态拖拽循环——窗口抓住点击点贴住鼠标滑行，直到
  //    下一次点击才松手（实测：点标题栏空白处后窗体左上角对齐鼠标）；
  // 2) data-tauri-drag-region 的注入脚本在 document 上也监听 mousedown，
  //    点头部空白处会和这里的兜底各发一次 startDragging，两条 DragWindow
  //    消息排队：第一条正常拖完，第二条在 mouseUp 后到达即触发上面的幻影
  //    拖拽。drag_panel 命令自己合成 LeftMouseDown（窗口坐标），不依赖
  //    currentEvent 时序；头部同时去掉 data-tauri-drag-region，保证一次
  //    按下只发起一条拖拽。
  // 拖拽前后置 set_panel_dragging：performWindowDrag 阻塞主线程，拖拽
  // 期间排队的 set_panel_size 若在松手后重锚，会把刚拖走的面板拉回
  // 屏幕右上角（实测：点击落空 + 窗体跳位）；拖拽中只改尺寸不重锚。
  const handleHeaderMouseDown = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if (!("__TAURI_INTERNALS__" in window)) return;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        'button, a, input, select, textarea, [role="button"], [role="tab"]',
      )
    ) {
      return;
    }
    event.preventDefault();
    void invoke("set_panel_dragging", { dragging: true }).catch(() => undefined);
    void invoke("drag_panel")
      .catch(() => undefined)
      .finally(() => {
        void invoke("set_panel_dragging", { dragging: false }).catch(() => undefined);
      });
  }, []);

  const handleMetricToggle = useCallback(
    (key: PanelMetricKey, on: boolean) => {
      if (!settings) return;
      const current = resolvePanelMetrics(settings.panelMetrics);
      const next = on
        ? [...current, key]
        : current.filter((item) => item !== key);
      void api
        .updateSettings({ ...settings, panelMetrics: next })
        .catch(() => undefined);
    },
    [settings],
  );

  // 面板每次显示（窗口获得焦点或从隐藏变为可见）都重新拉取 snapshot 与
  // 米器，打开时看到的不是上次隐藏前的旧数字。
  useEffect(() => {
    const refreshNow = () => {
      const now = performance.now();
      if (now - lastRefreshRef.current < 250) return;
      lastRefreshRef.current = now;
      void refresh();
      void api
        .metrics()
        .then((next) => {
          setMetrics(next);
          setMetricsAtMs(Date.now());
        })
        .catch(() => undefined);
      void api
        .systemMemory()
        .then((next) => setSystemMemory(next))
        .catch(() => undefined);
    };
    const onVisibility = () => {
      if (!document.hidden) refreshNow();
    };
    window.addEventListener("focus", refreshNow);
    document.addEventListener("visibilitychange", onVisibility);
    let unlisten: Promise<() => void> | null = null;
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      unlisten = getCurrentWindow().onFocusChanged(({ payload }) => {
        if (payload) refreshNow();
      });
    }
    return () => {
      window.removeEventListener("focus", refreshNow);
      document.removeEventListener("visibilitychange", onVisibility);
      void unlisten?.then((off) => off()).catch(() => undefined);
    };
  }, [refresh]);

  // 面板可见时每秒刷新米器与系统内存；隐藏后停止轮询，下次显示由上面的
  // 焦点/可见性监听立即补拍。
  useEffect(() => {
    let alive = true;
    const tickMetrics = async () => {
      try {
        const next = await api.metrics();
        if (!alive) return;
        setMetrics(next);
        setMetricsAtMs(Date.now());
      } catch {
        // 首帧可能抢在米器之前；下一拍恢复。
      }
    };
    const tickMemory = async () => {
      try {
        const next = await api.systemMemory();
        if (alive) setSystemMemory(next);
      } catch {
        // 瞬时探测失败无害；保留上一份读数。
      }
    };
    // CPU/GPU 占用与温度：只在选中了对应指标时才轮询，避免无关开销。
    const tickSystem = async () => {
      try {
        const next = await api.systemMetrics();
        if (alive) setSystemReadings(next);
      } catch {
        // 探测失败保留上一份读数。
      }
    };
    void tickMetrics();
    void tickMemory();
    if (!visible) {
      return () => {
        alive = false;
      };
    }
    const timer = window.setInterval(() => {
      void tickMetrics();
      void tickMemory();
      void tickSystem();
    }, POLL_MS);
    void tickSystem();
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [visible]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      // 与 ✕ 按钮同一套状态机：收起面板并回主窗口；非 Tauri 预览环境
      // 没有窗口可切，回落为单纯隐藏。
      if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
        void api.toggleFloatingPanel().catch(() => hidePanel());
      } else {
        hidePanel();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const engines = snapshot?.engines ?? [];
  const runningEngine =
    engines.find((row) => row.runtime.state === "ready") ??
    engines.find(
      (row) =>
        row.runtime.state === "starting" || row.runtime.state === "loading",
    ) ??
    null;
  const engine =
    runningEngine ??
    engines.find((row) => row.id === selectedEngineId) ??
    engines.find((row) => row.active) ??
    engines.find((row) => row.installed) ??
    engines[0] ??
    null;
  const runtime = engine?.runtime;
  const running = runtimeRunning(runtime);
  const model =
    (selectedEngineId === engine?.id ? selectedModel : null) ??
    runtime?.model ??
    engine?.lastModel ??
    selectedModel ??
    null;

  const live: MetricsSnapshot = metrics ?? snapshot?.metrics ?? EMPTY_METRICS;
  const activeCount = running
    ? Math.max(runtime?.activeRequests ?? 0, live.active.length)
    : 0;
  const waitingCount = running
    ? Math.max(
        engineThroughput?.waitingRequests ?? 0,
        runtime?.throughput?.waitingRequests ?? 0,
        runtime?.waitingRequests ?? 0,
      )
    : 0;
  const busy = running && (activeCount > 0 || waitingCount > 0);

  const effectiveThroughput = busy
    ? (engineThroughput ?? runtime?.throughput ?? null)
    : null;
  const lastPrefillTps =
    runtime?.state === "ready"
      ? ((engineThroughput ?? runtime?.throughput)?.lastPrefillTps ?? null)
      : null;
  const rawPrefillLive = effectiveThroughput?.livePrefillTps ?? null;
  const resetKey = `${engine?.id ?? ""}::${model ?? ""}::${running ? "1" : "0"}`;

  const prevScopeRef = useRef(resetKey);
  const lastDecodeRef = useRef<number | null>(null);
  if (prevScopeRef.current !== resetKey) {
    prevScopeRef.current = resetKey;
    lastDecodeRef.current = null;
  }

  const prefillLive = useStabilizedLiveRate(rawPrefillLive, busy, resetKey, 1200);

  const nowMs = useNowTick(visible, live.active.length > 0 ? 500 : 1000);

  const prefill = useMemo(() => {
    const val = prefillLive.isLive ? prefillLive.value : null;
    const isLive = val !== null && val > 0.05;
    return {
      value: isLive ? val : null,
      isLive,
      pendingTokens: effectiveThroughput?.pendingPrefillTokens ?? 0,
    };
  }, [
    prefillLive.isLive,
    prefillLive.value,
    effectiveThroughput?.pendingPrefillTokens,
  ]);

  const decode = useMemo(() => {
    const val = decodeLive.isLive ? decodeLive.value : null;
    const isLive = val !== null && val > 0.05;
    return { value: isLive ? val : null, isLive };
  }, [decodeLive.isLive, decodeLive.value]);

  if (decode.value !== null && decodeLive.key === resetKey) {
    lastDecodeRef.current = decode.value;
  }
  const decodeDisplay = decode.value ?? lastDecodeRef.current;
  const prefillDisplay =
    prefill.value ??
    (lastPrefillTps !== null && lastPrefillTps > 0.05 ? lastPrefillTps : null);

  const animatedPrefill = useAnimatedNumber(prefillDisplay, 280);
  const animatedDecode = useAnimatedNumber(decodeDisplay, 280);

  const elapsedDriftSeconds = metrics
    ? Math.max(0, (nowMs - metricsAtMs) / 1000)
    : 0;
  const activeRows = useMemo(
    () =>
      buildActiveRows(
        live.active,
        snapshot?.chat.threads ?? [],
        prefill.value,
        decode.value,
        elapsedDriftSeconds,
      ),
    [
      live.active,
      snapshot?.chat.threads,
      prefill.value,
      decode.value,
      elapsedDriftSeconds,
    ],
  );

  // 点击穿透区域上报：把带 data-panel-hit 的元素（头部行、会话停止
  // 按钮、两个弹层）的矩形发给 Rust，NSPanel 的 hitTest 只放行这些矩形，
  // 透明区点击落到下层窗口。口径：WKWebView 的 CSS 像素与 AppKit 点
  // 1:1（无缩放，set_panel_size 用同一口径量高即证），不乘 dpr；矩形用
  // 窗口左上角原点（getBoundingClientRect 原样），顶边锚定——窗口高度
  // 随内容变化时头部等顶部元素位置不变，Rust 侧用实时 frame 高翻转
  // Y 后比较，矩形不会因高度变化失准。空列表 = 整窗可点（加载期回落）。
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const report = () => {
      const root = contentRef.current;
      if (!root) return;
      const rects = Array.from(
        root.querySelectorAll<HTMLElement>("[data-panel-hit]"),
      ).map((el) => {
        const r = el.getBoundingClientRect();
        // 窗口左上原点 CSS 像素，Rust 侧按 frame 高翻成 AppKit 坐标。
        return [r.x, r.y, r.width, r.height] as [number, number, number, number];
      });
      void invoke("set_panel_click_regions", { regions: rects }).catch(
        () => undefined,
      );
    };
    report();
    const observer = new ResizeObserver(report);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [snapshot, minimal, pickerOpen, opacityOpen, activeRows]);

  // 服务端 60 秒采样只覆盖解码；预填速率在面板侧按同一秒拍攒出 60 秒曲线，
  // 空洞由 contiguousRateSeries 断线（库 Sparkline 无时间轴，见其定义）。
  prefillValueRef.current = prefill.value;
  useEffect(() => {
    if (!visible) return;
    const next = appendSeriesPoint(
      prefillSeriesRef.current,
      metricsAtMs / 1000,
      prefillValueRef.current ?? 0,
    );
    prefillSeriesRef.current = next;
    setPrefillSeries(next);
  }, [metricsAtMs, visible]);

  const contextUsed = useMemo(() => {
    if (!running) return 0;
    const engineId = engine?.id;
    let exact =
      runtime?.contextTokens && runtime.contextTokens > 0
        ? runtime.contextTokens
        : 0;
    let estimated = 0;
    for (const row of live.active) {
      if (engineId && row.engine !== engineId) continue;
      if (
        model &&
        row.model !== model &&
        displayModel(row.model) !== displayModel(model)
      ) {
        continue;
      }
      const carried = (row.promptTokens ?? 0) + row.tokens;
      if (row.promptEstimated || (row.promptTokens ?? 0) <= 0) {
        estimated = Math.max(estimated, carried);
      } else {
        exact = Math.max(exact, carried);
      }
    }
    return Math.max(exact, estimated);
  }, [running, engine?.id, model, runtime?.contextTokens, live.active]);

  const cacheHitInfo = useMemo<{
    rate: number | null;
    source: "engine" | "recent" | null;
  }>(() => {
    if (
      running &&
      runtime?.cacheHitRate !== null &&
      runtime?.cacheHitRate !== undefined
    ) {
      return {
        rate: Math.max(0, Math.min(1, runtime.cacheHitRate)),
        source: "engine",
      };
    }
    let cached = 0;
    let prompt = 0;
    for (const row of live.recent.slice(0, 20)) {
      cached += row.cachedTokens;
      prompt += row.promptTokens;
    }
    if (prompt <= 0) return { rate: null, source: null };
    return { rate: Math.min(1, cached / prompt), source: "recent" };
  }, [running, runtime?.cacheHitRate, live.recent]);

  // 已节省视图跟随概览卡：读同一个 localStorage 键（total/today），
  // 概览切到今日时悬浮窗也显今日；storage 事件跨窗口同步，面板重新
  // 获得焦点时也补读一次（storage 事件在部分 WKWebView 配置下不跨窗）。
  const [savingsView, setSavingsView] = useState<"total" | "today">(() => {
    try {
      return localStorage.getItem(SAVINGS_VIEW_STORAGE_KEY) === "today"
        ? "today"
        : "total";
    } catch {
      return "total";
    }
  });
  useEffect(() => {
    const readView = () => {
      try {
        setSavingsView(
          localStorage.getItem(SAVINGS_VIEW_STORAGE_KEY) === "today"
            ? "today"
            : "total",
        );
      } catch {
        // 忽略：读不到就维持当前视图。
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === SAVINGS_VIEW_STORAGE_KEY) readView();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", readView);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", readView);
    };
  }, []);

  // 已节省：与概览卡同一公式（usage.days 累计 × 三价）；概览切到今日
  // 时只算今天的台账记录（没有今天记录时全记 0）。
  const savingsInfo = useMemo(() => {
    const settings = snapshot?.settings;
    const todayRecord = live.usage.days[todayKey()];
    const totals =
      savingsView === "today"
        ? {
            prompt: todayRecord?.promptTokens ?? 0,
            cached: todayRecord
              ? Math.min(todayRecord.cachedTokens ?? 0, todayRecord.promptTokens)
              : 0,
            completion: todayRecord?.completionTokens ?? 0,
          }
        : Object.values(live.usage.days).reduce(
            (sum, day) => ({
              prompt: sum.prompt + day.promptTokens,
              cached: sum.cached + Math.min(day.cachedTokens ?? 0, day.promptTokens),
              completion: sum.completion + day.completionTokens,
            }),
            { prompt: 0, cached: 0, completion: 0 },
          );
    const inputPrice = settings?.inputPrice ?? 0;
    const outputPrice = settings?.outputPrice ?? 0;
    const cacheDiscount = settings?.cacheDiscount ?? 0;
    const pricesSet = inputPrice > 0 || outputPrice > 0;
    const yuan = estimateSavings(
      totals.prompt,
      totals.cached,
      totals.completion,
      inputPrice,
      outputPrice,
      cacheDiscount,
    );
    return {
      pricesSet,
      yuan,
      totalTokens: totals.prompt + totals.completion,
    };
  }, [live.usage.days, snapshot?.settings, savingsView]);

  // 选中指标集合：设置空数组回落默认。
  const selectedMetrics = useMemo(
    () => resolvePanelMetrics(snapshot?.settings?.panelMetrics),
    [snapshot?.settings?.panelMetrics],
  );

  const handleShowMain = () => {
    setActionError(null);
    // 面板可见时走切换命令：收起面板并回主窗口（与顶栏按钮同一套状态机）。
    void api.toggleFloatingPanel().catch((error) =>
      setActionError(errorMessage(error)),
    );
  };

  const handleQuit = () => {
    setActionError(null);
    void invoke("quit_app").catch((error) =>
      setActionError(errorMessage(error)),
    );
  };

  const handleStopRequest = async (id: string) => {
    try {
      if (await api.cancelRequest(id)) {
        toast.info(t("overview.requestStopped"));
      }
    } catch (error) {
      setActionError(errorMessage(error));
    }
  };

  const ceiling = runtime?.contextWindow ?? null;
  const ctxShare =
    ceiling && ceiling > 0 ? Math.min(1, contextUsed / ceiling) : 0;
  const ctxPercent = ceiling ? `${Math.round(ctxShare * 100)}%` : "—";

  const engineMemoryBytes = running ? (runtime?.memoryBytes ?? null) : null;
  const totalMem =
    systemMemory?.totalBytes || snapshot?.hardware.memoryBytes || 0;
  const memoryFraction =
    systemMemory && totalMem > 0
      ? Math.min(1, systemMemory.usedBytes / totalMem)
      : 0;
  const memoryPercent =
    systemMemory && totalMem > 0
      ? `${Math.round(memoryFraction * 100)}%`
      : "—";

  const kvRate = cacheHitInfo.rate;
  const kvPercent = kvRate !== null ? `${Math.round(kvRate * 100)}%` : "—";

  const statusTone = runtimeStatusTone(runtime?.state);
  const isPulsing = runtime?.state === "starting" || runtime?.state === "loading";
  const powerOn =
    runtime?.state === "ready" ||
    runtime?.state === "starting" ||
    runtime?.state === "loading";

  // 模型 chip 右侧的启停按钮：运行中→停止，未运行→用最后模型启动。
  const [powerBusy, setPowerBusy] = useState(false);
  const handlePower = async () => {
    if (!engine || powerBusy) return;
    setActionError(null);
    setPowerBusy(true);
    try {
      if (powerOn) {
        await api.stopEngine(engine.id);
      } else {
        const modelId =
          [engine.lastModel, ...engine.models.map((row) => row.id)].find(
            (id) =>
              Boolean(id) &&
              !isImageModel(engine.models.find((row) => row.id === id)),
          ) ?? null;
        if (!modelId) {
          setActionError(
            engine.models.length === 0
              ? t("engines.downloadModelFirst")
              : t("engines.imageOnlyNotice"),
          );
          return;
        }
        selectEngine(engine.id, modelId);
        await api.startEngine(engine.id, modelId);
      }
    } catch (error) {
      setActionError(errorMessage(error));
    } finally {
      setPowerBusy(false);
    }
  };

  return (
    <div
      ref={contentRef}
      className={cx(
        "panel-surface-text flex flex-col p-2 text-ink select-none antialiased",
        pickerOpen || opacityOpen ? "overflow-visible" : "overflow-hidden",
      )}
      // 光晕强度跟背景同步：背景越透（挡位越低）表面色光晕越浓，
      // 把淡灰文字从亮桌面上托出来；CSS 变量驱动，见 index.css。
      style={
        { "--panel-surface-alpha": surfaceAlpha(opacity) } as React.CSSProperties
      }
    >
      <AnimatePresence mode="wait" initial={false}>
        {!snapshot ? (
          <motion.div
            key="panel-loading"
            // 面板窗口启动即不可见（visible: false）：snapshot 到达时 panel-body
            // 在隐藏窗口里挂载入场，WKWebView 会把透明度动画冻结在首帧
            //（harness 实证），改位移入场。
            initial={{ y: 4 }}
            animate={{ y: 0 }}
            transition={{ duration: 0.18, ease: easings.out }}
            className="surface-card flex flex-col items-center justify-center gap-2 rounded-card px-4 py-6 text-[12px] text-ink3"
          >
            {fatal ? (
              <p className="text-center leading-5 text-bad">{fatal}</p>
            ) : (
              <>
                <Spinner size={13} />
                {t("panel.loading")}
              </>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="panel-body"
            initial={{ y: 4 }}
            animate={{ y: 0 }}
            transition={{ duration: 0.22, ease: easings.out }}
            className="flex flex-col"
          >
    {/* 整圈描边：静态淡色底框始终包住四周；引擎运行时叠一圈主题色
        （--accent-line），不依赖旋转流光——面板窗口隐藏期 WKWebView 会
        冻结 CSS 动画，GlowFrame 的 conic 流光束会停在首帧变成“半圈有
        色半圈无色”，改用整圈静态颜色环。 */}
    <div className="relative flex flex-col rounded-[16px] p-[1.5px]">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-[16px] bg-line-strong/75"
      />
      {/* 运行时叠的主题色环：做成透明填充 + 1.5px 边框的真环——
          卡片背景半透明（透明度挡位）后，整块填充的环会从卡片中间
          透出来把整张卡染成橙色。 */}
      <span
        aria-hidden="true"
        className={cx(
          "pointer-events-none absolute inset-0 rounded-[16px] border-[1.5px] border-transparent transition-colors duration-300",
          running && "border-[color:var(--accent-line)]",
        )}
      />
      {/* 内层实体表面：内圆角 = 外圆角 16 - 描边宽 1.5。卡片高度随内容走：
          头部 + 指标网格 + 活跃会话，底部贴住内容；窗口高度由
          contentRef 量出后同步（set_panel_height）。指标筛选/透明度弹层
          打开时去掉 overflow-hidden：弹层 absolute 往下超出卡片底部，
          overflow-hidden 会把它裁掉；窗口同时临时加高装下弹层。 */}
      <div
        className={cx(
          "relative z-10 flex flex-col gap-1 rounded-[14.5px] p-2.5 shadow-[var(--shadow-card)]",
          pickerOpen || opacityOpen ? "overflow-visible" : "overflow-hidden",
        )}
        // 背景按透明度挡位调淡（感知曲线调实）：窗口透明，桌面从表面色
        // 后透出；文字与图标不随挡位变，保持锐利。
        style={{
          backgroundColor: `color-mix(in oklab, var(--surface) ${surfaceAlpha(
            opacity,
          )}%, transparent)`,
        }}
      >
        {/* 顶部单行拖拽栏（v7 设计）：退出 + MIMI + 引擎 chip + 模型
            chip + ⚙📌✕。整行是拖拽区（无装饰窗口走 drag_panel 命令原生
            拖拽，见 handleHeaderMouseDown；不带 data-tauri-drag-region，
            避免注入脚本重复发起第二条拖拽）；行内按钮自身可点不受拖拽影响。 */}
        <header className="flex shrink-0 flex-col gap-1.5">
          <div
            className="flex h-[34px] shrink-0 cursor-grab items-center gap-2 active:cursor-grabbing"
            data-panel-hit
            onMouseDown={handleHeaderMouseDown}
          >
            {/* 退出按钮：从底部独占一行移到左上角 MIMI 左侧，省一行空间。
                拖拽区内的按钮自身可点（handleHeaderMouseDown 已排除 button）。 */}
            <button
              type="button"
              title={t("panel.quit")}
              aria-label={t("panel.quit")}
              onClick={handleQuit}
              className="flex h-6 w-6 flex-none items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink"
            >
              <Icon name="power" size={11} />
            </button>
            <span className="flex-none text-[12px] font-semibold tracking-[0.5px] text-ink2">
              MIMI
            </span>
            {/* 引擎 chip：状态点 + 引擎名 */}
            <span className="flex min-w-0 flex-none items-center gap-1.5 rounded-full bg-white/7 px-2 py-[3px]">
              <span
                className={cx(
                  "h-1.5 w-1.5 flex-none rounded-full",
                  isPulsing && "animate-pulse",
                )}
                style={{ background: statusToneColor[statusTone] }}
              />
              <span className="truncate text-[10.5px] font-semibold text-ink">
                {engine?.name ?? t("common.noEngineInstalled")}
              </span>
            </span>
            {/* 模型 chip：限宽省略 */}
            <span className="flex min-w-0 max-w-[280px] items-center rounded-full bg-white/7 px-2 py-[3px]">
              <span className="truncate text-[10.5px] text-ink2">
                {model ? displayModel(model) : "—"}
              </span>
            </span>
            {/* 启停按钮：运行中显示停止，未运行显示启动 */}
            <button
              type="button"
              title={powerOn ? t("panel.stopEngine") : t("panel.startEngine")}
              aria-label={powerOn ? t("panel.stopEngine") : t("panel.startEngine")}
              disabled={!engine || powerBusy}
              onClick={() => void handlePower()}
              className={cx(
                "flex h-6 w-6 flex-none items-center justify-center rounded-[7px] outline-none transition-colors focus:outline-none focus-visible:outline-none",
                !engine || powerBusy
                  ? "text-ink3/40"
                  : powerOn
                    ? "text-bad hover:bg-white/10"
                    : "text-good hover:bg-white/10",
              )}
            >
              {powerBusy ? (
                <Spinner size={11} />
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3 w-3"
                  aria-hidden="true"
                >
                  {powerOn ? (
                    // 停止：红色实心圆角方块（fill 随 text-bad 着色）
                    <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
                  ) : (
                    // 启动：三角形
                    <polygon points="7 4 19 12 7 20 7 4" />
                  )}
                </svg>
              )}
            </button>
            <span className="flex-1" />
            {/* 控制簇：透明度 / 极简 / 指标选择 / 钉住 / 收起 */}
            <div className="relative flex shrink-0 items-center gap-0.5">
              {/* 透明度挡位按钮：无极滑杆去掉后的离散选项（20–100%） */}
              <button
                type="button"
                title={t("panel.opacity")}
                aria-label={t("panel.opacity")}
                aria-expanded={opacityOpen}
                onClick={() => setOpacityOpen((open) => !open)}
                className={cx(
                  "flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink",
                  opacityOpen && "bg-white/10 text-ink",
                )}
              >
                {/* 透明度图标：水滴（浓度/透明度通用隐喻） */}
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3 w-3"
                  aria-hidden="true"
                >
                  <path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z" />
                </svg>
              </button>
              {/* 透明度挡位弹层 */}
              <AnimatePresence initial={false}>
                {opacityOpen ? (
                  <motion.div
                    ref={opacityRef}
                    key="opacity-menu"
                    data-panel-hit
                    initial={{ opacity: 0, y: -4, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -4, scale: 0.98 }}
                    transition={{ duration: 0.14, ease: easings.out }}
                    className="absolute right-0 top-7 z-30 w-[96px] rounded-[11px] border border-line bg-surface p-1.5 shadow-[var(--shadow-card)]"
                  >
                    {OPACITY_LEVELS.map((level) => (
                      <button
                        key={level}
                        type="button"
                        onClick={() => handleOpacityLevel(level)}
                        className={cx(
                          "flex w-full items-center justify-between rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8",
                          Math.abs(opacity - level) < 0.01 && "text-accent",
                        )}
                      >
                        <span>{Math.round(level * 100)}%</span>
                        {Math.abs(opacity - level) < 0.01 ? (
                          <Icon name="check" size={11} />
                        ) : null}
                      </button>
                    ))}
                  </motion.div>
                ) : null}
              </AnimatePresence>
              <button
                type="button"
                title={t("panel.minimalMode")}
                aria-label={t("panel.minimalMode")}
                aria-pressed={minimal}
                onClick={handleToggleMinimal}
                className={cx(
                  "flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink",
                  minimal && "bg-accent/15 text-accent",
                )}
              >
                {/* 极简图标：向下收窄箭头（两条斜线收成一点） */}
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-3 w-3"
                  aria-hidden="true"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
              <button
                type="button"
                title={t("panel.pickMetrics")}
                aria-label={t("panel.pickMetrics")}
                onClick={() => setPickerOpen((open) => !open)}
                className={cx(
                  "flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink",
                  pickerOpen && "bg-white/10 text-ink",
                )}
              >
                <Icon name="filter" size={12} />
              </button>
              <button
                type="button"
                title={pinned ? t("panel.unpin") : t("panel.pin")}
                aria-label={pinned ? t("panel.unpin") : t("panel.pin")}
                aria-pressed={pinned}
                onClick={handleTogglePin}
                className={cx(
                  "flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink",
                  pinned && "bg-accent/15 text-accent",
                )}
              >
                <Icon name="pin" size={12} />
              </button>
              <button
                type="button"
                title={t("panel.hidePanel")}
                aria-label={t("panel.hidePanel")}
                onClick={handleShowMain}
                className="flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink"
              >
                <Icon name="close" size={12} />
              </button>
              {/* 指标选择弹层 */}
              <AnimatePresence initial={false}>
                {pickerOpen ? (
                  <motion.div
                    ref={pickerRef}
                    key="metric-picker"
                    data-panel-hit
                    initial={{ opacity: 0, y: -4, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -4, scale: 0.98 }}
                    transition={{ duration: 0.14, ease: easings.out }}
                    className="absolute right-0 top-7 z-30 w-[150px] rounded-[11px] border border-line bg-surface p-1.5 shadow-[var(--shadow-card)]"
                  >
                    {PANEL_METRIC_ORDER.map((key) => (
                      <label
                        key={key}
                        className="flex cursor-pointer items-center gap-2 rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8"
                      >
                        <input
                          type="checkbox"
                          checked={selectedMetrics.includes(key)}
                          onChange={(event) =>
                            handleMetricToggle(key, event.target.checked)
                          }
                          className="h-3 w-3 accent-[var(--accent)]"
                        />
                        {t(`panel.metricNames.${key}`)}
                      </label>
                    ))}
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          </div>

          <AnimatePresence initial={false}>
            {actionError ? (
              <motion.div
                key="action-error"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.2, ease: easings.smooth }}
                className="truncate text-[10.5px] leading-4 text-bad"
                title={actionError}
              >
                {actionError}
              </motion.div>
            ) : null}
          </AnimatePresence>
        </header>

        {/* 指标区：普通模式 3 列网格；极简模式窄条每行最多 5 格，
            超出换行——窗口宽度按最宽一行量出。 */}
        {minimal ? (
          <div
            ref={minimalRef}
            className="grid shrink-0 grid-cols-[repeat(5,max-content)] gap-x-1 self-start rounded-[10px] border border-line bg-well/50 px-0.5 py-1.5 dark:bg-white/[0.03]"
          >
            {selectedMetrics.map((key, index) => (
              <PanelMinimalCell
                key={key}
                metricKey={key}
                label={t(`panel.metricNames.${key}`)}
                divider={index % 5 > 0}
                animatedPrefill={animatedPrefill}
                animatedDecode={animatedDecode}
                contextUsed={contextUsed}
                ceiling={ceiling}
                ctxShare={ctxShare}
                systemMemory={systemMemory}
                totalMem={totalMem}
                memoryFraction={memoryFraction}
                kvRate={kvRate}
                kvPercent={kvPercent}
                savings={savingsInfo}
                systemReadings={systemReadings}
              />
            ))}
          </div>
        ) : (
          <div className="grid shrink-0 grid-cols-3 gap-1.5">
            {selectedMetrics.map((key) => (
              <PanelMetricTile
                key={key}
                metricKey={key}
                label={t(`panel.metricNames.${key}`)}
                prefill={prefill}
                decode={decode}
                animatedPrefill={animatedPrefill}
                animatedDecode={animatedDecode}
                prefillSeries={contiguousRateSeries(prefillSeries)}
                decodeSeries={contiguousRateSeries(live.samples)}
                contextUsed={contextUsed}
                ceiling={ceiling}
                ctxShare={ctxShare}
                ctxPercent={ctxPercent}
                systemMemory={systemMemory}
                engineMemoryBytes={engineMemoryBytes}
                totalMem={totalMem}
                memoryFraction={memoryFraction}
                memoryPercent={memoryPercent}
                kvRate={kvRate}
                kvPercent={kvPercent}
                kvSource={cacheHitInfo.source}
                savings={savingsInfo}
                systemReadings={systemReadings}
              />
            ))}
          </div>
        )}

        {/* 底部：活跃会话（卡片下方，有任务才出现、高度随任务数走）。
            退出按钮已移到头部左上角；透明度滑杆已移除（alpha 仍由设置同步）。 */}
        {activeRows.length > 0 ? (
          <TraySessionList
            maxVisible={Infinity}
            title={t("overview.activeSessions")}
            countLabel={
              activeRows.some((row) => row.phase === "queued")
                ? `${t("overview.inProgress", { count: activeRows.length })} · ${t("overview.queuedCount", { count: activeRows.filter((row) => row.phase === "queued").length })}`
                : t("overview.inProgress", { count: activeRows.length })
            }
          >
            {activeRows.map((row) => (
              <PanelSessionItem
                key={row.id}
                row={row}
                opacity={opacity}
                onStop={(id) => void handleStopRequest(id)}
              />
            ))}
          </TraySessionList>
        ) : null}
      </div>
    </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/// 库 Sparkline 无时间轴（点按下标均匀铺开）：只取距离现在最近的一段连续
/// 采样，间隔超过 2.5s 处断线，避免窗口重开后旧缓冲点跨未采样区间连成假直线。
function contiguousRateSeries(points: RateSample[]): number[] {
  const values: number[] = [];
  for (let index = points.length - 1; index >= 0; index -= 1) {
    // 新收进一个点时连出的线段跨的是 points[index] → points[index+1]
    // （已收的最新邻点），空洞要按这个间隔检查；values 非空时 index+1 必在界内。
    if (values.length > 0 && points[index + 1].at - points[index].at > 2.5) break;
    values.push(points[index].tps);
  }
  return values.reverse();
}

function PanelSessionItem({
  row,
  opacity,
  onStop,
}: {
  row: ActiveRow;
  /// 与卡片主体同一挡位的背景不透明度（文字不受影响）。
  opacity: number;
  onStop: (id: string) => void;
}) {
  const { t } = useTranslation();
  const rawSpeed = row.phase === "prefill" ? row.prefillTps : row.decodeTps;
  const animatedSpeed = useAnimatedNumber(rawSpeed, 220);
  const phaseKey =
    row.phase === "prefill"
      ? "overview.phasePrefill"
      : row.phase === "decode"
        ? "overview.phaseDecode"
        : "overview.phaseQueued";
  const phaseTone: Tone =
    row.phase === "prefill" ? "info" : row.phase === "decode" ? "good" : "neutral";

  // 第二行：数据文案 + 进度条 + 速率/首字（或倒计时）。
  // 预填：实体进度条按比例推进 + 剩余倒计时；解码：绿色满格静止；
  // 排队：灰色流动条。
  let dataText: string;
  let barHtml: React.ReactNode;
  let statsHtml: React.ReactNode;
  if (row.phase === "queued") {
    dataText =
      row.owedTokens !== null && row.owedTokens > 0
        ? t("panel.sessionOwed", { count: tokens(row.owedTokens) })
        : t("panel.sessionWaiting");
    barHtml = (
      <span className="relative h-[4px] flex-1 overflow-hidden rounded-full bg-white/8">
        <span
          className="animate-indeterminate absolute inset-y-0 left-0 w-[28%] rounded-full"
          style={{ background: "color-mix(in oklab, var(--ink3) 56%, transparent)" }}
        />
      </span>
    );
    statsHtml = (
      <span className="num shrink-0 font-mono text-[10.5px] font-medium text-ink3/65">
        —
      </span>
    );
  } else if (row.phase === "prefill") {
    const share =
      row.prefillShare !== null ? row.prefillShare : row.promptProcessed !== null && row.promptTokens ? row.promptProcessed / row.promptTokens : null;
    dataText =
      row.promptProcessed !== null && row.promptTokens
        ? t("panel.sessionProgress", {
            done: tokens(row.promptProcessed),
            total: tokens(row.promptTokens),
          })
        : t("overview.prefilling");
    barHtml = (
      <span className="h-[4px] flex-1 overflow-hidden rounded-full bg-white/8">
        <span
          className="block h-full rounded-full transition-[width] duration-300"
          style={{
            width: `${Math.max(2, (share ?? 0) * 100)}%`,
            background: "var(--info)",
          }}
        />
      </span>
    );
    statsHtml = (
      <span className="flex shrink-0 items-center gap-1.5">
        <span className="num font-mono text-[10.5px] font-semibold text-ink2">
          {animatedSpeed ? `${rate(animatedSpeed)} tok/s` : "—"}
        </span>
        {row.prefillRemaining !== null ? (
          <span className="num text-[10.5px] text-ink3">
            {t("panel.sessionRemaining", { time: duration(row.prefillRemaining) })}
          </span>
        ) : null}
      </span>
    );
  } else {
    dataText = t("panel.sessionGenerated", { count: tokens(row.tokens) });
    barHtml = (
      <span className="h-[4px] flex-1 overflow-hidden rounded-full bg-white/8">
        <span
          className="block h-full rounded-full"
          style={{ width: "100%", background: "var(--good)" }}
        />
      </span>
    );
    statsHtml = (
      <span className="flex shrink-0 items-center gap-1.5">
        <span className="num font-mono text-[10.5px] font-semibold text-ink2">
          {animatedSpeed ? `${rate(animatedSpeed)} tok/s` : "—"}
        </span>
        {row.firstTokenSeconds !== null ? (
          <span className="num text-[10.5px] text-ink3">
            {t("panel.sessionFirstToken", { time: duration(row.firstTokenSeconds) })}
          </span>
        ) : null}
      </span>
    );
  }

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, height: 0, scale: 0.96, transition: { duration: 0.16 } }}
      transition={springs.snappy}
      className="group/sess flex shrink-0 items-center gap-2 rounded-[10px] border border-line px-2.5 py-2 shadow-[var(--shadow-control)]"
      // 背景跟卡片主体同一挡位调淡（同一感知曲线）；文字/进度条不变。
      style={{
        backgroundColor: `color-mix(in oklab, var(--surface) ${surfaceAlpha(
          opacity,
        )}%, transparent)`,
      }}
    >
      <div className="min-w-0 flex-1">
        {/* 第一行：脉冲点 + 相位 pill + 名称（有标题显标题，无标题显模型名） */}
        <div className="flex items-center gap-1.5">
          <PulseDot
            size={5.5}
            color={statusToneColor[phaseTone]}
            active={row.phase !== "queued"}
          />
          <Pill tone={phaseTone} className="!h-[18px] !px-1.5 !text-[10px]">
            {t(phaseKey)}
          </Pill>
          <MarqueeText
            text={row.threadTitle ?? displayModel(row.model)}
            className="min-w-0 flex-1 font-mono text-[11.5px] font-medium text-ink"
          />
        </div>
        {/* 第二行：数据 + 进度条 + 速率/首字 */}
        <div className="mt-1 flex items-center gap-2 pl-3">
          <span className="num shrink-0 text-[10.5px] text-ink3">{dataText}</span>
          {barHtml}
          {statsHtml}
        </div>
      </div>
      {row.cancellable ? (
        <button
          type="button"
          data-panel-hit
          aria-label={t("overview.stopRequest")}
          title={t("overview.stopRequest")}
          onClick={() => onStop(row.id)}
          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-ink3 opacity-70 transition-all hover:bg-[color-mix(in_oklab,var(--bad)_12%,transparent)] hover:text-bad hover:opacity-100"
        >
          <Icon name="stop" size={11} weight="fill" />
        </button>
      ) : null}
    </motion.div>
  );
}

/// 悬浮窗指标磁贴：3 列网格里的一格。速率类带迷你曲线，占用类带进度条，
/// 温度超 85°C 变黄。数据全部由 PanelPage 算好传入，本组件只负责呈现。
function PanelMetricTile({
  metricKey,
  label,
  prefill,
  decode,
  animatedPrefill,
  animatedDecode,
  prefillSeries,
  decodeSeries,
  contextUsed,
  ceiling,
  ctxShare,
  ctxPercent,
  systemMemory,
  engineMemoryBytes,
  totalMem,
  memoryFraction,
  memoryPercent,
  kvRate,
  kvPercent,
  kvSource,
  savings,
  systemReadings,
}: {
  metricKey: PanelMetricKey;
  label: string;
  prefill: { value: number | null; isLive: boolean; pendingTokens: number };
  decode: { value: number | null; isLive: boolean };
  animatedPrefill: number | null;
  animatedDecode: number | null;
  prefillSeries: number[];
  decodeSeries: number[];
  contextUsed: number;
  ceiling: number | null;
  ctxShare: number;
  ctxPercent: string;
  systemMemory: { usedBytes: number; totalBytes: number } | null;
  engineMemoryBytes: number | null;
  totalMem: number;
  memoryFraction: number;
  memoryPercent: string;
  kvRate: number | null;
  kvPercent: string;
  kvSource: "engine" | "recent" | null;
  savings: { pricesSet: boolean; yuan: number; totalTokens: number };
  systemReadings: {
    cpuUsage: number | null;
    gpuUsage: number | null;
    cpuTempC: number | null;
    gpuTempC: number | null;
  } | null;
}) {
  const { t } = useTranslation();

  const tileClass =
    "min-w-0 rounded-[11px] border border-line bg-well/50 px-2.5 py-2 dark:bg-white/[0.035]";
  const labelClass = "truncate text-[10px] text-ink3";
  const valueClass =
    "num mt-0.5 truncate text-[16px] font-semibold leading-tight tracking-[-0.02em]";
  const unitClass = "ml-0.5 text-[9.5px] font-normal text-ink3";
  const subClass = "mt-0.5 truncate text-[9.5px] text-ink3";
  const barClass =
    "mt-1.5 h-[3px] w-full overflow-hidden rounded-full bg-white/8";

  let body: React.ReactNode;
  switch (metricKey) {
    case "prefill":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, prefill.isLive ? "text-accent" : "text-ink")}>
            {animatedPrefill ? rate(animatedPrefill) : "—"}
            {animatedPrefill ? <span className={unitClass}>tok/s</span> : null}
          </div>
          <Sparkline data={prefillSeries} live={prefill.isLive} height={18} />
        </>
      );
      break;
    case "decode":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, "text-ink")}>
            {animatedDecode ? rate(animatedDecode) : "—"}
            {animatedDecode ? <span className={unitClass}>tok/s</span> : null}
          </div>
          <Sparkline data={decodeSeries} live={decode.isLive} height={18} />
        </>
      );
      break;
    case "context":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, "text-ink")}>
            {contextUsed > 0 ? tokens(contextUsed) : ceiling ? "0" : "—"}
            {ceiling ? (
              <span className={unitClass}>/ {tokensShort(ceiling)}</span>
            ) : null}
          </div>
          <div className={barClass}>
            <div
              className="h-full rounded-full bg-[var(--info)] transition-[width] duration-300"
              style={{ width: `${Math.max(2, ctxShare * 100)}%` }}
            />
          </div>
          <div className={subClass}>{ceiling ? ctxPercent : t("overview.unoccupied")}</div>
        </>
      );
      break;
    case "memory":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, "text-ink")}>
            {systemMemory ? memory(systemMemory.usedBytes) : "—"}
            {totalMem > 0 ? <span className={unitClass}>/ {gb(totalMem)}</span> : null}
          </div>
          <div className={barClass}>
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
              style={{ width: `${Math.max(2, memoryFraction * 100)}%` }}
            />
          </div>
          <div className={subClass}>
            {systemMemory
              ? engineMemoryBytes !== null
                ? t("overview.engineMemoryUsage", { value: memory(engineMemoryBytes) })
                : memoryPercent
              : t("overview.unoccupied")}
          </div>
        </>
      );
      break;
    case "kv":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, kvRate !== null ? "text-good" : "text-ink3")}>
            {kvPercent}
          </div>
          <div className={subClass}>
            {kvSource === "engine"
              ? t("overview.kvEngineLive")
              : kvSource === "recent"
                ? t("overview.kvRecentAvg")
                : t("overview.kvNoData")}
          </div>
        </>
      );
      break;
    case "savings":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, savings.pricesSet ? "text-good" : "text-ink3")}>
            {savings.pricesSet ? `¥${savings.yuan.toFixed(2)}` : "—"}
          </div>
          <div className={subClass}>
            {savings.pricesSet
              ? `${tokens(savings.totalTokens)} tok`
              : t("overview.savingsNeedPrice")}
          </div>
        </>
      );
      break;
    case "cpu":
    case "gpu": {
      const usage = metricKey === "cpu" ? systemReadings?.cpuUsage : systemReadings?.gpuUsage;
      const hot = usage !== null && usage !== undefined && usage > 80;
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, usage === null || usage === undefined ? "text-ink3" : hot ? "text-warn" : "text-ink")}>
            {usage !== null && usage !== undefined ? Math.round(usage) : "—"}
            {usage !== null && usage !== undefined ? <span className={unitClass}>%</span> : null}
          </div>
          <div className={barClass}>
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{
                width: `${Math.max(2, usage ?? 0)}%`,
                background: hot ? "var(--warn)" : "var(--accent)",
              }}
            />
          </div>
        </>
      );
      break;
    }
    case "cpuTemp":
    case "gpuTemp": {
      const temp = metricKey === "cpuTemp" ? systemReadings?.cpuTempC : systemReadings?.gpuTempC;
      const hot = temp !== null && temp !== undefined && temp > 85;
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, temp === null || temp === undefined ? "text-ink3" : hot ? "text-warn" : "text-ink")}>
            {temp !== null && temp !== undefined ? Math.round(temp) : "—"}
            {temp !== null && temp !== undefined ? <span className={unitClass}>°C</span> : null}
          </div>
        </>
      );
      break;
    }
  }

  return <div className={tileClass}>{body}</div>;
}

/// 迷你速率曲线：与 TrayMetricTile 的 sparkline 同一口径，点按下标均匀铺开。
function Sparkline({
  data,
  live,
  height,
}: {
  data: number[];
  live: boolean;
  height: number;
}) {
  if (data.length < 2) {
    return <div style={{ height }} />;
  }
  const max = Math.max(...data, 0.001);
  const points = data
    .map((value, index) => {
      const x = (index / (data.length - 1)) * 100;
      const y = height - 2 - (value / max) * (height - 4);
      return `${x},${y}`;
    })
    .join(" ");
  return (
    <svg
      viewBox={`0 0 100 ${height}`}
      preserveAspectRatio="none"
      className="mt-1 block w-full"
      style={{ height }}
      aria-hidden="true"
    >
      <polyline
        points={points}
        fill="none"
        stroke={live ? "var(--accent)" : "var(--ink3)"}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity={live ? 0.9 : 0.5}
      />
    </svg>
  );
}

/// 极简模式单行窄条里的一格：左侧标签垂直居中，右侧两行（上行数值+单位、
/// 下行进度条——只有上下文/内存/CPU/GPU 有，条宽贴合数值不铺满）。格子
/// 内容自适应宽，格间细竖线分隔。
function PanelMinimalCell({
  metricKey,
  label,
  divider,
  animatedPrefill,
  animatedDecode,
  contextUsed,
  ceiling,
  ctxShare,
  systemMemory,
  totalMem,
  memoryFraction,
  kvRate,
  kvPercent,
  savings,
  systemReadings,
}: {
  metricKey: PanelMetricKey;
  label: string;
  divider: boolean;
  animatedPrefill: number | null;
  animatedDecode: number | null;
  contextUsed: number;
  ceiling: number | null;
  ctxShare: number;
  systemMemory: { usedBytes: number; totalBytes: number } | null;
  totalMem: number;
  memoryFraction: number;
  kvRate: number | null;
  kvPercent: string;
  savings: { pricesSet: boolean; yuan: number; totalTokens: number };
  systemReadings: {
    cpuUsage: number | null;
    gpuUsage: number | null;
    cpuTempC: number | null;
    gpuTempC: number | null;
  } | null;
}) {
  const cellClass = cx(
    "flex items-center gap-[5px] px-2 whitespace-nowrap",
    divider && "border-l border-line/70",
  );
  const labelClass = "flex-none text-[9.5px] text-ink3";
  const stackClass = "flex flex-col justify-center gap-[2px]";
  const topClass = "flex items-baseline gap-[3px]";
  const valueClass = "text-[12.5px] font-bold";
  const unitClass = "text-[9px] font-normal text-ink3";
  const barClass = "h-[3px] overflow-hidden rounded-full bg-white/10";

  let value: React.ReactNode;
  let unit: React.ReactNode = null;
  let valueClass2 = valueClass;
  let bar: React.ReactNode = null;
  switch (metricKey) {
    case "prefill":
      value = animatedPrefill ? rate(animatedPrefill) : "—";
      unit = animatedPrefill ? <span className={unitClass}>t/s</span> : null;
      valueClass2 = cx(valueClass, animatedPrefill ? "text-accent" : "text-ink3");
      break;
    case "decode":
      value = animatedDecode ? rate(animatedDecode) : "—";
      unit = animatedDecode ? <span className={unitClass}>t/s</span> : null;
      break;
    case "context":
      value = contextUsed > 0 ? tokens(contextUsed) : ceiling ? "0" : "—";
      unit = ceiling ? <span className={unitClass}>/{tokensShort(ceiling)}</span> : null;
      bar = (
        <span className={barClass} style={{ width: 52 }}>
          <span
            className="block h-full rounded-full bg-[var(--info)] transition-[width] duration-300"
            style={{ width: `${Math.max(2, ctxShare * 100)}%` }}
          />
        </span>
      );
      break;
    case "memory":
      value = systemMemory ? memory(systemMemory.usedBytes) : "—";
      unit = totalMem > 0 ? <span className={unitClass}>/{gb(totalMem)}</span> : null;
      bar = (
        <span className={barClass} style={{ width: 52 }}>
          <span
            className="block h-full rounded-full bg-[var(--accent)] transition-[width] duration-300"
            style={{ width: `${Math.max(2, memoryFraction * 100)}%` }}
          />
        </span>
      );
      break;
    case "kv":
      value = kvPercent;
      valueClass2 = cx(valueClass, kvRate !== null ? "text-good" : "text-ink3");
      break;
    case "savings":
      value = savings.pricesSet ? `¥${savings.yuan.toFixed(2)}` : "—";
      valueClass2 = cx(valueClass, savings.pricesSet ? "text-good" : "text-ink3");
      break;
    case "cpu":
    case "gpu": {
      const usage = metricKey === "cpu" ? systemReadings?.cpuUsage : systemReadings?.gpuUsage;
      const hot = usage !== null && usage !== undefined && usage > 80;
      value = usage !== null && usage !== undefined ? Math.round(usage) : "—";
      unit = usage !== null && usage !== undefined ? <span className={unitClass}>%</span> : null;
      valueClass2 = cx(
        valueClass,
        usage === null || usage === undefined ? "text-ink3" : hot ? "text-warn" : "text-ink",
      );
      bar = (
        <span className={barClass} style={{ width: 44 }}>
          <span
            className="block h-full rounded-full transition-[width] duration-300"
            style={{
              width: `${Math.max(2, usage ?? 0)}%`,
              background: hot ? "var(--warn)" : "var(--accent)",
            }}
          />
        </span>
      );
      break;
    }
    case "cpuTemp":
    case "gpuTemp": {
      const temp = metricKey === "cpuTemp" ? systemReadings?.cpuTempC : systemReadings?.gpuTempC;
      const hot = temp !== null && temp !== undefined && temp > 85;
      value = temp !== null && temp !== undefined ? Math.round(temp) : "—";
      unit = temp !== null && temp !== undefined ? <span className={unitClass}>°C</span> : null;
      valueClass2 = cx(
        valueClass,
        temp === null || temp === undefined ? "text-ink3" : hot ? "text-warn" : "text-ink",
      );
      break;
    }
  }

  return (
    <span className={cellClass}>
      <span className={labelClass}>{label}</span>
      <span className={stackClass}>
        <span className={topClass}>
          <span className={valueClass2}>{value}</span>
          {unit}
        </span>
        {bar}
      </span>
    </span>
  );
}
