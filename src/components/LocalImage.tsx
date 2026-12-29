// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

// 本地图片附件：Tauri asset 协议直读 + data URL 兜底。应用自有逻辑
// （midou-ui 不提供图片组件），从原 components/ui.tsx 拆出单独存放。

import { useEffect, useRef, useState } from "react";
import { motion } from "motion/react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";

import { cx, easings, Icon } from "midou-ui";

import { api } from "../lib/api";

// 只有 asset 协议范围外的附件才需要 data URL；缓存这份兜底，别缓存正常加载的图。
const imageCache = new Map<string, string>();

// ——— 并发加载门控 ———
// 画廊切页时观察器会在同一帧把视口内约 24 张图全部 armed，WebKit 并发读盘解码
// 几十张 ~2 MB PNG：实测（101 张真实画廊图、WebKit）最差帧 123ms、主线程停顿
// 105ms，是切画廊卡顿的主因。限 3 张并发、加载完成才放下一张，解码流水线化后
// 同负载停顿降到 27ms；图片仍按进入视口的顺序逐张浮现。
const MAX_CONCURRENT_LOADS = 3;
let loadsInFlight = 0;
// 队列项返回 false 表示组件已在排队期间卸载/换路径、不消费槽位，槽位继续顺延。
const loadQueue: Array<() => boolean> = [];

function acquireLoadSlot(whenFree: () => boolean): void {
  if (loadsInFlight < MAX_CONCURRENT_LOADS) {
    loadsInFlight++;
    whenFree();
    return;
  }
  loadQueue.push(whenFree);
}

function releaseLoadSlot(): void {
  for (;;) {
    const next = loadQueue.shift();
    if (!next) {
      loadsInFlight--;
      return;
    }
    if (next()) return; // 槽位被这张图消费
  }
}

// 图片优先走 asset 协议：WebKit 直接读盘、自己解码和缓存，不经过 IPC。
// 之前每张图都在主线程读文件 + base64（画廊 55 张 ≈ 130 MB 字符串），
// 切页时整段同步 IPC 把主线程堵死。协议拒绝（用户从支持目录外选的附件）
// 或文件读取失败时才回落到异步的 data URL 命令。
export function LocalImage({
  path,
  alt,
  className,
  placeholderClassName,
  eager,
  lazyRoot,
}: {
  path: string;
  alt?: string;
  className?: string;
  placeholderClassName?: string;
  /** 挂载即挂 src 读取，不推迟：槽位无固定尺寸、依赖内在宽高的单图 / 弹层预览。 */
  eager?: boolean;
  /** 懒加载观察器的滚动容器（如画廊的 overflow-y-auto 视口）；缺省用视口。 */
  lazyRoot?: HTMLElement | null;
}) {
  const { t } = useTranslation();
  const [fallback, setFallback] = useState<{ path: string; url: string } | null>(() => {
    const cached = imageCache.get(path);
    return cached ? { path, url: cached } : null;
  });
  const [assetFailed, setAssetFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  // 解码完成才显形：配合 onLoad 的 0→1 淡入，兑现「逐张浮现」；换路径即重置。
  const [loaded, setLoaded] = useState(false);
  const [instantLoad, setInstantLoad] = useState(false);
  const cached = fallback?.path === path ? fallback.url : null;
  // 原生 loading="lazy" 的触发阈值跟网速挂钩，本地盘上 WebKit 几乎立刻全量开读，
  // 画廊几十张图一次性解码就是「突然出现」的卡顿。用 IntersectionObserver 把
  // src 推迟到卡片进入视口附近再挂，真正按需加载。
  // armed 由 armedPath 派生：path 一变即失效，不靠 effect 同步重置，避免「先挂
  // 旧 src 再重置」的双次请求，也避免占位 DOM 阶段的观察器竞态。
  const imgRef = useRef<HTMLImageElement>(null);
  const [armedPath, setArmedPath] = useState<string | null>(null);
  const armed = eager || armedPath === path;
  // 加载门控槽位：非 null 即本实例持有（排队中或加载在途）。cancelled 标记「排队
  // 期间已卸载/换路径」，轮到它时把槽位让给下一张；inflight 标记「src 已挂、等
  // 加载结果」，由 load/error 或卸载清理恰好释放一次，防止槽位泄漏卡死队列。
  const slotRef = useRef<{ cancelled: boolean; inflight: boolean } | null>(null);
  // 与渲染分支同条件：占位阶段 <img> 不挂载，观察器 effect 依赖它，
  // 等图片节点出现后再挂观察器。
  const showImg = !failed && (!assetFailed || Boolean(cached));

  useEffect(() => {
    setFallback((current) => {
      if (current?.path === path) return current;
      const data = imageCache.get(path);
      return data ? { path, url: data } : null;
    });
    setAssetFailed(false);
    setFailed(false);
    setLoaded(false);
    return () => {
      // 卸载或换路径时槽位仍在手：inflight 立即释放；排队中的标记 cancelled，
      // 轮到它时自行让出。两种情况都不能占着槽位不放，否则后续图片永不入队。
      const slot = slotRef.current;
      if (!slot) return;
      slot.cancelled = true;
      slotRef.current = null;
      if (slot.inflight) releaseLoadSlot();
    };
  }, [path]);

  useEffect(() => {
    if (armed || !showImg) return;
    const node = imgRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // 同帧多批 entries 或观察器重建后的重复触发只取一次槽位。
        if (slotRef.current) return;
        const slot = { cancelled: false, inflight: false };
        slotRef.current = slot;
        acquireLoadSlot(() => {
          if (slot.cancelled) return false; // 等待期间已卸载：槽位顺延给下一张
          slot.inflight = true;
          setArmedPath(path);
          return true;
        });
      },
      // rootMargin 只相对 root 扩展；画廊滚动容器是内层 overflow-y-auto，root=null
      // 取视口时祖先裁剪会把 margin 吃掉，调用方须传滚动容器作 lazyRoot。
      { root: lazyRoot ?? null, rootMargin: "600px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [armed, path, showImg, lazyRoot]);

  // asset 协议拒绝（scope 外的用户附件）时才发一次 IPC，别在 onError 里重复发。
  useEffect(() => {
    if (!assetFailed) return;
    let cancelled = false;
    api
      .imageDataUrl(path)
      .then((data) => {
        if (cancelled) return;
        imageCache.set(path, data);
        setFallback({ path, url: data });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [assetFailed, path]);

  // 占位与失败回退不能继承没有内在宽高的 className（单图的 w-auto 会塌成
  // 0×0）：需要占位尺寸的调用方传 placeholderClassName。
  const placeholderClass = placeholderClassName ?? className ?? "h-24 w-24 rounded-lg";

  if (failed) {
    return (
      <div
        className={cx(
          "flex items-center justify-center bg-well text-ink3",
          placeholderClass,
        )}
      >
        <Icon name="image" size={18} />
      </div>
    );
  }
  if (assetFailed && !cached) {
    return <div className={cx("animate-pulse bg-well", placeholderClass)} />;
  }
  return (
    <motion.img
      ref={imgRef}
      src={armed ? (cached ?? convertFileSrc(path)) : undefined}
      alt={armed ? (alt ?? t("common.attachment")) : ""}
      className={className}
      loading="lazy"
      decoding="async"
      draggable={false}
      initial={{ opacity: 0 }}
      animate={{ opacity: loaded ? 1 : 0 }}
      // onLoad 可能在隐藏窗口完成（WKWebView 冻结透明度动画于首帧），
      // document.hidden 时零时长直接显形。
      transition={instantLoad ? { duration: 0 } : { duration: 0.3, ease: easings.smooth }}
      onLoad={() => {
        setInstantLoad(document.hidden);
        setLoaded(true);
        const slot = slotRef.current;
        if (!slot || slot.cancelled || !slot.inflight) return;
        slotRef.current = null;
        releaseLoadSlot();
      }}
      onError={() => {
        const slot = slotRef.current;
        if (slot && !slot.cancelled && slot.inflight) {
          slotRef.current = null;
          releaseLoadSlot();
        }
        if (cached) setFailed(true);
        else setAssetFailed(true);
      }}
    />
  );
}