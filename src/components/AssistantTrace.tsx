// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import type { TFunction } from "i18next";

import { Collapsible, CopyButton, Icon, type IconName, Spinner, cx, springs } from "midou-ui";
import { shortModel } from "../lib/format";
import type { ToolActivity, ToolCall, ToolResult } from "../lib/types";

export interface AssistantTraceProps {
  reasoning: string;
  liveReasoning: boolean;
  thinkingSeconds: number | null;
  streamingTools?: ToolActivity[];
  toolCalls?: ToolCall[];
  toolResults?: ToolResult[];
  open: boolean;
  onToggle: () => void;
}

interface TraceToolItem {
  id: string;
  name: string;
  arguments: string;
  result?: string;
  status: "running" | "done" | "error";
  icon: IconName;
  label: string;
  runningLabel: string;
  summary: string | null;
  signature: string;
  parsedArgs: Record<string, unknown> | null;
}

const ERROR_PREFIXES = [
  "画图失败：",
  "语音生成失败：",
  "3D 生成失败：",
  "app_control 调用失败：",
  "没有名为 ",
  "用户拒绝",
  "Error:",
  "Failed:",
];

function isToolErrorResult(result?: string): boolean {
  if (!result) return false;
  const trimmed = result.trimStart();
  return ERROR_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function clipText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

function parseObjectArgs(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}") return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON or truncated streaming arguments fall back to raw text.
  }
  return null;
}

function formatThinkingSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rem = total % 60;
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
}

function lastNonEmptyLine(text: string): string {
  let end = text.length;
  while (end > 0) {
    const nl = text.lastIndexOf("\n", end - 1);
    const slice = text.slice(nl + 1, end).trim();
    if (slice.length > 0) return slice.slice(0, 160);
    if (nl < 0) break;
    end = nl;
  }
  return "";
}

function describeTool(
  name: string,
  rawArgs: string,
  t: TFunction,
): Pick<
  TraceToolItem,
  "icon" | "label" | "runningLabel" | "summary" | "signature" | "parsedArgs"
> {
  const parsedArgs = parseObjectArgs(rawArgs);

  if (name === "generate_images") {
    let summary: string | null = null;
    if (Array.isArray(parsedArgs?.prompts)) {
      const prompts = parsedArgs.prompts.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
      );
      if (prompts.length === 1) {
        summary = clipText(prompts[0], 72);
      } else if (prompts.length > 1) {
        summary = `${t("chat.toolImageCount", { count: prompts.length })} · ${clipText(prompts[0], 56)}`;
      }
    }
    return {
      icon: "image",
      label: t("chat.toolGenerateImages"),
      runningLabel: t("chat.toolGenerateImagesRunning"),
      summary,
      signature: "generate_images",
      parsedArgs,
    };
  }

  if (name === "generate_3d") {
    const image =
      typeof parsedArgs?.image === "string" && parsedArgs.image.trim()
        ? clipText(parsedArgs.image.split("/").pop() ?? parsedArgs.image, 40)
        : typeof parsedArgs?.imageIndex === "number"
          ? t("chat.toolImageAttachment", { index: parsedArgs.imageIndex + 1 })
          : null;
    return {
      icon: "layers",
      label: t("chat.toolGenerate3d"),
      runningLabel: t("chat.toolGenerate3dRunning"),
      summary: image,
      signature: "generate_3d",
      parsedArgs,
    };
  }

  if (name === "generate_speech") {
    const summary =
      typeof parsedArgs?.text === "string" && parsedArgs.text.trim()
        ? clipText(parsedArgs.text, 72)
        : null;
    return {
      icon: "waveform",
      label: t("chat.toolSendSpeech"),
      runningLabel: t("chat.toolSendSpeechRunning"),
      summary,
      signature: "generate_speech",
      parsedArgs,
    };
  }

  if (name === "app_control") {
    const action = typeof parsedArgs?.action === "string" ? parsedArgs.action.trim() : "";
    const model =
      typeof parsedArgs?.model === "string" && parsedArgs.model.trim()
        ? shortModel(parsedArgs.model)
        : null;
    const signature = action ? `app_control · ${action}` : "app_control";

    switch (action) {
      case "engine_status":
        return {
          icon: "cpu",
          label: t("chat.toolActionEngineStatus"),
          runningLabel: t("chat.toolActionEngineStatusRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "engine_logs": {
        const source =
          typeof parsedArgs?.source === "string" && parsedArgs.source.trim()
            ? parsedArgs.source.trim()
            : null;
        const grep =
          typeof parsedArgs?.grep === "string" && parsedArgs.grep.trim()
            ? `"${clipText(parsedArgs.grep, 40)}"`
            : null;
        const summary = [source, grep].filter(Boolean).join(" · ") || null;
        return {
          icon: "logs",
          label: t("chat.toolActionEngineLogs"),
          runningLabel: t("chat.toolActionEngineLogsRunning"),
          summary,
          signature,
          parsedArgs,
        };
      }
      case "engine_info":
        return {
          icon: "info",
          label: t("chat.toolActionEngineInfo"),
          runningLabel: t("chat.toolActionEngineInfoRunning"),
          summary: model,
          signature,
          parsedArgs,
        };
      case "metrics":
        return {
          icon: "gauge",
          label: t("chat.toolActionMetrics"),
          runningLabel: t("chat.toolActionMetricsRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "memory_probe":
        return {
          icon: "pulse",
          label: t("chat.toolActionMemoryProbe"),
          runningLabel: t("chat.toolActionMemoryProbeRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "list_models":
        return {
          icon: "models",
          label: t("chat.toolActionListModels"),
          runningLabel: t("chat.toolActionListModelsRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "set_param": {
        const changes = parsedArgs
          ? Object.entries(parsedArgs)
              .filter(([key]) => key !== "action")
              .map(([key, value]) => `${key}=${String(value)}`)
              .join(", ")
          : "";
        return {
          icon: "sliders",
          label: t("chat.toolActionSetParam"),
          runningLabel: t("chat.toolActionSetParamRunning"),
          summary: changes ? clipText(changes, 72) : null,
          signature,
          parsedArgs,
        };
      }
      case "set_model_setting":
        return {
          icon: "sliders",
          label: t("chat.toolActionSetModelSetting"),
          runningLabel: t("chat.toolActionSetModelSettingRunning"),
          summary: model,
          signature,
          parsedArgs,
        };
      case "use_model":
        return {
          icon: "models",
          label: t("chat.toolActionUseModel"),
          runningLabel: t("chat.toolActionUseModelRunning"),
          summary: model,
          signature,
          parsedArgs,
        };
      case "reload_engine":
        return {
          icon: "refresh",
          label: t("chat.toolActionReloadEngine"),
          runningLabel: t("chat.toolActionReloadEngineRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "set_system_prompt":
        return {
          icon: "compose",
          label: t("chat.toolActionSetSystemPrompt"),
          runningLabel: t("chat.toolActionSetSystemPromptRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      case "set_auto_start":
        return {
          icon: "power",
          label: t("chat.toolActionSetAutoStart"),
          runningLabel: t("chat.toolActionSetAutoStartRunning"),
          summary: null,
          signature,
          parsedArgs,
        };
      default:
        return {
          icon: "sliders",
          label: t("chat.toolAppControl"),
          runningLabel: t("chat.toolAppControlRunning"),
          summary: action || null,
          signature,
          parsedArgs,
        };
    }
  }

  let summary: string | null = null;
  if (parsedArgs) {
    for (const value of Object.values(parsedArgs)) {
      if (typeof value === "string" && value.trim()) {
        summary = clipText(value, 64);
        break;
      }
    }
  }
  return {
    icon: "tool",
    label: name,
    runningLabel: t("chat.toolCallingNamed", { name }),
    summary,
    signature: name,
    parsedArgs,
  };
}

function ToolArgValue({ value }: { value: unknown }) {
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    const items = value as string[];
    if (items.length === 0) {
      return <span className="font-mono text-[11.5px] text-ink3">[]</span>;
    }
    return (
      <div className="space-y-1">
        {items.map((entry, index) => (
          <div
            key={index}
            className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-[12px] leading-[1.55] text-ink2"
          >
            {items.length > 1 ? (
              <span className="num mr-1.5 font-mono text-[10.5px] text-ink3">
                {index + 1}.
              </span>
            ) : null}
            {entry}
          </div>
        ))}
      </div>
    );
  }
  if (typeof value === "string") {
    return (
      <div className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-[12px] leading-[1.55] text-ink2">
        {value}
      </div>
    );
  }
  return (
    <pre className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11px] leading-[1.55] text-ink2">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function isBlockArgValue(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (value !== null && typeof value === "object") return true;
  if (typeof value === "string") return value.length > 64 || value.includes("\n");
  return false;
}

function ToolDetailCard({ item }: { item: TraceToolItem }) {
  const { t } = useTranslation();
  const entries = useMemo(
    () => (item.parsedArgs ? Object.entries(item.parsedArgs) : []),
    [item.parsedArgs],
  );
  const rawArgsTrimmed = item.arguments.trim();
  const hasRawArgs = rawArgsTrimmed.length > 0 && rawArgsTrimmed !== "{}";
  const hasInput = entries.length > 0 || hasRawArgs;
  const hasOutput = Boolean(item.result && item.result.length > 0);
  const prettyArgs = useMemo(() => {
    if (item.parsedArgs) return JSON.stringify(item.parsedArgs, null, 2);
    return item.arguments;
  }, [item.parsedArgs, item.arguments]);

  return (
    <div className="overflow-hidden rounded-[10px] border border-line bg-surface/85 dark:bg-white/[0.02]">
      <div className="flex items-center justify-between gap-2 border-b border-line/70 bg-well/45 px-2.5 py-1.5 dark:bg-white/[0.025]">
        <span className="truncate font-mono text-[10.5px] text-ink3">
          {item.signature}
        </span>
        {/* 工具状态由流式 phase 驱动（可能在隐藏窗口切换）：纯位移入场、无 exit。 */}
        <AnimatePresence initial={false}>
          {item.status === "running" ? (
            <motion.span
              key="running"
              initial={{ y: 4 }}
              animate={{ y: 0 }}
              transition={springs.snappy}
              className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-accent"
            >
              <Spinner size={10} />
              {t("chat.toolStatusRunning")}
            </motion.span>
          ) : item.status === "error" ? (
            <motion.span
              key="error"
              initial={{ y: 4 }}
              animate={{ y: 0 }}
              transition={springs.snappy}
              className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-bad"
            >
              <Icon name="alertCircle" size={11} />
              {t("chat.toolFailed")}
            </motion.span>
          ) : (
            <motion.span
              key="done"
              initial={{ y: 4 }}
              animate={{ y: 0 }}
              transition={springs.snappy}
              className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-ink3"
            >
              <Icon name="check" size={10.5} className="text-good" />
              {t("chat.toolStatusDone")}
            </motion.span>
          )}
        </AnimatePresence>
      </div>

      {hasInput ? (
        <div className="px-2.5 pt-2 pb-2.5">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-medium text-ink3">
              {t("chat.toolInput")}
            </span>
            <CopyButton
              text={prettyArgs}
              label={t("chat.copyToolInput")}
              copiedLabel={t("common.copied")}
              size="iconXs"
            />
          </div>
          <div className="max-h-[160px] overflow-y-auto pr-1">
            {entries.length > 0 ? (
              <div className="space-y-1.5">
                {entries.map(([key, value]) =>
                  isBlockArgValue(value) ? (
                    <div key={key} className="space-y-0.5">
                      <div className="font-mono text-[10.5px] text-ink3">{key}</div>
                      <ToolArgValue value={value} />
                    </div>
                  ) : (
                    <div key={key} className="flex items-baseline gap-2">
                      <span className="shrink-0 font-mono text-[11px] text-ink3">
                        {key}
                      </span>
                      <span className="select-text break-all font-mono text-[11.5px] text-ink2">
                        {value === null ? "null" : String(value)}
                      </span>
                    </div>
                  ),
                )}
              </div>
            ) : (
              <pre className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11px] leading-[1.55] text-ink2">
                {rawArgsTrimmed}
              </pre>
            )}
          </div>
        </div>
      ) : !hasOutput ? (
        <div className="px-2.5 py-2 text-[11.5px] text-ink3">
          {t("chat.toolNoParams")}
        </div>
      ) : null}

      {hasOutput ? (
        <div className={cx(hasInput && "border-t border-line/70", "px-2.5 pt-2 pb-2.5")}>
          <div className="mb-1 flex items-center justify-between gap-2">
            <span
              className={cx(
                "text-[10.5px] font-medium",
                item.status === "error" ? "text-bad" : "text-ink3",
              )}
            >
              {item.status === "error" ? t("chat.toolErrorOutput") : t("chat.toolOutput")}
            </span>
            <CopyButton
              text={item.result ?? ""}
              label={t("chat.copyToolOutput")}
              copiedLabel={t("common.copied")}
              size="iconXs"
            />
          </div>
          <pre
            className={cx(
              "max-h-[180px] overflow-y-auto pr-1 select-text whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[11px] leading-[1.58]",
              item.status === "error" ? "text-bad/90" : "text-ink2",
            )}
          >
            {(item.result ?? "").slice(0, 4000)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

export const AssistantTrace = memo(function AssistantTrace({
  reasoning,
  liveReasoning,
  thinkingSeconds,
  streamingTools,
  toolCalls,
  toolResults,
  open,
  onToggle,
}: AssistantTraceProps) {
  const { t } = useTranslation();
  const [expandedToolIds, setExpandedToolIds] = useState<Record<string, boolean>>({});
  const reasoningScrollRef = useRef<HTMLDivElement>(null);

  const hasReasoning = reasoning.trim().length > 0;

  // Normalize tools separately from `reasoning` so streaming text/reasoning
  // deltas never re-parse tool argument JSON.
  const tools = useMemo<TraceToolItem[]>(() => {
    if (streamingTools && streamingTools.length > 0) {
      return streamingTools.map((tool) => {
        const name = tool.name || "tool";
        const meta = describeTool(name, tool.arguments || "", t);
        const status: TraceToolItem["status"] =
          tool.status === "running"
            ? "running"
            : isToolErrorResult(tool.result)
              ? "error"
              : "done";
        return {
          id: tool.callId,
          name,
          arguments: tool.arguments || "",
          result: tool.result,
          status,
          ...meta,
        };
      });
    }
    if (!toolCalls || toolCalls.length === 0) return [];
    const results = toolResults ?? [];
    return toolCalls.map((call, index) => {
      const name = call.name || "tool";
      const meta = describeTool(name, call.arguments || "", t);
      const matchedResult = call.id
        ? results.find((entry) => entry.callId === call.id)?.content
        : results[index]?.content;
      const status: TraceToolItem["status"] = isToolErrorResult(matchedResult)
        ? "error"
        : "done";
      return {
        id: call.id || `${name}-${index}`,
        name,
        arguments: call.arguments || "",
        result: matchedResult,
        status,
        ...meta,
      };
    });
  }, [streamingTools, toolCalls, toolResults, t]);

  const runningTool = tools.find((item) => item.status === "running") ?? null;
  const hasError = tools.some((item) => item.status === "error");
  // trace 头 leading 图标的状态键：图标身份变化时才重挂载（位移入场）；
  // 思考中/已完成推理同为 brain，仅颜色经 transition-colors 过渡。
  const leadKey = runningTool
    ? "running"
    : liveReasoning || hasReasoning
      ? "brain"
      : hasError
        ? "error"
        : "tools";

  const tail = useMemo(() => {
    if (open || !liveReasoning || runningTool) return "";
    return lastNonEmptyLine(reasoning);
  }, [reasoning, open, liveReasoning, runningTool]);

  useEffect(() => {
    if (!open || !liveReasoning) return;
    const element = reasoningScrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance <= 40) {
      element.scrollTop = element.scrollHeight;
    }
  }, [reasoning, open, liveReasoning]);

  if (!hasReasoning && tools.length === 0) return null;

  const displayedReasoning =
    liveReasoning && reasoning.length > 2400
      ? `…${reasoning.slice(-2400)}`
      : reasoning;

  const uniqueToolLabels = [...new Set(tools.map((item) => item.label))];
  const uniqueToolIcons = [...new Set(tools.map((item) => item.icon))];
  const toolsOnlyLeadIcon: IconName =
    uniqueToolIcons.length === 1 ? uniqueToolIcons[0] : "tool";

  const toggleToolStep = (id: string) => {
    setExpandedToolIds((current) => ({ ...current, [id]: !current[id] }));
  };

  return (
    <div className="mb-2.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cx(
          "group/trace -ml-2 inline-flex h-[28px] max-w-[calc(100%+16px)] cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-left transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-accent-ring/65",
          open
            ? "bg-[color-mix(in_oklab,var(--ink)_4%,transparent)] text-ink dark:bg-white/[0.045]"
            : "bg-transparent text-ink2 hover:bg-[color-mix(in_oklab,var(--ink)_4.8%,transparent)] hover:text-ink dark:hover:bg-white/[0.055]",
        )}
      >
        <span className="flex h-[16px] w-[16px] shrink-0 items-center justify-center">
          {/* leading 图标随流式 phase 切换（可能发生在隐藏窗口）：纯位移入场、无 exit。 */}
          <AnimatePresence initial={false}>
            <motion.span
              key={leadKey}
              initial={{ y: 4 }}
              animate={{ y: 0 }}
              transition={springs.snappy}
              className="inline-flex items-center justify-center"
            >
              {runningTool ? (
                <Spinner size={12.5} className="text-accent" />
              ) : liveReasoning ? (
                <Icon name="brain" size={13.5} className="text-accent" />
              ) : !hasReasoning && hasError ? (
                <Icon name="alertCircle" size={13.5} className="text-bad" />
              ) : hasReasoning ? (
                <Icon
                  name="brain"
                  size={13.5}
                  className={cx(
                    "transition-colors",
                    open ? "text-ink2" : "text-ink3 group-hover/trace:text-ink2",
                  )}
                />
              ) : (
                <Icon
                  name={toolsOnlyLeadIcon}
                  size={13.5}
                  className={cx(
                    "transition-colors",
                    open ? "text-ink2" : "text-ink3 group-hover/trace:text-ink2",
                  )}
                />
              )}
            </motion.span>
          </AnimatePresence>
        </span>

        <span className="flex min-w-0 items-center gap-1.5">
          {runningTool ? (
            <>
              <span className="ai-text-shimmer shrink-0 text-[12.5px] font-medium">
                {runningTool.runningLabel}
              </span>
              {runningTool.summary ? (
                <>
                  <span aria-hidden="true" className="shrink-0 text-ink3/45">
                    ·
                  </span>
                  <span className="min-w-0 truncate text-[12px] text-ink3">
                    {runningTool.summary}
                  </span>
                </>
              ) : null}
            </>
          ) : liveReasoning ? (
            <>
              <span className="ai-text-shimmer shrink-0 text-[12.5px] font-medium">
                {t("chat.thinkingNow")}
              </span>
              {tail ? (
                <>
                  <span aria-hidden="true" className="shrink-0 text-ink3/45">
                    ·
                  </span>
                  <span className="min-w-0 truncate text-[12px] text-ink3">
                    {tail}
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <>
              {hasReasoning ? (
                thinkingSeconds != null && thinkingSeconds > 0 ? (
                  <span className="inline-flex shrink-0 items-baseline gap-1">
                    <span className="text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                      {t("chat.thoughtFor")}
                    </span>
                    <span className="num font-mono text-[11.5px] text-ink3">
                      {formatThinkingSeconds(thinkingSeconds)}
                    </span>
                  </span>
                ) : (
                  <span className="shrink-0 text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                    {t("chat.reasoningProcess")}
                  </span>
                )
              ) : null}

              {hasReasoning && tools.length > 0 ? (
                <span aria-hidden="true" className="shrink-0 text-ink3/45">
                  ·
                </span>
              ) : null}

              {tools.length === 1 ? (
                <>
                  <span
                    className={cx(
                      "shrink-0 text-[12.5px] font-medium transition-colors",
                      tools[0].status === "error" && !hasReasoning
                        ? "text-bad"
                        : "text-ink2 group-hover/trace:text-ink",
                    )}
                  >
                    {tools[0].label}
                  </span>
                  {!hasReasoning && tools[0].summary ? (
                    <>
                      <span aria-hidden="true" className="shrink-0 text-ink3/45">
                        ·
                      </span>
                      <span className="min-w-0 truncate text-[12px] text-ink3">
                        {tools[0].summary}
                      </span>
                    </>
                  ) : null}
                  {hasReasoning && tools[0].status === "error" ? (
                    <Icon name="alertCircle" size={12} className="shrink-0 text-bad" />
                  ) : null}
                </>
              ) : tools.length > 1 ? (
                <>
                  {hasReasoning ? (
                    uniqueToolLabels.length === 1 ? (
                      <span className="inline-flex shrink-0 items-baseline gap-1">
                        <span className="text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                          {uniqueToolLabels[0]}
                        </span>
                        <span className="num font-mono text-[11px] text-ink3">
                          ×{tools.length}
                        </span>
                      </span>
                    ) : uniqueToolLabels.length === 2 ? (
                      <span className="min-w-0 truncate text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                        {uniqueToolLabels.join(t("chat.toolListSeparator"))}
                      </span>
                    ) : (
                      <span className="shrink-0 text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                        {t("chat.toolCallsCount", { count: tools.length })}
                      </span>
                    )
                  ) : (
                    <>
                      <span className="shrink-0 text-[12.5px] font-medium text-ink2 transition-colors group-hover/trace:text-ink">
                        {t("chat.toolCallsCount", { count: tools.length })}
                      </span>
                      <span aria-hidden="true" className="shrink-0 text-ink3/45">
                        ·
                      </span>
                      <span className="min-w-0 truncate text-[12px] text-ink3">
                        {uniqueToolLabels.join(t("chat.toolListSeparator"))}
                      </span>
                    </>
                  )}
                  {hasError ? (
                    <Icon name="alertCircle" size={12} className="shrink-0 text-bad" />
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </span>

        <Icon
          name="chevronRight"
          size={11}
          className={cx(
            "ml-0.5 shrink-0 text-ink3/70 transition-transform duration-200 ease-[var(--ease-spring)] group-hover/trace:text-ink2",
            open && "rotate-90 text-ink2",
          )}
        />
      </button>

      <Collapsible open={open}>
        <div className="pt-1.5 pb-1">
          {hasReasoning && tools.length === 0 ? (
            <div className="relative flex gap-2">
              <div className="relative w-[16px] shrink-0">
                <span
                  aria-hidden="true"
                  className="absolute bottom-1 top-1 left-[7.5px] w-px rounded-full bg-line-strong/80 dark:bg-white/[0.13]"
                />
              </div>
              <div className="group/thought relative min-w-0 flex-1">
                <div
                  ref={reasoningScrollRef}
                  className="max-h-[260px] overflow-y-auto pr-7 select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-[12.5px] leading-[1.7] text-ink2"
                >
                  {displayedReasoning}
                </div>
                <div className="absolute right-0 top-0 opacity-0 transition-opacity duration-150 group-hover/thought:opacity-100 focus-within:opacity-100">
                  <CopyButton
                    text={reasoning}
                    label={t("chat.copyReasoning")}
                    copiedLabel={t("common.copied")}
                    size="iconXs"
                  />
                </div>
              </div>
            </div>
          ) : !hasReasoning && tools.length === 1 ? (
            <div className="relative flex gap-2">
              <div className="relative w-[16px] shrink-0">
                <span
                  aria-hidden="true"
                  className="absolute bottom-1 top-1 left-[7.5px] w-px rounded-full bg-line-strong/80 dark:bg-white/[0.13]"
                />
              </div>
              <div className="min-w-0 flex-1">
                <ToolDetailCard item={tools[0]} />
              </div>
            </div>
          ) : (
            <div>
              {hasReasoning ? (
                <div className="flex gap-2">
                  <div className="relative flex w-[16px] shrink-0 flex-col items-center">
                    <span className="flex h-[22px] w-[16px] shrink-0 items-center justify-center">
                      <Icon
                        name="brain"
                        size={12.5}
                        className={liveReasoning ? "text-accent" : "text-ink3"}
                      />
                    </span>
                    <span
                      aria-hidden="true"
                      className="mt-0.5 w-px flex-1 bg-line-strong/80 dark:bg-white/[0.13]"
                    />
                  </div>
                  <div className="min-w-0 flex-1 pb-3">
                    <div className="group/thought flex h-[22px] items-center gap-1.5">
                      <span
                        className={cx(
                          "text-[12px] font-medium",
                          liveReasoning ? "ai-text-shimmer" : "text-ink2",
                        )}
                      >
                        {liveReasoning ? t("chat.thinkingNow") : t("chat.reasoningProcess")}
                      </span>
                      {!liveReasoning && thinkingSeconds != null && thinkingSeconds > 0 ? (
                        <span className="num font-mono text-[11px] text-ink3">
                          {formatThinkingSeconds(thinkingSeconds)}
                        </span>
                      ) : null}
                      <div className="ml-auto opacity-0 transition-opacity duration-150 group-hover/thought:opacity-100 focus-within:opacity-100">
                        <CopyButton
                          text={reasoning}
                          label={t("chat.copyReasoning")}
                          copiedLabel={t("common.copied")}
                          size="iconXs"
                        />
                      </div>
                    </div>
                    <div
                      ref={reasoningScrollRef}
                      className="mt-1 max-h-[220px] overflow-y-auto pr-2 select-text whitespace-pre-wrap [overflow-wrap:anywhere] text-[12.5px] leading-[1.68] text-ink2/90"
                    >
                      {displayedReasoning}
                    </div>
                  </div>
                </div>
              ) : null}

              {tools.map((item, index) => {
                const isLast = index === tools.length - 1;
                const stepOpen = Boolean(expandedToolIds[item.id]);
                return (
                  <div key={item.id} className="flex gap-2">
                    <div className="relative flex w-[16px] shrink-0 flex-col items-center">
                      <span className="flex h-[22px] w-[16px] shrink-0 items-center justify-center">
                        {/* 步骤状态图标由流式 phase 驱动（可能在隐藏窗口切换）：纯位移入场、无 exit。 */}
                        <AnimatePresence initial={false}>
                          <motion.span
                            key={item.status}
                            initial={{ y: 4 }}
                            animate={{ y: 0 }}
                            transition={springs.snappy}
                            className="inline-flex items-center justify-center"
                          >
                            {item.status === "running" ? (
                              <Spinner size={11.5} className="text-accent" />
                            ) : item.status === "error" ? (
                              <Icon name="alertCircle" size={12.5} className="text-bad" />
                            ) : (
                              <Icon name={item.icon} size={12.5} className="text-ink3" />
                            )}
                          </motion.span>
                        </AnimatePresence>
                      </span>
                      {!isLast ? (
                        <span
                          aria-hidden="true"
                          className="mt-0.5 w-px flex-1 bg-line-strong/80 dark:bg-white/[0.13]"
                        />
                      ) : stepOpen ? (
                        <span
                          aria-hidden="true"
                          className="mt-0.5 mb-1 w-px flex-1 bg-line/90 dark:bg-white/[0.09]"
                        />
                      ) : null}
                    </div>

                    <div className={cx("min-w-0 flex-1", isLast ? "pb-0.5" : "pb-2.5")}>
                      <button
                        type="button"
                        onClick={() => toggleToolStep(item.id)}
                        aria-expanded={stepOpen}
                        className="group/step -ml-1.5 flex min-h-[22px] w-[calc(100%+6px)] cursor-pointer items-center gap-1.5 rounded-[7px] px-1.5 py-0.5 text-left transition-colors hover:bg-well/65 dark:hover:bg-white/[0.04] outline-none focus-visible:ring-2 focus-visible:ring-accent-ring/65"
                      >
                        <span
                          className={cx(
                            "shrink-0 text-[12px] font-medium transition-colors",
                            item.status === "running"
                              ? "ai-text-shimmer"
                              : item.status === "error"
                                ? "text-bad"
                                : "text-ink2 group-hover/step:text-ink",
                          )}
                        >
                          {item.status === "running" ? item.runningLabel : item.label}
                        </span>
                        {item.summary ? (
                          <span className="min-w-0 flex-1 truncate text-[12px] text-ink3">
                            {item.summary}
                          </span>
                        ) : (
                          <span className="flex-1" />
                        )}
                        {/* done 对勾/失败标签由流式 phase 驱动（可能在隐藏窗口切换）：纯位移入场、无 exit。 */}
                        <AnimatePresence initial={false}>
                          {item.status === "done" ? (
                            <motion.span
                              key="done"
                              initial={{ y: 4 }}
                              animate={{ y: 0 }}
                              transition={springs.snappy}
                              className="inline-flex shrink-0 items-center"
                            >
                              <Icon name="check" size={11} className="text-good/80" />
                            </motion.span>
                          ) : item.status === "error" ? (
                            <motion.span
                              key="error"
                              initial={{ y: 4 }}
                              animate={{ y: 0 }}
                              transition={springs.snappy}
                              className="shrink-0 text-[10.5px] font-medium text-bad"
                            >
                              {t("chat.toolFailed")}
                            </motion.span>
                          ) : null}
                        </AnimatePresence>
                        <Icon
                          name="chevronRight"
                          size={10}
                          className={cx(
                            "shrink-0 text-ink3/65 transition-transform duration-200 ease-[var(--ease-spring)] group-hover/step:text-ink2",
                            stepOpen && "rotate-90 text-ink2",
                          )}
                        />
                      </button>

                      <Collapsible open={stepOpen}>
                        <div className="pt-1.5">
                          <ToolDetailCard item={item} />
                        </div>
                      </Collapsible>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Collapsible>
    </div>
  );
});
