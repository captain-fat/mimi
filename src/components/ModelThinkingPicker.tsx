// SPDX-License-Identifier: MIT
// Copyright (c) 2026 wangzhuo

import { useMemo } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useTranslation } from "react-i18next";

import {
  Button,
  IconButton,
  Select,
  type SelectGroup,
  type SelectOption,
  springs,
} from "midou-ui";
import { isImageModel, isSpeechModel } from "../lib/capabilities";
import { shortModel } from "../lib/format";
import {
  THINKING_LEVELS,
  thinkingLevelFromSettings,
  thinkingLevelToSettings,
  type ThinkingLevel,
} from "../lib/thinking";
import type { EngineView, ModelRow, Settings } from "../lib/types";
import { EngineMark } from "./Brand";

// ghost / hideMenuScrollbar 为 midou-ui 0.4.6 起库内建：工具栏辅助下拉走
// Ghost-first 无描边（与 AttachButton / ComposerToggle 同构），并压掉 WKWebView
// 在入场动画期间对未溢出列表画出的假滚动条；overflow-y 保留，长模型列表仍
// 可用滚轮与触控板滚动。searchable / searchPlaceholder / emptyText 为 0.4.7 起
// 库内建（0.4.8 修复收起未清空搜索词）：模型多时可在弹层内直接过滤。
/// 选项复合键：模型 id 只在引擎内唯一（同一权重可挂在多个引擎下），而
/// Select 的值必须全局唯一，用「引擎\u0000模型」拼键并登记索引，选中变化
/// 时还原回 (engine, model) 再交给 onPick，无需解析字符串。
function optionKey(engineId: string, modelId: string): string {
  return `${engineId}\u0000${modelId}`;
}

export function ModelThinkingPicker({
  engines,
  engineId,
  value,
  onPick,
  onGoModels,
  onOpenParams,
  thinkingMode,
  reasoningEffort,
  onThinkingChange,
}: {
  engines: EngineView[];
  engineId?: string | null;
  value?: string | null;
  onPick: (engine: EngineView, model: ModelRow) => void;
  onGoModels?: () => void;
  onOpenParams: () => void;
  thinkingMode: Settings["thinkingMode"];
  reasoningEffort: Settings["reasoningEffort"];
  onThinkingChange: (
    mode: Settings["thinkingMode"],
    effort?: Settings["reasoningEffort"],
  ) => void;
}) {
  const { t } = useTranslation();

  const { groups, pickMap } = useMemo(() => {
    const pickMap = new Map<string, { engine: EngineView; model: ModelRow }>();
    const groups: SelectGroup[] = engines
      .map((engine) => ({
        key: engine.id,
        label: (
          <span className="inline-flex items-center gap-1.5">
            <EngineMark engine={engine.id} accent={engine.accent} size={12} />
            {engine.name}
            {engine.id === engineId ? (
              <span className="rounded-[5px] bg-well px-1.5 py-px text-[9.5px] font-normal">
                {t("overview.current")}
              </span>
            ) : null}
          </span>
        ),
        options: engine.models
          .filter((model) => !isImageModel(model) && !isSpeechModel(model))
          .map((model) => {
            const key = optionKey(engine.id, model.id);
            pickMap.set(key, { engine, model });
            return {
              value: key,
              label: shortModel(model.id),
              // searchable 只命中 value / label / keywords / description，
              // 完整模型 id、引擎名、家族与量化放进 keywords。
              keywords: `${model.id} ${engine.name} ${model.family ?? ""} ${model.quantization ?? ""}`,
            };
          }),
      }))
      .filter((group) => group.options.length > 0);
    return { groups, pickMap };
  }, [engines, engineId, t]);

  // 当前选中项的复合键，语义与旧列表一致：指定了引擎就只认该引擎下的同名
  // 模型，未指定引擎时取第一个命中的。选中模型不在可选列表里（例如权重被
  // 移走）时返回空串，触发器退回 placeholder 显示短名。
  const selectedValue = useMemo(() => {
    if (!value) return "";
    if (engineId) {
      const key = optionKey(engineId, value);
      return pickMap.has(key) ? key : "";
    }
    for (const [key, entry] of pickMap) {
      if (entry.model.id === value) return key;
    }
    return "";
  }, [pickMap, engineId, value]);

  const handlePick = (key: string) => {
    const entry = pickMap.get(key);
    if (!entry) return;
    // 点中当前已选项不重复触发切换（Select 自行收起弹层）。
    const alreadySelected =
      entry.model.id === value &&
      (!engineId || entry.engine.id === engineId);
    if (!alreadySelected) onPick(entry.engine, entry.model);
  };

  const currentLevel = thinkingLevelFromSettings(thinkingMode, reasoningEffort);
  // 思考等级与模型同用 Select。Select 的选项行是单行、右侧 meta 槽只放
  // 量化规格这类短信息，装不下整句档位说明，故弹层只列档位名；menuWidth
  // 取 max-content，弹层按最宽选项自适应，不再固定 280。
  const reasoningOptions = useMemo<SelectOption<ThinkingLevel>[]>(
    () => THINKING_LEVELS.map((lv) => ({ value: lv.id, label: lv.label })),
    [t],
  );

  return (
    <div className="inline-flex min-w-0 items-center gap-1.5">
      <AnimatePresence mode="wait" initial={false}>
        {groups.length > 0 ? (
          <motion.div
            key="model-select"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={springs.snappy}
            className="inline-flex min-w-0"
          >
            <Select
              value={selectedValue}
              groups={groups}
              onChange={handlePick}
              icon="models"
              size="sm"
              direction="up"
              align="right"
              menuWidth="max-content"
              ghost
              hideMenuScrollbar
              searchable
              searchPlaceholder={t("models.pickerSearch")}
              emptyText={t("models.pickerNoMatch")}
              className="w-[210px]"
              placeholder={value ? shortModel(value) : t("chat.pickModel")}
            />
          </motion.div>
        ) : (
          // 本机没有可用权重：下拉无处可列，退化为直达「设置 → 模型」的引导按钮；
          // 调用方未传 onGoModels 时不渲染，与旧实现缺失时不显示 CTA 一致。
          onGoModels ? (
            <motion.div
              key="no-weights"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={springs.snappy}
              className="inline-flex min-w-0"
            >
              <Button
                size="sm"
                variant="ghost"
                icon="models"
                title={t("models.pickerNoWeightsHint")}
                onClick={onGoModels}
              >
                {t("models.pickerNoWeights")}
              </Button>
            </motion.div>
          ) : null
        )}
      </AnimatePresence>
      <IconButton
        size="iconMd"
        variant="ghost"
        icon="sliders"
        label={t("chat.generationParams")}
        onClick={onOpenParams}
      />
      {/* 库 Select 的 icon 只收 IconName，无法只动触发器图标；改为对触发器
          整体做轻量 opacity 交叉淡入，key 仅在跨越 xhigh 边界时变化。 */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={currentLevel === "xhigh" ? "sparkles" : "spark"}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={springs.snappy}
          className="inline-flex"
        >
          <Select<ThinkingLevel>
            value={currentLevel}
            options={reasoningOptions}
            icon={currentLevel === "xhigh" ? "sparkles" : "spark"}
            size="sm"
            direction="up"
            align="right"
            menuWidth="max-content"
            ghost
            hideMenuScrollbar
            onChange={(next) => {
              const settings = thinkingLevelToSettings(next);
              onThinkingChange(settings.mode, settings.effort);
            }}
          />
        </motion.div>
      </AnimatePresence>
    </div>
  );
}