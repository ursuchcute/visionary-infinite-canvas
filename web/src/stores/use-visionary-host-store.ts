import { create } from "zustand";

import { defaultConfig, encodeChannelModel, useConfigStore, type ChannelModel, type ModelChannel } from "@/stores/use-config-store";
import type { VisionaryHostBilling, VisionaryHostBootstrap } from "@/services/api/visionary-host/contracts";
import { fetchVisionaryHostBootstrap, refreshVisionaryHostCredits } from "@/services/api/visionary-host/client";
import { startVisionaryHostSession } from "@/services/api/visionary-host/session";
import { setVisionaryHostStorageNamespace } from "@/services/api/visionary-host/storage-namespace";

type VisionaryHostState = {
    status: "idle" | "connecting" | "ready" | "unavailable";
    bootstrap: VisionaryHostBootstrap | null;
    error: string;
    initialize: () => Promise<void>;
    updateCredits: (credits: number) => void;
    refreshVideoConfiguration: (refreshCredits?: boolean) => Promise<void>;
    applyBilling: (billing: VisionaryHostBilling) => void;
};

let initialization: Promise<void> | null = null;
let videoConfigurationRefresh: Promise<void> | null = null;
let hostedUserStorageHydrated = false;

export const useVisionaryHostStore = create<VisionaryHostState>((set, get) => ({
    status: "idle",
    bootstrap: null,
    error: "",
    initialize: async () => {
        if (get().status === "ready" || initialization) return initialization || Promise.resolve();
        set({ status: "connecting", error: "" });
        initialization = startVisionaryHostSession({
            onBootstrap: async (bootstrap) => {
                if (bootstrap.protocolVersion !== 1) throw new Error("画布服务协议版本不兼容，请刷新主站后重试。");
                setVisionaryHostStorageNamespace(bootstrap.storageNamespace);
                if (!hostedUserStorageHydrated) {
                    // A refreshed launch ticket must not silently reset the
                    // model, ratio, resolution, quality, or count the user is
                    // currently composing with. A failed initial hydration may
                    // retry, but successful documents apply defaults only once.
                    applyBootstrapConfig(bootstrap);
                    await hydrateHostedUserStorage();
                    hostedUserStorageHydrated = true;
                } else {
                    applyVideoCatalog(bootstrap);
                }
                set({ status: "ready", bootstrap, error: "" });
            },
            onCredits: (credits) => get().updateCredits(credits),
            onInvalid: (error) => set({ status: "unavailable", error }),
        })
            .then(() => undefined)
            .catch((error) => {
                set({
                    status: "unavailable",
                    error: error instanceof Error ? error.message : "画布功能暂时不可用，请从主站重新打开。",
                });
            })
            .finally(() => {
                initialization = null;
            });
        return initialization;
    },
    refreshVideoConfiguration: (refreshCredits = true) => {
        if (videoConfigurationRefresh) return videoConfigurationRefresh;
        const request = refreshCredits ? refreshVisionaryHostCredits("settled") : fetchVisionaryHostBootstrap();
        videoConfigurationRefresh = request.then(bootstrap => {
            applyVideoCatalog(bootstrap);
            set(state => {
                if (!state.bootstrap || (state.bootstrap.features.video === bootstrap.features.video && JSON.stringify(state.bootstrap.video) === JSON.stringify(bootstrap.video))) return state;
                return { bootstrap: { ...state.bootstrap, video: bootstrap.video, features: { ...state.bootstrap.features, video: bootstrap.features.video } } };
            });
        }).finally(() => { videoConfigurationRefresh = null; });
        return videoConfigurationRefresh;
    },
    updateCredits: (credits) =>
        set((state) => ({
            bootstrap: state.bootstrap
                ? {
                      ...state.bootstrap,
                      user: { ...state.bootstrap.user, credits },
                  }
                : null,
        })),
    applyBilling: (billing) => {
        const credits = Number(billing.remainingCredits);
        if (Number.isFinite(credits)) get().updateCredits(credits);
    },
}));

function applyBootstrapConfig(bootstrap: VisionaryHostBootstrap) {
    const imageModels = bootstrap.features.image ? bootstrap.image.models : [];
    const textModels = bootstrap.features.text ? bootstrap.text.models : [];
    const videoModels = bootstrap.features.video ? bootstrap.video?.models || [] : [];
    const models: ChannelModel[] = [
        ...imageModels.map((model) => ({ name: model.id, label: model.label, capability: "image" as const, ratios: model.ratios, imageSizes: model.imageSizes })),
        ...textModels.map((model) => ({
            name: model.key,
            label: hostedTextModelLabel(model),
            capability: "text" as const,
        })),
        ...videoModels.map((model) => ({ name: model.id, label: model.label, capability: "video" as const })),
    ];
    const channel = {
        id: "visionary-host",
        name: "Visionary",
        apiFormat: "openai",
        models,
    } as ModelChannel;
    const defaultImageModel = imageModels.find((model) => model.id === bootstrap.image.defaultModel)?.id || imageModels[0]?.id || "";
    const defaultTextModel = textModels.find((model) => model.key === bootstrap.text.defaultModel)?.key || textModels[0]?.key || "";
    const imageModel = defaultImageModel ? encodeChannelModel(channel.id, defaultImageModel) : "";
    const textModel = defaultTextModel ? encodeChannelModel(channel.id, defaultTextModel) : "";
    const imageSize = normalizeBootstrapImageSize(bootstrap.image.defaults?.imageSize);
    const ratio = bootstrap.image.defaults?.ratio || "1:1";
    useConfigStore.setState((state) => ({
        ...state,
        config: {
            ...defaultConfig,
            channelMode: "local",
            channels: [channel],
            models: models.map((model) => encodeChannelModel(channel.id, model.name)),
            model: imageModel,
            imageModel,
            textModel,
            videoModel: videoModels[0] ? encodeChannelModel(channel.id, videoModels[0].id) : "",
            audioModel: "",
            count: "1",
            canvasImageCount: "1",
            size: ratio,
            imageAspectRatio: ratio,
            imageResolution: imageSize,
            quality: bootstrap.image.defaults?.quality || "auto",
            systemPrompt: "",
        },
        isConfigOpen: false,
    }));
}

// Refresh only video choices; session renewal must preserve image/text drafts.
function applyVideoCatalog(bootstrap: VisionaryHostBootstrap) {
    const video = bootstrap.features.video ? bootstrap.video?.models || [] : [];
    const current = useConfigStore.getState().config;
    const choices = video.map(model => ({ name: model.id, label: model.label, capability: "video" as const }));
    const channel = current.channels.find(item => item.id === "visionary-host");
    if (!channel || JSON.stringify(channel.models.filter(model => model.capability === "video")) === JSON.stringify(choices)) return;
    const channels = current.channels.map(item => item.id === channel.id ? { ...item, models: [...item.models.filter(model => model.capability !== "video"), ...choices] } : item);
    const ids = video.map(model => encodeChannelModel(channel.id, model.id));
    useConfigStore.setState({ config: { ...current, channels, models: channels.flatMap(item => item.models.map(model => encodeChannelModel(item.id, model.name))), videoModel: ids.includes(current.videoModel) ? current.videoModel : ids[0] || "" } });
}

function hostedTextModelLabel(model: VisionaryHostBootstrap["text"]["models"][number]) {
    const label = model.label?.trim();
    // `chat-pro` is the main site's stable internal routing key for the
    // GPT-5.5 route. Older databases can still carry the key itself as the
    // display label, so correct only that stale presentation while preserving
    // any explicit administrator label and the backend routing value.
    if (model.key === "chat-pro" && (!label || label.toLowerCase() === "chat-pro")) return "gpt-5.5";
    return label || model.key;
}

function normalizeBootstrapImageSize(value?: string) {
    const normalized = (value || "1K").trim().toUpperCase();
    if (normalized === "2K") return "2k" as const;
    if (normalized === "4K") return "4k" as const;
    return "standard" as const;
}

async function hydrateHostedUserStorage() {
    const [{ useCanvasStore }, { useAssetStore }, { usePromptStore }] = await Promise.all([import("@/stores/canvas/use-canvas-store"), import("@/stores/use-asset-store"), import("@/stores/use-prompt-store")]);
    // Bootstrap is read-only and runs before the route owns the Canvas writer
    // lease. Wait for every store to finish even when one fails, so no sibling
    // rehydrate continues mutating in-memory state after initialization reports
    // failure.
    const results = await Promise.allSettled([useCanvasStore.persist.rehydrate(), useAssetStore.persist.rehydrate(), usePromptStore.persist.rehydrate()]);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
}
