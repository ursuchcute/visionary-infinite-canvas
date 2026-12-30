import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { parameterOptionStyle, parameterPanelStyle } from "@/components/canvas/canvas-parameter-styles";
import { VISIONARY_HOSTED } from "@/constant/visionary-hosted";
import { imageVersions } from "@/lib/canvas/image-families";
import { imageQualityLabel } from "@/components/image-settings-panel";
import { MAX_CANVAS_IMAGE_GENERATION_COUNT, normalizeCanvasImageGenerationCount } from "@/lib/canvas/canvas-generation-limits";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { modelOptionImageSizes, modelOptionName, modelOptionRatios, type AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeMetadata } from "@/types/canvas";

export type CanvasImageResolution = "standard" | "2k" | "4k" | "8k";

type ImageParameterPanel = "resolution" | "ratio" | "quality" | "count" | "version" | "complexity";
type CanvasImageParameterPatch = Pick<CanvasNodeMetadata, "model" | "complexity" | "imageResolution" | "imageAspectRatio" | "quality" | "size" | "count">;

type CanvasImageParameterControlsProps = {
    config: AiConfig;
    metadata?: CanvasNodeMetadata;
    hideQuality?: boolean;
    onConfigPatch: (patch: Partial<CanvasImageParameterPatch>) => void;
    onOpenChange?: (open: boolean) => void;
};

const RESOLUTION_OPTIONS: Array<{ value: CanvasImageResolution; label: string }> = [
    { value: "standard", label: "标准" },
    { value: "2k", label: "2K" },
    { value: "4k", label: "4K" },
    { value: "8k", label: "8K" },
];

const COMPLEXITY_OPTIONS = [
    { value: "low", label: "低" },
    { value: "medium", label: "标准" },
    { value: "high", label: "高" },
];

function qualityOptions(config: AiConfig, model: string, resolution: CanvasImageResolution) {
    const name = modelOptionName(model);
    const item = VISIONARY_HOSTED ? config.channels.find(c => c.id === "visionary-host")?.models.find(m => m.name === name) : undefined;
    const size = resolutionLabelKey(resolution);
    const values = item?.qualitiesBySize?.[size] ?? item?.qualities ?? ["auto", "low", "medium", "high"];
    return values.map(value => ({ value, label: imageQualityLabel(value) }));
}

function resolutionLabelKey(resolution: CanvasImageResolution) {
    return resolution === "standard" ? "1K" : resolution.toUpperCase();
}

export const CANVAS_IMAGE_ASPECT_RATIOS = ["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9", "9:21", "2:1", "1:2", "5:4", "4:5", "3:1", "1:3"] as const;

export function CanvasImageParameterControls({ config, metadata, hideQuality = false, onConfigPatch, onOpenChange }: CanvasImageParameterControlsProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const resolutionButtonRef = useRef<HTMLButtonElement>(null);
    const ratioButtonRef = useRef<HTMLButtonElement>(null);
    const qualityButtonRef = useRef<HTMLButtonElement>(null);
    const versionButtonRef = useRef<HTMLButtonElement>(null);
    const complexityButtonRef = useRef<HTMLButtonElement>(null);
    const countButtonRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const [activePanel, setActivePanel] = useState<ImageParameterPanel | null>(null);
    const [buttonRect, setButtonRect] = useState<DOMRect | null>(null);
    const forceStandardResolution = shouldUseStandardCanvasImageResolution(config.model);
    const ratioOptions = resolveCanvasImageAspectRatios(config, config.model);
    const patch = normalizeCanvasImageModelPatch(config, metadata, config.model);
    const { imageResolution: resolution, imageAspectRatio: ratio, quality, complexity } = patch;
    const sizes = VISIONARY_HOSTED ? modelOptionImageSizes(config, config.model) : undefined;
    const resolutionOptions = RESOLUTION_OPTIONS.filter(option => sizes?.length ? sizes.includes(resolutionLabelKey(option.value)) : option.value !== "8k");
    const qualities = qualityOptions(config, config.model, resolution);
    const versions = VISIONARY_HOSTED ? imageVersions(config, config.model) : [];
    const version = versions.find(option => modelOptionName(option.value) === modelOptionName(config.model));
    const count = normalizeCount(metadata?.count ?? config.count);

    useEffect(() => {
        const explicitRatio = metadata?.imageAspectRatio;
        if (!config.model || !explicitRatio || ratioOptions.includes(explicitRatio)) return;
        onConfigPatch({ imageAspectRatio: ratio, size: resolveCanvasImageSize(resolution, ratio) });
    }, [config.model, metadata?.imageAspectRatio, onConfigPatch, ratio, ratioOptions, resolution]);

    const updatePanel = (panel: ImageParameterPanel | null) => {
        setActivePanel(panel);
        onOpenChange?.(Boolean(panel));
    };

    const buttonRefFor = (panel: ImageParameterPanel) => {
        if (panel === "resolution") return resolutionButtonRef;
        if (panel === "ratio") return ratioButtonRef;
        if (panel === "version") return versionButtonRef;
        if (panel === "complexity") return complexityButtonRef;
        if (panel === "quality") return qualityButtonRef;
        return countButtonRef;
    };

    useEffect(() => {
        if ((hideQuality && activePanel === "quality") || (forceStandardResolution && activePanel === "resolution")) updatePanel(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [forceStandardResolution, hideQuality]);

    useEffect(() => {
        if (!activePanel) return;
        const activeButtonRef = buttonRefFor(activePanel);
        const syncPosition = () => setButtonRect(activeButtonRef.current?.getBoundingClientRect() || null);
        const closeOnOutsidePointer = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (activeButtonRef.current?.contains(target) || panelRef.current?.contains(target)) return;
            setActivePanel(null);
            onOpenChange?.(false);
        };

        syncPosition();
        window.addEventListener("resize", syncPosition);
        window.addEventListener("scroll", syncPosition, true);
        window.addEventListener("pointerdown", closeOnOutsidePointer, true);
        return () => {
            window.removeEventListener("resize", syncPosition);
            window.removeEventListener("scroll", syncPosition, true);
            window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
        };
    }, [activePanel, onOpenChange]);

    if (VISIONARY_HOSTED && !config.model) return null;

    const selectResolution = (nextResolution: CanvasImageResolution) => {
        onConfigPatch(normalizeCanvasImageModelPatch(config, { ...metadata, imageResolution: nextResolution }, config.model));
        updatePanel(null);
    };
    const selectRatio = (nextRatio: string) => {
        onConfigPatch({ imageResolution: resolution, imageAspectRatio: nextRatio, size: resolveCanvasImageSize(resolution, nextRatio) });
        updatePanel(null);
    };

    const panel =
        activePanel && buttonRect
            ? createPortal(
                  <ImageParameterPortal
                      activePanel={activePanel}
                      buttonRect={buttonRect}
                      panelRef={panelRef}
                      theme={theme}
                      resolution={resolution}
                      ratio={ratio}
                      ratioOptions={ratioOptions}
                      resolutionOptions={resolutionOptions}
                      extraOptions={activePanel === "version" ? versions : activePanel === "complexity" ? COMPLEXITY_OPTIONS : qualities}
                      extraValue={activePanel === "version" ? version?.value : activePanel === "complexity" ? complexity : quality}
                      count={count}
                      onResolutionSelect={selectResolution}
                      onRatioSelect={selectRatio}
                      onExtraSelect={(value) => {
                          if (activePanel === "version") onConfigPatch(normalizeCanvasImageModelPatch(config, metadata, value));
                          else if (activePanel === "complexity") onConfigPatch({ complexity: value });
                          else onConfigPatch({ imageResolution: resolution, imageAspectRatio: ratio, quality: value, size: resolveCanvasImageSize(resolution, ratio) });
                          updatePanel(null);
                      }}
                      onCountSelect={(value) => {
                          onConfigPatch({ count: value });
                          updatePanel(null);
                      }}
                  />,
                  document.body,
              )
            : null;

    return (
        <>
            {version && <ParameterTrigger buttonRef={versionButtonRef} label="版本" value={version.label} readonly={versions.length < 2} active={activePanel === "version"} theme={theme} onClick={() => updatePanel(activePanel === "version" ? null : "version")} />}
            {complexity && <ParameterTrigger buttonRef={complexityButtonRef} label="复杂度" value={COMPLEXITY_OPTIONS.find(option => option.value === complexity)?.label || "标准"} active={activePanel === "complexity"} theme={theme} onClick={() => updatePanel(activePanel === "complexity" ? null : "complexity")} />}
            {forceStandardResolution ? (
                <ParameterTrigger buttonRef={resolutionButtonRef} label="清晰度" value="标准" active={false} theme={theme} readonly />
            ) : (
                <ParameterTrigger buttonRef={resolutionButtonRef} label="清晰度" value={resolutionLabel(resolution)} active={activePanel === "resolution"} theme={theme} onClick={() => updatePanel(activePanel === "resolution" ? null : "resolution")} />
            )}
            <ParameterTrigger buttonRef={ratioButtonRef} label="比例" value={ratioLabel(ratio)} active={activePanel === "ratio"} theme={theme} onClick={() => updatePanel(activePanel === "ratio" ? null : "ratio")} />
            {!hideQuality ? (
                <ParameterTrigger buttonRef={qualityButtonRef} label="质量" value={imageQualityLabel(quality)} active={activePanel === "quality"} theme={theme} onClick={() => updatePanel(activePanel === "quality" ? null : "quality")} />
            ) : null}
            <button
                ref={countButtonRef}
                type="button"
                className="inline-flex h-10 shrink-0 cursor-pointer items-center rounded-lg px-2 text-sm font-medium transition hover:opacity-75"
                style={{ color: theme.node.text, background: activePanel === "count" ? theme.node.fill : "transparent" }}
                title={`生成数量：${count} 张`}
                aria-label="设置图片生成数量"
                aria-expanded={activePanel === "count"}
                onClick={() => updatePanel(activePanel === "count" ? null : "count")}
            >
                {count}×
            </button>
            {panel}
        </>
    );
}

function ParameterTrigger({
    buttonRef,
    label,
    value,
    active,
    theme,
    readonly = false,
    onClick,
}: {
    buttonRef: RefObject<HTMLButtonElement | null>;
    label: string;
    value: string;
    active: boolean;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    readonly?: boolean;
    onClick?: () => void;
}) {
    return (
        <button
            ref={buttonRef}
            type="button"
            className={`inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg px-2 text-sm transition ${readonly ? "!cursor-default" : "cursor-pointer hover:opacity-75"}`}
            style={{ color: theme.node.text, background: active ? theme.node.fill : "transparent" }}
            title={`${label}：${value}`}
            aria-label={`设置${label}`}
            aria-expanded={active}
            aria-disabled={readonly || undefined}
            onClick={readonly ? undefined : onClick}
        >
            <span className="text-xs opacity-55">{label}</span>
            <span className="font-medium">{value}</span>
        </button>
    );
}

function ImageParameterPortal({
    activePanel,
    buttonRect,
    panelRef,
    theme,
    resolution,
    ratio,
    ratioOptions,
    resolutionOptions,
    extraOptions,
    extraValue,
    count,
    onResolutionSelect,
    onRatioSelect,
    onExtraSelect,
    onCountSelect,
}: {
    activePanel: ImageParameterPanel;
    buttonRect: DOMRect;
    panelRef: RefObject<HTMLDivElement | null>;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    resolution: CanvasImageResolution;
    ratio: string;
    ratioOptions: readonly string[];
    resolutionOptions: typeof RESOLUTION_OPTIONS;
    extraOptions: { value: string; label: string }[];
    extraValue?: string;
    count: number;
    onResolutionSelect: (value: CanvasImageResolution) => void;
    onRatioSelect: (value: string) => void;
    onExtraSelect: (value: string) => void;
    onCountSelect: (value: number) => void;
}) {
    const width = activePanel === "ratio" ? 600 : activePanel === "version" ? 408 : activePanel === "quality" ? 368 : activePanel === "resolution" ? 320 : 260;
    const margin = 12;
    const left = Math.max(margin, Math.min(window.innerWidth - width - margin, buttonRect.left + buttonRect.width / 2 - width / 2));
    const title = activePanel === "resolution" ? "清晰度" : activePanel === "ratio" ? "比例" : activePanel === "quality" ? "质量" : activePanel === "version" ? "版本" : activePanel === "complexity" ? "复杂度" : "生成数量";
    const style = {
        position: "fixed",
        zIndex: 1200,
        width: Math.min(width, window.innerWidth - margin * 2),
        left,
        ...(buttonRect.top >= window.innerHeight - buttonRect.bottom
            ? { bottom: window.innerHeight - buttonRect.top + 8 }
            : { top: buttonRect.bottom + 8 }),
        maxHeight: Math.max(buttonRect.top, window.innerHeight - buttonRect.bottom) - 20,
        overflowY: "auto",
        ...parameterPanelStyle(theme),
    } as const;

    return (
        <div
            ref={panelRef}
            role="dialog"
            aria-label={`图片${title}`}
            className="animate-in fade-in zoom-in-95 duration-150"
            style={style}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
        >
            <div className="mb-2 text-xs font-medium" style={{ color: theme.node.muted }}>
                {title}
            </div>
            {activePanel === "resolution" ? (
                <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${resolutionOptions.length}, minmax(0,1fr))` }}>
                    {resolutionOptions.map((option) => (
                        <ParameterOption key={option.value} active={resolution === option.value} theme={theme} onClick={() => onResolutionSelect(option.value)}>
                            {option.label}
                        </ParameterOption>
                    ))}
                </div>
            ) : activePanel === "ratio" ? (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(64px,1fr))] gap-2">
                    {ratioOptions.map((option) => (
                        <ParameterOption key={option} active={ratio === option} theme={theme} onClick={() => onRatioSelect(option)}>
                            {ratioLabel(option)}
                        </ParameterOption>
                    ))}
                </div>
            ) : activePanel !== "count" ? (
                <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(auto-fit, minmax(${activePanel === "version" ? 86 : 54}px, 1fr))` }}>
                    {extraOptions.map((option) => (
                        <ParameterOption key={option.value} active={extraValue === option.value} theme={theme} onClick={() => onExtraSelect(option.value)}>
                            {option.label}
                        </ParameterOption>
                    ))}
                </div>
            ) : activePanel === "count" ? (
                <div className="grid grid-cols-3 gap-1.5">
                    {Array.from({ length: MAX_CANVAS_IMAGE_GENERATION_COUNT }, (_, index) => index + 1).map((value) => (
                        <ParameterOption key={value} active={count === value} theme={theme} onClick={() => onCountSelect(value)}>
                            {value}×
                        </ParameterOption>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

function ParameterOption({ active, theme, onClick, children }: { active: boolean; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onClick: () => void; children: React.ReactNode }) {
    return (
        <button
            type="button"
            className="h-10 cursor-pointer whitespace-nowrap rounded-xl px-2 text-xs font-semibold transition hover:opacity-75"
            style={parameterOptionStyle(theme, active)}
            onClick={onClick}
        >
            {children}
        </button>
    );
}

export function resolveCanvasImageAspectRatios(config: AiConfig, model: string): readonly string[] {
    const ratios = modelOptionRatios(config, model);
    return ratios?.length ? ratios : CANVAS_IMAGE_ASPECT_RATIOS;
}

export function resolveCanvasImageParameters(
    metadata?: Pick<CanvasNodeMetadata, "model" | "complexity" | "imageResolution" | "imageAspectRatio" | "size">,
    ratioOptions: readonly string[] = CANVAS_IMAGE_ASPECT_RATIOS,
) {
    const explicitResolution = metadata?.imageResolution;
    const resolution: CanvasImageResolution = explicitResolution === "2k" || explicitResolution === "4k" || explicitResolution === "8k" || explicitResolution === "standard" ? explicitResolution : inferResolution(metadata?.size);
    const explicitRatio = metadata?.imageAspectRatio;
    const ratio = explicitRatio ? (ratioOptions.includes(explicitRatio) ? explicitRatio : ratioOptions[0] || "1:1") : inferRatio(metadata?.size, ratioOptions);
    return { resolution, ratio };
}

export function shouldHideCanvasImageQuality(model: string, metadata?: Pick<CanvasNodeMetadata, "model" | "complexity" | "imageResolution" | "imageAspectRatio" | "size">) {
    const name = modelOptionName(model).toLowerCase();
    const isBanana = name.includes("banana") || /gemini-(?:2[.]5-flash|3-pro|3[.]1-flash)-image/.test(name);
    return isBanana || (VISIONARY_HOSTED && name.startsWith("seedream-")) || (name === "gpt-image-2" && resolveCanvasImageParameters(metadata).resolution === "standard");
}

export function shouldUseStandardCanvasImageResolution(model: string) {
    return modelOptionName(model).toLowerCase() === "nano-banana-2-lite";
}

export function resolveCanvasImageRequestResolution(config: AiConfig, model: string, resolution: CanvasImageResolution): CanvasImageResolution {
    if (!VISIONARY_HOSTED && resolution !== "standard") return resolution;
    const supportedSizes = modelOptionImageSizes(config, model)?.map((size) => size.trim().toUpperCase());
    if (!supportedSizes?.length || supportedSizes.includes(resolutionLabelKey(resolution))) return resolution;
    if (supportedSizes.includes("1K")) return "standard";
    if (supportedSizes.includes("2K")) return "2k";
    if (supportedSizes.includes("4K")) return "4k";
    if (supportedSizes.includes("8K")) return "8k";
    return resolution;
}

export function resolveCanvasImageSize(resolution: CanvasImageResolution, ratio: string) {
    if (ratio === "auto") return "auto";
    const [rawWidth, rawHeight] = ratio.split(":").map(Number);
    if (!rawWidth || !rawHeight) return "1:1";
    const landscape = rawWidth >= rawHeight;
    const ratioValue = landscape ? rawWidth / rawHeight : rawHeight / rawWidth;
    let longEdge = resolution === "standard" ? 1024 * ratioValue : resolution === "2k" ? 2048 : resolution === "8k" ? 7680 : 3840;
    let shortEdge = resolution === "standard" ? 1024 : longEdge / ratioValue;
    const maxPixels = resolution === "8k" ? 7680 * 4320 : 3840 * 2160;
    if (longEdge * shortEdge > maxPixels) {
        const scale = Math.sqrt(maxPixels / (longEdge * shortEdge));
        longEdge *= scale;
        shortEdge *= scale;
    }
    const alignedLong = Math.max(16, Math.floor(longEdge / 16) * 16);
    const alignedShort = Math.max(16, Math.round(shortEdge / 16) * 16);
    return landscape ? `${alignedLong}x${alignedShort}` : `${alignedShort}x${alignedLong}`;
}

function inferResolution(size?: string): CanvasImageResolution {
    const dimensions = size?.match(/^(\d+)x(\d+)$/i);
    if (!dimensions) return "standard";
    const longestEdge = Math.max(Number(dimensions[1]), Number(dimensions[2]));
    if (longestEdge > 2048) return "4k";
    if (longestEdge > 1024) return "2k";
    return "standard";
}

function inferRatio(size?: string, ratioOptions: readonly string[] = CANVAS_IMAGE_ASPECT_RATIOS) {
    const normalized = size?.trim().toLowerCase();
    if (normalized && ratioOptions.includes(normalized)) return normalized;
    const dimensions = normalized?.match(/^(\d+)x(\d+)$/i);
    if (!dimensions) return "1:1";
    const target = Number(dimensions[1]) / Math.max(1, Number(dimensions[2]));
    return ratioOptions.filter((option) => option !== "auto").reduce((best, option) => {
        const [width, height] = option.split(":").map(Number);
        const [bestWidth, bestHeight] = best.split(":").map(Number);
        return Math.abs(width / height - target) < Math.abs(bestWidth / bestHeight - target) ? option : best;
    }, "1:1");
}

function resolutionLabel(value: CanvasImageResolution) {
    return RESOLUTION_OPTIONS.find((option) => option.value === value)?.label || "标准";
}

function ratioLabel(value: string) {
    return value === "auto" ? "Auto" : value;
}

function normalizeCount(value: string | number | undefined) {
    return normalizeCanvasImageGenerationCount(value);
}

// The toolbar, quote and queued generation must agree after switching families or versions.
export function normalizeCanvasImageModelPatch(config: AiConfig, metadata: CanvasNodeMetadata | undefined, model: string) {
    const current = resolveCanvasImageParameters(metadata, resolveCanvasImageAspectRatios(config, model));
    const imageResolution = resolveCanvasImageRequestResolution(config, model, shouldUseStandardCanvasImageResolution(model) ? "standard" : current.resolution);
    const imageAspectRatio = current.ratio;
    const nextMetadata = { imageResolution, imageAspectRatio, size: resolveCanvasImageSize(imageResolution, imageAspectRatio) };
    const available = qualityOptions(config, model, imageResolution);
    const preferred = metadata?.quality || "auto";
    const fallback = available.find(option => option.value === "medium") || available[0];
    const quality = available.some(option => option.value === preferred) ? preferred : fallback?.value || "auto";
    const complexity = VISIONARY_HOSTED && modelOptionName(model).startsWith("gpt-image-2.6-")
        ? COMPLEXITY_OPTIONS.find(option => option.value === metadata?.complexity)?.value || "medium" : undefined;
    return { model, ...nextMetadata, complexity, quality: shouldHideCanvasImageQuality(model, nextMetadata) ? "auto" : quality };
}
