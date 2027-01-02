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
  PANEL_METRIC_GROUPS,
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
    swapUsedBytes: number;
    swapTotalBytes: number;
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
  // 头部收纳：卡片行比头部窄时（指标勾得少），右侧只留收起 + 抽屉
  // 按钮，其余四个控制按钮（透明度/极简/指标选择/钉住）进抽屉弹层。
  const [compactHeader, setCompactHeader] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // 弹层点击外部收起：抽屉/指标/透明度三个弹层。useClickOutside 的
  // 回调无参拿不到 target，抽屉需要「点抽屉外且点指标弹层外才关」
  // 的判断（抽屉里点「选择指标」后指标弹层打开，点它的 checkbox
  // 不能把抽屉关了），所以抽屉自己监听 mousedown 查 target。
  // 弹层点击外部收起：抽屉自己监听 mousedown 查 target（见下）；
  // 指标/透明度弹层都内联在抽屉里，不再有独立弹层，
  // useClickOutside 的两个 ref 随平铺弹层一起移除。
  const drawerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!drawerOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (drawerRef.current?.contains(target)) return;
      if (target?.closest("[data-panel-picker]")) return;
      // 点抽屉触发按钮本身不算「点外面」：mousedown 先于 click 到达，
      // 若这里把 drawerOpen 关了，click 的 toggle 拿到已关闭的最新状态
      // 又翻回打开，表现为「抽屉开着时点按钮关不上」。放行给按钮自己的
      // toggle 处理。
      if (target?.closest("[data-panel-drawer-toggle]")) return;
      setDrawerOpen(false);
      // 收纳态下指标列表内联在抽屉里（useClickOutside 的 ref 挂在
      // 非收纳态弹层上，收纳态下为 null 不会自动关），点外面手动关。
      setPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [drawerOpen]);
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
  const headerRef = useRef<HTMLDivElement | null>(null);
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
      // 收纳态抽屉弹层（含内联指标列表）也是 absolute 不占布局高，且比
      // 头部弹层更容易超高（12 项勾选 + 组标签 ≈ 300px+）：不补进窗口
      // 高度就被窗口底边裁掉，用户看到的是「抽屉被截断/消失」。按抽屉
      // 底缘相对内容顶缘的位置算需要的最小窗口高。
      const drawer = drawerRef.current;
      let drawerMinHeight = 0;
      if (drawer && drawerOpen) {
        const drawerBottom = drawer.getBoundingClientRect().bottom;
        drawerMinHeight = Math.ceil(drawerBottom - el.getBoundingClientRect().top) + 8;
      }
      const height = Math.max(
        Math.ceil(el.getBoundingClientRect().height) + pickerHeight + opacityHeight,
        drawerMinHeight,
      );
      const bar = minimalRef.current;
      // 极简模式：指标合并成一行流（flex-wrap，窗口窄时自动换行），
      // 窗口宽直接量窄条自身 offsetWidth，再加窗口内边距(p-2=8×2)
      // +窄条内边距(px-2.5=10×2)+余量(≈4)。scrollWidth 量的是被窗口
      // 压后的宽，不可靠；窄条自己 shrink-0 + 内容自适应不被压。
      let barWidth = 0;
      if (minimal && bar) {
        barWidth = bar.offsetWidth + 4;
      }
      // 普通模式：卡片定宽（128px），窗口宽按可见卡片最多的组定——
      // 横向内边距 = 内容 p-2(8×2) + 描边 1.5×2 + 卡片 p-2.5(10×2) = 39，
      // 卡片间距 gap-1.5(6)。弹层宽于网格时弹窗优先（pickerOpen 同高套路）。
      // selectedMetrics 在组件后部声明，effect 里直接 resolve 避免
      // TDZ；resolvePanelMetrics 是纯函数，结果与 useMemo 一致。
      const visibleSet = new Set(
        resolvePanelMetrics(snapshot?.settings?.panelMetrics),
      );
      const maxTiles = Math.max(
        1,
        ...PANEL_METRIC_GROUPS.map((group) =>
          group.keys.filter((key) => visibleSet.has(key)).length,
        ),
      );
      const gridWidth = 39 + maxTiles * 128 + (maxTiles - 1) * 6;
      // 收纳判断：内容行（普通模式卡片行 / 极简模式窄条）比头部窄时，
      // 右侧只留收起+抽屉，四个控制按钮进弹层。阈值用固定估算而非
      // scrollWidth：收纳后头部变短，若用实宽判断会形成「收纳→头部短
      // →更收纳」的棘轮。内容宽 ≤ 380 时收纳（极简模式窄条同样
      // 参与，它常常比头部窄）。
      const contentWidth = minimal && bar ? barWidth + 36 : gridWidth;
      const compact = contentWidth <= 380;
      setCompactHeader(compact);
      // 头部固有宽：控制簇常驻 ml-auto，auto margin 吃掉自由空间后
      // scrollWidth 恒等于容器宽（自引用），所以统一量子项 offsetWidth
      // 之和 + 间距（gap-2 = 8px），与窗口现宽无关；chip 是内容自适应宽
      // （max-width 只封顶），offsetWidth 量到的就是当前实际占宽。
      const header = headerRef.current;
      const headerWidth = header
        ? Math.ceil(
            Array.from(header.children).reduce(
              (sum, kid) => sum + (kid as HTMLElement).offsetWidth,
              0,
            ) + 8 * Math.max(0, header.children.length - 1),
          ) + 39
        : 400;
      // 普通模式会话区最小宽：MarqueeText 撑宽修掉后，1 卡片的窗口被
      // 头部固有宽（~300）撑着，会话行 260px 内容宽能放下「已生成 X
      // tokens + 进度条 + tok/s + 首字」；再挤一点就把下限抬到 259
      // （360 试过，非极简太宽）。取 259 让窗口 ≈ 300 不顶高。
      const sessionMinWidth = 259 + 39;
      // 收纳态窗口宽：headerWidth 已是固有宽（子项之和），直接与内容
      // 宽取大；min(…, 380) 的夹击只是防子项意外超宽的双保险。
      // 极简模式窗口宽：以窄条实宽为准。头部固有宽在极简模式不可
      // 信——chip 是 flex-1，整行被拉到窗口宽，headerRef 量到的是窗口
      // 宽的自引用值（win=420 就是被 head=381 假固有宽撑出来的，
      // 窄条才 179）。头部固有内容（退出+引擎chip+启停+抽屉+收起
      // ≈ 240）永远 < 窄条+边距，不会反过来挤窄窗口。
      // 极简模式窗口宽：窄条实宽与会话最小宽取大——窄条 180 时窗口
      // ~216，会话行「已生成 + 进度条 + tok/s + 首字」需要 ~260 内容
      // 宽，不取大就挤。会话区占满窗口宽（用户要求），窗口被会话
      // 撑宽时窄条 self-start 靠左不受影响。
      const width = minimal && bar
        ? Math.max(barWidth + 36, sessionMinWidth)
        : compact
          ? Math.max(gridWidth, Math.min(headerWidth, 380), sessionMinWidth)
          : Math.max(gridWidth, headerWidth, sessionMinWidth);
      // 模型 chip 弹性限宽：非收纳态由网格宽驱动（纯计算值，不依赖 DOM，
      // 无「窗口宽→chip 宽→scrollWidth→窗口宽」的死锁）。网格宽 ≥ 560
      // 时限 200，往下线性缩到 96。
      // 收纳态另算：窗口宽夹在 ≤ 380，chip 上限由网格宽驱动而非固定
      // 280——每组只剩 1 张卡时网格宽才 167，固定 280 上限让 chip 按
      // 实际可用空间（≈155）撑开，比整行卡片还宽。chipMax =
      // 网格宽 - 头部除 chip 外的固定件（内边距39 + 退出24 + 引擎chip≈84
      // + 启停24 + 控制簇≈74 + 间距≈32 ≈ 277，取整 241 留余量），
      // 卡片少 chip 窄、卡片多 chip 宽，与网格联动。
      // CSS 变量同步到 chip 的 max-width；短模型名时 chip 照旧自适应内容宽。
      // CSS 变量同步到 chip 的 max-width；短模型名时 chip 照旧自适应内容宽。
      const chipMax = compact
        ? Math.max(96, Math.min(280, gridWidth - 241))
        : Math.round(
            Math.max(96, Math.min(200, 96 + ((gridWidth - 167) / 393) * 104)),
          );
      contentRef.current?.style.setProperty("--panel-chip-max", `${chipMax}px`);
      const prev = lastSizeRef.current;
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
    // 指标勾选变化入依赖：勾选后窗口宽必须跟着重算（之前依赖
    // snapshot 的异步更新时序，读到旧值导致 4 卡切 1 卡后窗口不缩）。
  }, [snapshot, minimal, pickerOpen, opacityOpen, compactHeader, drawerOpen, snapshot?.settings?.panelMetrics]);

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
        // label/[data-panel-picker]/[data-panel-drawer]：抽屉内联指标列表的
        // 行是 label（点它切换 checkbox），列表与抽屉本体也不是拖拽区——
        // 不排除的话在抽屉里点组标签/行空白会发起面板拖拽并把三个弹层全关。
        'button, a, input, select, textarea, label, [role="button"], [role="tab"], [data-panel-picker], [data-panel-drawer]',
      )
    ) {
      return;
    }
    // 点头部空白处（非按钮）时收起所有弹层：useClickOutside 监听的是
    // document 的 mousedown，但头部拖拽接管事件后弹层 ref 的 contains
    // 检测来不及跑（拖拽是模态的），手动补一刀。
    setDrawerOpen(false);
    setPickerOpen(false);
    setOpacityOpen(false);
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
      // 至少保留一个指标：取消最后一项时忽略操作，避免指标区整体
      // 空掉（宽度/收纳逻辑都依赖至少一项）。
      if (next.length === 0) return;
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

  // 上下文占用保留：与概览页同口径——空闲时引擎不报上下文（Splash 的
  // context_tokens 只在有活跃请求时有值），悬浮窗照旧算出 0 归零；
  // 记住最后一次非零读数，会话结束后卡片继续显示最后值。
  const lastContextRef = useRef(0);
  if (contextUsed > 0) lastContextRef.current = contextUsed;
  const contextDisplay = contextUsed > 0 ? contextUsed : lastContextRef.current;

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

  // 首字延迟分位数：取最近 20 次成功请求的 firstTokenMs（含排队，体验
  // 口径），p95 主显、p50 进副文案。后端 RequestRecord 已落盘，纯前端聚合。
  const ttftInfo = useMemo(() => {
    const values = live.recent
      .slice(0, 20)
      .map((row) => row.firstTokenMs)
      .filter((value): value is number => value !== null && value > 0)
      .sort((a, b) => a - b);
    if (values.length === 0) return { p95Ms: null, p50Ms: null, count: 0 };
    const percentile = (q: number) =>
      values[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)];
    return { p95Ms: percentile(0.95), p50Ms: percentile(0.5), count: values.length };
  }, [live.recent]);

  // 草稿接受率：仅 mtplx 系投机解码引擎上报，其余引擎为 null。
  const draftAcceptance = running ? (runtime?.draftAcceptance ?? null) : null;

  // Swap：内存打满开始交换是本地推理掉速的头号元凶，单独一格区分
  // 「内存紧」和「已在掉速」。
  const swapInfo = systemMemory
    ? {
        usedBytes: systemMemory.swapUsedBytes,
        totalBytes: systemMemory.swapTotalBytes,
      }
    : null;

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
  // 进度条与百分比跟数字同口径：用保留值 contextDisplay，否则会话
  // 结束后数字留着、进度条却归零。
  const ctxShare =
    ceiling && ceiling > 0 ? Math.min(1, contextDisplay / ceiling) : 0;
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
        pickerOpen || opacityOpen || drawerOpen ? "overflow-visible" : "overflow-hidden",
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
          pickerOpen || opacityOpen || drawerOpen ? "overflow-visible" : "overflow-hidden",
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
            ref={headerRef}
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
            {/* MIMI 字标已去掉：头部收窄把空间让给指标区，品牌展示
                由窗口本身的圆角描边承担。左端只剩状态点 + 引擎 chip。 */}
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
            {/* 模型 chip：内容自适应宽 + max-width 封顶（--panel-chip-max，
                由尺寸同步 effect 写入）。短模型名 chip 收窄贴住文字，长名
                超长省略号截断。两种模式都 flex-1：控制簇 ml-auto 靠右后，
                窗口比头部固有宽多出的空间由 chip 拉宽填掉，不留悬空空
                白；chipMax 封顶保证不会超宽（非极简模式 chipMax 由网格
                宽驱动，窗口宽 ≥ 网格宽时 chip 最多到上限）。 */}
            <span
              className="flex min-w-0 flex-1 items-center rounded-full bg-white/7 px-2 py-[3px]"
              style={{ maxWidth: "var(--panel-chip-max, 200px)" }}
            >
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
            {/* 控制簇：抽屉按钮常驻——不随宽度切换平铺/收纳（交互统一），
                右侧只留抽屉 + 收起，透明度/极简/指标选择/钉住四个控件
                进抽屉弹层。不用 ml-auto：窗口宽由网格/会话区决定、常比
                头部内容宽，靠右会把多余空间全堆在启停和抽屉按钮之间；
                紧跟启停按钮排列。 */}
            <div className="relative ml-auto flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    title={t("panel.moreControls")}
                    aria-label={t("panel.moreControls")}
                    aria-expanded={drawerOpen}
                    data-panel-drawer-toggle
                    onClick={() => setDrawerOpen((open) => !open)}
                    className={cx(
                      "flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink",
                      drawerOpen && "bg-white/10 text-ink",
                    )}
                  >
                    <Icon name="more" size={12} />
                  </button>
                  {/* 抽屉弹层：四个收纳按钮竖排，激活态同头部平铺口径 */}
                  <AnimatePresence initial={false}>
                    {drawerOpen ? (
                      <motion.div
                        ref={drawerRef}
                        key="controls-drawer"
                        data-panel-hit
                        data-panel-drawer
                        initial={{ opacity: 0, y: -4, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: -4, scale: 0.98 }}
                        transition={{ duration: 0.14, ease: easings.out }}
                        className="absolute right-0 top-7 z-30 flex w-[132px] flex-col gap-0.5 rounded-[11px] border border-line bg-surface p-1.5 shadow-[var(--shadow-card)]"
                      >
                        <button
                          type="button"
                          onClick={() => setOpacityOpen((open) => !open)}
                          className={cx(
                            "flex items-center gap-2 rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8",
                            opacityOpen && "bg-white/10 text-accent",
                          )}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3" aria-hidden="true">
                            <path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z" />
                          </svg>
                          {t("panel.opacity")}
                          <span className="ml-auto num text-[10px] text-ink3">{Math.round(opacity * 100)}%</span>
                        </button>
                        {/* 抽屉态下透明度弹层 DOM 不存在（只在非收纳态
                            渲染），直接内联挡位横排，点了就生效。 */}
                        {opacityOpen ? (
                          <div className="flex gap-0.5 px-1.5 pb-1">
                            {OPACITY_LEVELS.map((level) => (
                              <button
                                key={level}
                                type="button"
                                onClick={() => handleOpacityLevel(level)}
                                className={cx(
                                  "num flex-1 rounded-[5px] py-0.5 text-[9.5px] transition-colors",
                                  Math.abs(opacity - level) < 0.01
                                    ? "bg-accent/15 text-accent"
                                    : "text-ink3 hover:bg-white/8 hover:text-ink",
                                )}
                              >
                                {Math.round(level * 100)}
                              </button>
                            ))}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            handleToggleMinimal();
                            // 动作型按钮：点完即收抽屉，用户去面板上
                            // 看结果；指标勾选行是连续操作不在此列。
                            setDrawerOpen(false);
                          }}
                          className={cx(
                            "flex items-center gap-2 rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8",
                            minimal && "bg-white/10 text-accent",
                          )}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-3 w-3" aria-hidden="true">
                            <polyline points="6 9 12 15 18 9" />
                          </svg>
                          {t("panel.minimalMode")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPickerOpen((open) => !open)}
                          className={cx(
                            "flex items-center gap-2 rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8",
                            pickerOpen && "bg-white/10 text-accent",
                          )}
                        >
                          <Icon name="filter" size={12} />
                          {t("panel.pickMetrics")}
                        </button>
                        {/* 收纳态下指标弹层和控制簇的 absolute 弹层重叠
                            （都是 right-0 top-7 z-30），点抽屉里「选择指标」
                            后指标弹层正好盖住抽屉——用户看到的就是「抽屉
                            消失」。指标列表直接内联在抽屉里展开，不依赖
                            absolute 定位。 */}
                        {pickerOpen ? (
                          <div
                            data-panel-picker
                            className="flex flex-col gap-0.5 rounded-[9px] border border-line/60 bg-well/40 px-1 py-1 dark:bg-white/[0.02]"
                          >
                            {PANEL_METRIC_GROUPS.map((group) => (
                              <div key={group.id}>
                                <div className="px-1 pb-0.5 pt-1 text-[9px] font-semibold tracking-[0.5px] text-ink3 first:pt-0">
                                  {t(`panel.metricGroups.${group.id}`)}
                                </div>
                                {group.keys.map((key) => (
                                  <label
                                    key={key}
                                    className="flex cursor-pointer items-center gap-1.5 rounded-[6px] px-1 py-[3px] text-[10.5px] text-ink hover:bg-white/8"
                                  >
                                    <input
                                      type="checkbox"
                                      checked={selectedMetrics.includes(key)}
                                      onChange={(event) =>
                                        handleMetricToggle(key, event.target.checked)
                                      }
                                      className="h-2.5 w-2.5 accent-[var(--accent)]"
                                    />
                                    {t(`panel.metricNames.${key}`)}
                                  </label>
                                ))}
                              </div>
                            ))}
                          </div>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            handleTogglePin();
                            setDrawerOpen(false);
                          }}
                          className={cx(
                            "flex items-center gap-2 rounded-[7px] px-1.5 py-1 text-[11px] text-ink hover:bg-white/8",
                            pinned && "bg-white/10 text-accent",
                          )}
                        >
                          <Icon name="pin" size={12} />
                          {pinned ? t("panel.unpin") : t("panel.pin")}
                        </button>
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                  <button
                    type="button"
                    title={t("panel.hidePanel")}
                    aria-label={t("panel.hidePanel")}
                    onClick={handleShowMain}
                    className="flex h-6 w-6 items-center justify-center rounded-[7px] text-ink3 transition-colors hover:bg-white/10 hover:text-ink"
                  >
                    <Icon name="close" size={12} />
                  </button>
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

        {/* 指标区：按组呈现（推理性能 / 上下文与缓存 / 系统资源）。
            普通模式：每组一行定宽卡片（128px），组间分割线 + 组标签，
            窗口宽按卡片最多的组定（见宽度同步）；空组整组隐藏。
            极简模式：所有选中指标合并成一行流，每格「短标签 + 数值 +
            单位」同行基线对齐，无组名标签列、无进度条、无堆叠。 */}
        {minimal ? (
          <div
            ref={minimalRef}
            className="flex w-max shrink-0 items-baseline gap-x-3 gap-y-1 self-start rounded-[10px] border border-line bg-well/50 px-2.5 py-1.5 dark:bg-white/[0.03]"
          >
            {PANEL_METRIC_ORDER.filter((key) =>
              selectedMetrics.includes(key),
            ).map((key) => (
              <PanelMinimalCell
                key={key}
                metricKey={key}
                label={t(`panel.metricNamesShort.${key}`)}
                animatedPrefill={animatedPrefill}
                animatedDecode={animatedDecode}
                prefillLive={prefill.isLive}
                decodeLive={decode.isLive}
                ttftInfo={ttftInfo}
                queueDepth={waitingCount}
                draftAcceptance={draftAcceptance}
                contextUsed={contextDisplay}
                ceiling={ceiling}
                ctxShare={ctxShare}
                systemMemory={systemMemory}
                totalMem={totalMem}
                memoryFraction={memoryFraction}
                kvRate={kvRate}
                kvPercent={kvPercent}
                savings={savingsInfo}
                swapInfo={swapInfo}
                systemReadings={systemReadings}
              />
            ))}
          </div>
        ) : (
          <div className="flex shrink-0 flex-col gap-1.5">
            {PANEL_METRIC_GROUPS.map((group, groupIndex) => {
              const keys = group.keys.filter((key) =>
                selectedMetrics.includes(key),
              );
              if (keys.length === 0) return null;
              return (
                <div
                  key={group.id}
                  className={cx(
                    "flex flex-col gap-1",
                    groupIndex > 0 && "border-t border-line pt-1.5",
                  )}
                >
                  <div className="pl-0.5 text-[9.5px] font-semibold uppercase tracking-[0.8px] text-ink3">
                    {t(`panel.metricGroups.${group.id}`)}
                  </div>
                  <div className="flex gap-1.5">
                    {keys.map((key) => (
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
                        ttftInfo={ttftInfo}
                        queueDepth={waitingCount}
                        draftAcceptance={draftAcceptance}
                        contextUsed={contextDisplay}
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
                        swapInfo={swapInfo}
                        systemReadings={systemReadings}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* 底部：活跃会话（卡片下方，有任务才出现、高度随任务数走）。
            退出按钮已移到头部左上角；透明度滑杆已移除（alpha 仍由设置同步）。
            会话区占满窗口宽（极简/非极简一致），不与上方指标区对齐。
            极简模式：单行流——相位词 + 行首强调数字（预填态剩余时间
            accent 橙 / 解码态 tok/s 绿 / 排队态灰色）+ 模型名截断 +
            数据 + tok/s + 停止；去壳去标题去边框去进度条。
            非极简：TraySessionList 壳 + 两行卡（PanelSessionItem）。 */}
        {activeRows.length > 0 ? (
          minimal ? (
            <div className="flex shrink-0 flex-col gap-1 self-stretch">
              {activeRows.map((row) => (
                <PanelMinimalSessionItem
                  key={row.id}
                  row={row}
                  onStop={(id) => void handleStopRequest(id)}
                />
              ))}
            </div>
          ) : (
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
          )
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
      // 预填进度条收窄到 max-w-[120px]：行内 tok/s 和剩余倒计时
      // shrink-0，进度条 flex-1 占满会把右侧文字挤到截断；定宽让出空间。
      <span className="h-[4px] w-full max-w-[120px] shrink overflow-hidden rounded-full bg-white/8">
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
        {animatedSpeed ? (
          <span className="num font-mono text-[10.5px] font-semibold text-ink2">
            {rate(animatedSpeed)} tok/s
          </span>
        ) : null}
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
        {animatedSpeed ? (
          <span className="num font-mono text-[10.5px] font-semibold text-ink2">
            {rate(animatedSpeed)} tok/s
          </span>
        ) : null}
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
          {/* MarqueeText 换成纯截断：它的内层 span 是 whitespace-nowrap，
              min-width 断链时按模型名全文宽参与父级 max-content 计算，
              把卡片区/会话区/窗口一起撑宽（win=420 vs gridW=167 的元凶）。
              悬浮窗场景不需要跑马灯，截断足够。 */}
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium text-ink">
            {row.threadTitle ?? displayModel(row.model)}
          </span>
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

/// 极简模式会话单行流：相位词 + 行首强调数字 + 模型名截断 + 数据 +
/// tok/s + 停止按钮。预填态行首「剩余 Xs」accent 橙（行内唯一强调，
/// 用户重点）；解码态 tok/s 升为行首 good 绿；排队态灰色待填。
/// 无壳无标题无边框无进度条，与指标区一行流同风格。
function PanelMinimalSessionItem({
  row,
  onStop,
}: {
  row: ActiveRow;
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
  const phaseTextClass =
    row.phase === "prefill"
      ? "text-info"
      : row.phase === "decode"
        ? "text-good"
        : "text-ink3";

  // 行首强调数字：预填→剩余时间（accent）；解码→tok/s（good）；
  // 排队→待填 token 数（灰）。
  let hero: React.ReactNode;
  if (row.phase === "prefill") {
    hero = (
      <span className="num shrink-0 text-[13px] font-semibold text-accent">
        {row.prefillRemaining !== null
          ? t("panel.sessionRemaining", { time: duration(row.prefillRemaining) })
          : t("overview.prefilling")}
      </span>
    );
  } else if (row.phase === "decode") {
    hero = (
      <span className="num shrink-0 font-mono text-[12px] font-semibold text-good">
        {animatedSpeed ? rate(animatedSpeed) : "—"}
        <span className="ml-0.5 text-[9px] font-normal text-ink3">t/s</span>
      </span>
    );
  } else {
    hero = (
      <span className="num shrink-0 text-[11.5px] font-medium text-ink3">
        {row.owedTokens !== null && row.owedTokens > 0
          ? t("panel.sessionOwed", { count: tokens(row.owedTokens) })
          : t("panel.sessionWaiting")}
      </span>
    );
  }

  // 行尾数据：预填→已填/总量；解码→已生成 token 数；排队无。
  const dataText =
    row.phase === "prefill"
      ? row.promptProcessed !== null && row.promptTokens
        ? `${tokens(row.promptProcessed)}/${tokens(row.promptTokens)}`
        : null
      : row.phase === "decode"
        ? t("panel.sessionGenerated", { count: tokens(row.tokens) })
        : null;
  // 解码态 tok/s 已上行首，不重复；预填态保留速率。
  const showTps = row.phase === "prefill" && animatedSpeed;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, height: 0, transition: { duration: 0.14 } }}
      className="flex items-center gap-2 rounded-[8px] px-1.5 py-[3px]"
    >
      <PulseDot
        size={5.5}
        color={statusToneColor[phaseTone]}
        active={row.phase !== "queued"}
      />
      <span className={cx("w-[30px] shrink-0 text-[10px] font-semibold", phaseTextClass)}>
        {t(phaseKey)}
      </span>
      {hero}
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink2">
        {row.threadTitle ?? displayModel(row.model)}
      </span>
      {dataText ? (
        <span className="num shrink-0 text-[10.5px] text-ink3">{dataText}</span>
      ) : null}
      {showTps ? (
        <span className="num shrink-0 font-mono text-[10.5px] font-semibold text-ink2">
          {rate(animatedSpeed)} t/s
        </span>
      ) : null}
      {row.cancellable ? (
        <button
          type="button"
          data-panel-hit
          aria-label={t("overview.stopRequest")}
          title={t("overview.stopRequest")}
          onClick={() => onStop(row.id)}
          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-ink3 opacity-70 transition-all hover:bg-[color-mix(in_oklab,var(--bad)_12%,transparent)] hover:text-bad hover:opacity-100"
        >
          <Icon name="stop" size={10} weight="fill" />
        </button>
      ) : (
        <span className="h-5 w-5 shrink-0" />
      )}
    </motion.div>
  );
}

/// 悬浮窗指标磁贴：分组行里的一格，定宽 128px（窗口宽按卡片最多的组
/// 定）。速率类带迷你曲线，占用类带进度条，温度超 85°C 变黄。
/// 数据全部由 PanelPage 算好传入，本组件只负责呈现。
function PanelMetricTile({
  metricKey,
  label,
  prefill,
  decode,
  animatedPrefill,
  animatedDecode,
  prefillSeries,
  decodeSeries,
  ttftInfo,
  queueDepth,
  draftAcceptance,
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
  swapInfo,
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
  ttftInfo: { p95Ms: number | null; p50Ms: number | null; count: number };
  queueDepth: number;
  draftAcceptance: number | null;
  contextUsed: number;
  ceiling: number | null;
  ctxShare: number;
  ctxPercent: string;
  systemMemory: {
    usedBytes: number;
    totalBytes: number;
    swapUsedBytes: number;
    swapTotalBytes: number;
  } | null;
  engineMemoryBytes: number | null;
  totalMem: number;
  memoryFraction: number;
  memoryPercent: string;
  kvRate: number | null;
  kvPercent: string;
  kvSource: "engine" | "recent" | null;
  savings: { pricesSet: boolean; yuan: number; totalTokens: number };
  swapInfo: { usedBytes: number; totalBytes: number } | null;
  systemReadings: {
    cpuUsage: number | null;
    gpuUsage: number | null;
    cpuTempC: number | null;
    gpuTempC: number | null;
  } | null;
}) {
  const { t } = useTranslation();

  const tileClass =
    "w-[128px] shrink-0 min-w-0 rounded-[11px] border border-line bg-well/50 px-2.5 py-2 dark:bg-white/[0.035]";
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
          {/* 相位语义色与脉冲点/Pill 同口径：预填 info 蓝、解码 good 绿。 */}
          <div className={cx(valueClass, prefill.isLive ? "text-info" : "text-ink")}>
            {animatedPrefill ? rate(animatedPrefill) : "—"}
            {animatedPrefill ? <span className={unitClass}>tok/s</span> : null}
          </div>
          <Sparkline data={prefillSeries} live={prefill.isLive} height={18} liveColor="var(--info)" />
        </>
      );
      break;
    case "decode":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          {/* 与预填对称：解码活跃时数字变 good 绿（预填是 accent 橙），
              空闲回落 ink 白。 */}
          <div className={cx(valueClass, decode.isLive ? "text-good" : "text-ink")}>
            {animatedDecode ? rate(animatedDecode) : "—"}
            {animatedDecode ? <span className={unitClass}>tok/s</span> : null}
          </div>
          <Sparkline data={decodeSeries} live={decode.isLive} height={18} liveColor="var(--good)" />
        </>
      );
      break;
    case "context": {
      // 上下文占用是负载指标，与内存同套色阶：≤70% 白 → 70–90%
      // 白→黄 → >90% 黄→红；数字与进度条同色，无 ceiling 灰。
      const ctxColor = (share: number): string => {
        const v = Math.max(0, Math.min(1, share));
        if (v <= 0.7) return "var(--ink)";
        if (v <= 0.9) {
          const t = (v - 0.7) / 0.2;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 0.9) / 0.1;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div
            className={cx(valueClass, !ceiling ? "text-ink3" : "")}
            style={ceiling ? { color: ctxColor(ctxShare) } : undefined}
          >
            {contextUsed > 0 ? tokens(contextUsed) : ceiling ? "0" : "—"}
            {ceiling ? (
              <span className={unitClass}>/ {tokensShort(ceiling)}</span>
            ) : null}
          </div>
          <div className={barClass}>
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{
                width: `${Math.max(2, ctxShare * 100)}%`,
                background: ceiling ? ctxColor(ctxShare) : "var(--ink3)",
              }}
            />
          </div>
          <div className={subClass}>{ceiling ? ctxPercent : t("overview.unoccupied")}</div>
        </>
      );
      break;
    }
    case "memory": {
      // 数字颜色随占用比例连续变化：≤70% ink 白 → 70–90% 白→黄插值
      // → >90% 黄→红插值；无读数时 ink3 灰。与 cpuGpu/temps 同套 color-mix。
      const memColor = (fraction: number): string => {
        const v = Math.max(0, Math.min(1, fraction));
        if (v <= 0.7) return "var(--ink)";
        if (v <= 0.9) {
          const t = (v - 0.7) / 0.2;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 0.9) / 0.1;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div
            className={cx(valueClass, !systemMemory ? "text-ink3" : "")}
            style={systemMemory ? { color: memColor(memoryFraction) } : undefined}
          >
            {systemMemory ? memory(systemMemory.usedBytes) : "—"}
            {totalMem > 0 ? <span className={unitClass}>/ {gb(totalMem)}</span> : null}
          </div>
          <div className={barClass}>
            {/* 进度条与数字同套负载色阶（≤70% 白→黄→红），不再用品牌橙。 */}
            <div
              className="h-full rounded-full transition-[width] duration-300"
              style={{
                width: `${Math.max(2, memoryFraction * 100)}%`,
                background: systemMemory ? memColor(memoryFraction) : "var(--ink3)",
              }}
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
    }
    case "kv":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          {/* 颜色收敛：静态指标不配相位色，有数据白、无数据灰。 */}
          <div className={cx(valueClass, kvRate !== null ? "text-ink" : "text-ink3")}>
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
          <div className={cx(valueClass, savings.pricesSet ? "text-ink" : "text-ink3")}>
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
    case "ttft":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, ttftInfo.p95Ms !== null ? "text-ink" : "text-ink3")}>
            {ttftInfo.p95Ms !== null ? (ttftInfo.p95Ms / 1000).toFixed(1) : "—"}
            {ttftInfo.p95Ms !== null ? <span className={unitClass}>s</span> : null}
          </div>
          <div className={subClass}>
            {ttftInfo.count > 0 && ttftInfo.p50Ms !== null
              ? t("panel.ttftRecent", {
                  count: ttftInfo.count,
                  p50: `${(ttftInfo.p50Ms / 1000).toFixed(1)}s`,
                })
              : t("panel.ttftNoData")}
          </div>
        </>
      );
      break;
    case "queue":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, queueDepth > 0 ? "text-warn" : "text-ink")}>
            {queueDepth}
          </div>
          <div className={subClass}>{t("panel.queueHint")}</div>
        </>
      );
      break;
    case "draft":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, draftAcceptance !== null ? "text-ink" : "text-ink3")}>
            {draftAcceptance !== null ? `${Math.round(draftAcceptance * 100)}%` : "—"}
          </div>
          <div className={subClass}>{t("panel.draftHint")}</div>
        </>
      );
      break;
    case "swap":
      body = (
        <>
          <div className={labelClass}>{label}</div>
          <div className={cx(valueClass, swapInfo && swapInfo.usedBytes > 0 ? "text-warn" : "text-ink3")}>
            {swapInfo && swapInfo.usedBytes > 0 ? memory(swapInfo.usedBytes) : "0"}
            {swapInfo && swapInfo.usedBytes > 0 ? null : <span className={unitClass}>B</span>}
          </div>
          <div className={subClass}>
            {swapInfo && swapInfo.usedBytes > 0
              ? t("panel.swapHint")
              : t("panel.swapFree")}
          </div>
        </>
      );
      break;
    case "cpuGpu": {
      const cpu = systemReadings?.cpuUsage;
      const gpu = systemReadings?.gpuUsage;
      // 卡片内左右分半：各自微型标签 + 数字 + 进度条，数字与条一一对应；
      // 顶部不再有总标签（左右半标签已承担标识），卡片整体尺寸不变。
      const halfLabelClass = "truncate text-[10px] text-ink3";
      const halfValueClass =
        "num mt-0.5 truncate text-[16px] font-semibold leading-tight tracking-[-0.02em]";
      const halfUnitClass = "ml-0.5 text-[9.5px] font-normal text-ink3";
      const halfBarClass = "mt-1.5 h-[3px] w-full overflow-hidden rounded-full bg-white/8";
      // 颜色与内存卡片同口径，随占用比例连续变化：≤50% ink 白 →
      // 50–75% 白→黄插值 → >75% 黄→红插值；数字与进度条同色，
      // 无读数时保持 ink3 灰。
      const usageColor = (value: number): string => {
        const v = Math.max(0, Math.min(100, value));
        if (v <= 50) return "var(--ink)";
        if (v <= 75) {
          const t = (v - 50) / 25;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 75) / 25;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      const renderHalf = (
        name: string,
        reading: number | null | undefined,
      ) => {
        const has = reading !== null && reading !== undefined;
        const color = has ? usageColor(reading) : null;
        return (
          <div className="min-w-0">
            <div className={halfLabelClass}>{name}</div>
            <div
              className={cx(halfValueClass, !has ? "text-ink3" : "")}
              style={color ? { color } : undefined}
            >
              {has ? Math.round(reading) : "—"}
              <span className={halfUnitClass}>%</span>
            </div>
            <div className={halfBarClass}>
              <div
                className="h-full rounded-full transition-[width] duration-300"
                style={{
                  width: `${Math.max(2, reading ?? 0)}%`,
                  background: color ?? "var(--ink3)",
                }}
              />
            </div>
          </div>
        );
      };
      body = (
        <div className="grid grid-cols-2 gap-2">
          {renderHalf("CPU", cpu)}
          {renderHalf("GPU", gpu)}
        </div>
      );
      break;
    }
    case "temps": {
      const cpuTemp = systemReadings?.cpuTempC;
      const gpuTemp = systemReadings?.gpuTempC;
      // 与 cpuGpu 卡片同构：卡片内左右分半，各自微型标签 + 数字，无顶部总标签。
      const halfLabelClass = "truncate text-[10px] text-ink3";
      const halfValueClass =
        "num mt-0.5 truncate text-[16px] font-semibold leading-tight tracking-[-0.02em]";
      const halfUnitClass = "ml-0.5 text-[9.5px] font-normal text-ink3";
      // 温度数字颜色随数值连续变化：<60°C ink 白 → 60–85°C 白→黄插值 → >85°C 黄→红插值；
      // 无读数时保持 ink3 灰。上限按 100°C 顶格（插值基准）。
      const tempColor = (value: number): string => {
        const v = Math.max(0, Math.min(100, value));
        if (v <= 60) return "var(--ink)";
        if (v <= 85) {
          const t = (v - 60) / 25;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 85) / 15;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      const renderTempHalf = (
        name: string,
        reading: number | null | undefined,
      ) => {
        const has = reading !== null && reading !== undefined;
        return (
          <div className="min-w-0">
            <div className={halfLabelClass}>{name}</div>
            <div
              className={cx(halfValueClass, !has ? "text-ink3" : "")}
              style={has ? { color: tempColor(reading) } : undefined}
            >
              {has ? Math.round(reading) : "—"}
              <span className={halfUnitClass}>°C</span>
            </div>
          </div>
        );
      };
      body = (
        <div className="grid grid-cols-2 gap-2">
          {renderTempHalf("CPU", cpuTemp)}
          {renderTempHalf("GPU", gpuTemp)}
        </div>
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
  liveColor = "var(--accent)",
}: {
  data: number[];
  live: boolean;
  height: number;
  /// 活跃时曲线颜色：预填 accent 橙、解码 good 绿，与各自数字同色。
  liveColor?: string;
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
        stroke={live ? liveColor : "var(--ink3)"}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity={live ? 0.9 : 0.5}
      />
    </svg>
  );
}

/// 极简模式一行流里的一格：短标签 + 数值 + 单位同行基线对齐，无堆叠
/// 无进度条。格子内容自适应宽，格距由容器 gap 控制。
function PanelMinimalCell({
  metricKey,
  label,
  animatedPrefill,
  animatedDecode,
  prefillLive,
  decodeLive,
  ttftInfo,
  queueDepth,
  draftAcceptance,
  contextUsed,
  ceiling,
  ctxShare,
  systemMemory,
  totalMem,
  memoryFraction,
  kvRate,
  kvPercent,
  savings,
  swapInfo,
  systemReadings,
}: {
  metricKey: PanelMetricKey;
  label: string;
  animatedPrefill: number | null;
  animatedDecode: number | null;
  /// 相位是否活跃：与数字显示解耦（显示回退最后非零读数，
  /// 颜色必须用 isLive 判断）。
  prefillLive: boolean;
  decodeLive: boolean;
  ttftInfo: { p95Ms: number | null; p50Ms: number | null; count: number };
  queueDepth: number;
  draftAcceptance: number | null;
  contextUsed: number;
  ceiling: number | null;
  ctxShare: number;
  systemMemory: {
    usedBytes: number;
    totalBytes: number;
    swapUsedBytes: number;
    swapTotalBytes: number;
  } | null;
  totalMem: number;
  memoryFraction: number;
  kvRate: number | null;
  kvPercent: string;
  savings: { pricesSet: boolean; yuan: number; totalTokens: number };
  swapInfo: { usedBytes: number; totalBytes: number } | null;
  systemReadings: {
    cpuUsage: number | null;
    gpuUsage: number | null;
    cpuTempC: number | null;
    gpuTempC: number | null;
  } | null;
}) {
  const cellClass = "flex items-baseline gap-1 whitespace-nowrap";
  const labelClass = "flex-none text-[9px] text-ink3";
  const valueClass = "text-[12px] font-semibold tabular-nums tracking-[-0.01em]";
  const unitClass = "text-[9px] font-normal text-ink3";

  let value: React.ReactNode;
  let unit: React.ReactNode = null;
  let valueClass2 = valueClass;
  let valueStyle: React.CSSProperties | undefined;
  switch (metricKey) {
    case "prefill": {
      // 颜色用 isLive 判断（与数字显示解耦）：prefillDisplay 回退到
      // 最后非零读数，animatedPrefill 空闲后仍非 null，不能用它判相位。
      value = animatedPrefill ? rate(animatedPrefill) : "—";
      unit = animatedPrefill ? <span className={unitClass}>t/s</span> : null;
      // 相位语义色与非极简直同口径：预填 info 蓝、解码 good 绿；
      // 空闲回归白。
      valueClass2 = cx(valueClass, prefillLive ? "text-info" : "text-ink");
      break;
    }
    case "decode":
      value = animatedDecode ? rate(animatedDecode) : "—";
      unit = animatedDecode ? <span className={unitClass}>t/s</span> : null;
      valueClass2 = cx(valueClass, decodeLive ? "text-good" : "text-ink");
      break;
    case "context": {
      // 与非极简直同口径：上下文占用是负载指标，≤70% 白 → 70–90%
      // 白→黄 → >90% 黄→红；无 ceiling 灰。
      const ctxColor = (share: number): string => {
        const v = Math.max(0, Math.min(1, share));
        if (v <= 0.7) return "var(--ink)";
        if (v <= 0.9) {
          const t = (v - 0.7) / 0.2;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 0.9) / 0.1;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      value = contextUsed > 0 ? tokens(contextUsed) : ceiling ? "0" : "—";
      unit = ceiling ? <span className={unitClass}>/{tokensShort(ceiling)}</span> : null;
      valueClass2 = cx(valueClass, !ceiling ? "text-ink3" : "");
      valueStyle = ceiling ? { color: ctxColor(ctxShare) } : undefined;
      break;
    }
    case "memory": {
      // 与非极简直同口径：数字颜色随占用比例连续变化，≤70% ink 白 →
      // 70–90% 白→黄插值 → >90% 黄→红插值；无读数 ink3 灰。
      const memColor = (fraction: number): string => {
        const v = Math.max(0, Math.min(1, fraction));
        if (v <= 0.7) return "var(--ink)";
        if (v <= 0.9) {
          const t = (v - 0.7) / 0.2;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 0.9) / 0.1;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      value = systemMemory ? memory(systemMemory.usedBytes) : "—";
      unit = totalMem > 0 ? <span className={unitClass}>/{gb(totalMem)}</span> : null;
      valueClass2 = cx(valueClass, !systemMemory ? "text-ink3" : "");
      valueStyle = systemMemory ? { color: memColor(memoryFraction) } : undefined;
      break;
    }
    case "kv":
      value = kvPercent;
      valueClass2 = cx(valueClass, kvRate !== null ? "text-ink" : "text-ink3");
      break;
    case "savings":
      value = savings.pricesSet ? `¥${savings.yuan.toFixed(2)}` : "—";
      valueClass2 = cx(valueClass, savings.pricesSet ? "text-ink" : "text-ink3");
      break;
    case "ttft":
      value = ttftInfo.p95Ms !== null ? `${(ttftInfo.p95Ms / 1000).toFixed(1)}s` : "—";
      valueClass2 = cx(valueClass, ttftInfo.p95Ms !== null ? "text-ink" : "text-ink3");
      break;
    case "queue":
      value = String(queueDepth);
      valueClass2 = cx(valueClass, queueDepth > 0 ? "text-warn" : "text-ink");
      break;
    case "draft":
      value = draftAcceptance !== null ? `${Math.round(draftAcceptance * 100)}%` : "—";
      valueClass2 = cx(valueClass, draftAcceptance !== null ? "text-ink" : "text-ink3");
      break;
    case "swap":
      value = swapInfo && swapInfo.usedBytes > 0 ? memory(swapInfo.usedBytes) : "0";
      valueClass2 = cx(
        valueClass,
        swapInfo && swapInfo.usedBytes > 0 ? "text-warn" : "text-ink3",
      );
      break;
    case "cpuGpu": {
      const cpu = systemReadings?.cpuUsage;
      const gpu = systemReadings?.gpuUsage;
      // 与非极简直同口径，CPU/GPU 各自独立着色：≤50% ink 白 →
      // 50–75% 白→黄插值 → >75% 黄→红插值；无读数的半边 ink3 灰。
      const usageColor = (value: number): string => {
        const v = Math.max(0, Math.min(100, value));
        if (v <= 50) return "var(--ink)";
        if (v <= 75) {
          const t = (v - 50) / 25;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 75) / 25;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      const hasCpu = cpu !== null && cpu !== undefined;
      const hasGpu = gpu !== null && gpu !== undefined;
      value = (
        <>
          <span style={{ color: hasCpu ? usageColor(cpu) : "var(--ink3)" }}>
            {hasCpu ? Math.round(cpu) : "—"}%
          </span>
          <span className="text-ink3"> · </span>
          <span style={{ color: hasGpu ? usageColor(gpu) : "var(--ink3)" }}>
            {hasGpu ? Math.round(gpu) : "—"}%
          </span>
        </>
      );
      valueClass2 = valueClass;
      break;
    }
    case "temps": {
      const cpuTemp = systemReadings?.cpuTempC;
      const gpuTemp = systemReadings?.gpuTempC;
      // 与非极简直同口径，CPU/GPU 温度各自独立着色：
      // ≤60°C ink 白 → 60–85°C 白→黄插值 → >85°C 黄→红插值。
      const tempColor = (value: number): string => {
        const v = Math.max(0, Math.min(100, value));
        if (v <= 60) return "var(--ink)";
        if (v <= 85) {
          const t = (v - 60) / 25;
          return `color-mix(in oklab, var(--ink) ${Math.round((1 - t) * 100)}%, var(--warn))`;
        }
        const t = (v - 85) / 15;
        return `color-mix(in oklab, var(--warn) ${Math.round((1 - t) * 100)}%, var(--bad))`;
      };
      const hasCpu = cpuTemp !== null && cpuTemp !== undefined;
      const hasGpu = gpuTemp !== null && gpuTemp !== undefined;
      value = (
        <>
          <span style={{ color: hasCpu ? tempColor(cpuTemp) : "var(--ink3)" }}>
            {hasCpu ? Math.round(cpuTemp) : "—"}°
          </span>
          <span className="text-ink3"> · </span>
          <span style={{ color: hasGpu ? tempColor(gpuTemp) : "var(--ink3)" }}>
            {hasGpu ? Math.round(gpuTemp) : "—"}°
          </span>
        </>
      );
      valueClass2 = valueClass;
      break;
    }
  }

  return (
    <span className={cellClass}>
      <span className={labelClass}>{label}</span>
      <span className={valueClass2} style={valueStyle}>
        {value}
      </span>
      {unit}
    </span>
  );
}
