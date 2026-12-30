import { useEffect, useId, useMemo, useState } from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { Cpu } from "lucide-react";

import { parameterOptionStyle, parameterPanelStyle } from "@/components/canvas/canvas-parameter-styles";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { Select, SelectContent, SelectGroup, SelectLabel, SelectItem, SelectTrigger } from "@/components/ui/select";
import { familyChoices, imageFamily } from "@/lib/canvas/image-families";
import { cn } from "@/lib/utils";
import { modelOptionLabel, modelOptionName, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";
import { publicAssetUrl } from "@/constant/env";
import { VISIONARY_HOSTED } from "@/constant/visionary-hosted";
import { useVisionaryHostStore } from "@/stores/use-visionary-host-store";

type ModelPickerProps = {
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    className?: string;
    fullWidth?: boolean;
    placeholder?: string;
    onMissingConfig?: () => void;
    showIcon?: boolean;
};

export function ModelPicker({ config, value, onChange, capability, className, fullWidth = false, placeholder = "选择模型", onMissingConfig, showIcon = true }: ModelPickerProps) {
    const pickerId = useId();
    const [open, setOpen] = useState(false);
    const options = useMemo(
        () => Array.from(new Set([...(config.channelMode === "local" && !capability ? [value] : []), ...selectableModelsByCapability(config, capability)].filter((model): model is string => Boolean(model)))),
        [capability, config, value],
    );
    const current = value || "";
    const imageTheme = useThemeStore((state) => VISIONARY_HOSTED && capability === "image" ? canvasThemes[state.theme] : undefined);
    const choices = useMemo(() => imageTheme ? familyChoices(options, current) : options, [imageTheme, options, current]);
    const videoModels = useVisionaryHostStore((state) => VISIONARY_HOSTED && capability === "video" ? state.bootstrap?.video?.models : undefined);
    const inMaintenance = (model: string) => videoModels?.some((item) => item.id === modelOptionName(model) && item.maintenanceEnabled) ?? false;
    const label = (model: string) => `${(imageTheme && imageFamily(model)) || modelOptionLabel(config, model)}${inMaintenance(model) ? "（维护中）" : ""}`;

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    return (
        <Select
            open={open}
            value={current}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local") onMissingConfig?.();
                if (nextOpen) window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId }));
                if (nextOpen && videoModels) void useVisionaryHostStore.getState().refreshVideoConfiguration(false).catch(() => undefined);
                setOpen(nextOpen);
            }}
            onValueChange={(model) => { if (!inMaintenance(model)) onChange(model); }}
        >
            <SelectTrigger
                className={cn(
                    "canvas-composer-model-picker h-8 w-fit max-w-full gap-2 rounded-full border border-input bg-transparent px-3 text-sm font-normal shadow-sm transition-colors",
                    fullWidth ? "w-full min-w-0 justify-start" : "min-w-[9rem] justify-start",
                    !imageTheme && "data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/20",
                    inMaintenance(current) && "text-muted-foreground",
                    className,
                )}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                title={current ? label(current) : placeholder}
            >
                {showIcon ? <ModelIcon model={current} /> : null}
                <span className="canvas-model-picker-text min-w-0 flex-1 truncate text-left">{current ? label(current) : placeholder}</span>
            </SelectTrigger>
            <SelectContent
                data-canvas-no-zoom
                className={imageTheme
                    ? "z-[1200] w-[420px] max-w-[calc(100vw-24px)] max-h-[min(var(--radix-select-content-available-height),26rem)] ring-0 data-[side=top]:translate-y-0 data-[side=bottom]:translate-y-0"
                    : "z-[1200] w-80 max-w-[calc(100vw-24px)] rounded-xl border border-border/70 bg-popover p-1 shadow-xl"}
                style={imageTheme && parameterPanelStyle(imageTheme)}
                position="popper"
                align={imageTheme ? "center" : "start"}
                side={imageTheme ? "top" : "bottom"}
                sideOffset={imageTheme ? 8 : 6}
                collisionPadding={imageTheme ? 12 : undefined}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
            >
                {imageTheme && options.length ? (
                    <SelectGroup className="p-0">
                        <SelectLabel className="mb-2 p-0 font-medium" style={{ color: imageTheme.node.muted }}>模型</SelectLabel>
                        <div className="grid grid-cols-2 gap-2 max-[340px]:grid-cols-1" onKeyDown={moveImageFocus}>
                            {choices.map((model) => (
                                <SelectPrimitive.Item
                                    key={model}
                                    value={model}
                                    textValue={label(model)}
                                    className="flex min-h-10 min-w-0 cursor-pointer items-center justify-center rounded-xl px-2 py-1 text-center text-xs font-semibold text-balance transition-opacity hover:opacity-75 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current outline-none select-none [overflow-wrap:anywhere]"
                                    style={parameterOptionStyle(imageTheme, current === model)}
                                >
                                    <SelectPrimitive.ItemText>{label(model)}</SelectPrimitive.ItemText>
                                </SelectPrimitive.Item>
                            ))}
                        </div>
                    </SelectGroup>
                ) : options.length ? (
                    options.map((model) => (
                        <SelectItem key={model} value={model} textValue={label(model)} disabled={inMaintenance(model)}>
                            <ModelLabel label={label(model)} model={model} showIcon={showIcon} />
                        </SelectItem>
                    ))
                ) : (
                    <SelectItem value="__empty__" disabled>
                        {emptyModelLabel(config, capability)}
                    </SelectItem>
                )}
            </SelectContent>
        </Select>
    );
}

function moveImageFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const grid = event.currentTarget;
    const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
    if (columns === 1) return;
    const items = Array.from(grid.querySelectorAll<HTMLElement>('[role="option"]'));
    const index = items.findIndex((item) => item === event.target);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" ? -columns : columns;
    items[index + offset]?.focus();
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability) {
    const label = capability === "image" ? "生图" : capability === "video" ? "视频" : capability === "text" ? "文本" : capability === "audio" ? "音频" : "";
    if (capability && config.models.length) return `请先在渠道里为${label}指定模型`;
    return config.models.length ? `暂无匹配的${label}模型` : "请先到配置里添加渠道和模型";
}

function ModelLabel({ label, model, showIcon }: { label: string; model: string; showIcon: boolean }) {
    return (
        <span className="flex min-w-0 items-center gap-2">
            {showIcon ? <ModelIcon model={model} /> : null}
            <span className="truncate">{label}</span>
        </span>
    );
}

function ModelIcon({ model }: { model: string }) {
    const icon = resolveModelIcon(modelOptionName(model));
    return icon ? <img src={icon} alt="" className="size-4 shrink-0 dark:invert" /> : <Cpu className="size-4 shrink-0 opacity-70" />;
}

function resolveModelIcon(model: string) {
    const name = model.toLowerCase();
    if (name.includes("claude") || name.includes("anthropic")) return publicAssetUrl("icons/claude.svg");
    if (name.includes("gemini") || name.includes("google")) return publicAssetUrl("icons/gemini.svg");
    if (name.includes("gpt") || name.includes("openai")) return publicAssetUrl("icons/openai.svg");
    if (name.includes("grok") || name.includes("grok")) return publicAssetUrl("icons/grok.svg");
    if (name.includes("deepseek") || name.includes("deepseek")) return publicAssetUrl("icons/deepseek.svg");
    if (name.includes("glm") || name.includes("glm")) return publicAssetUrl("icons/glm.svg");
    return "";
}
