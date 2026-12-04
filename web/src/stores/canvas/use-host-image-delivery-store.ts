import { create } from "zustand";
import type { ImageDeliveryProgress } from "@/services/api/visionary-host/image-delivery";

export const HOST_IMAGE_DELIVERY_RETRY_EVENT = "visionary:canvas-image-delivery-retry";
export type HostImageDelivery = { projectId: string; operationId: string; status: "receiving" | "failed"; error?: string };

export const useHostImageDeliveryStore = create<{
    entries: Record<string, HostImageDelivery>;
    progressByNode: Record<string, ImageDeliveryProgress & { operationId: string; previewUrl?: string }>;
}>(() => ({ entries: {}, progressByNode: {} }));

const progressOwners = new Map<string, symbol>();

export function hostImageProgressKey(projectId: string, nodeId: string) {
    return JSON.stringify([projectId, nodeId]);
}

type ImageDeliveryCallbacks = {
    onProgress: (progress: ImageDeliveryProgress) => void;
    onPreviewReady: (previewUrl: string) => void;
};

export async function withHostImageDeliveryProgress<T>(projectId: string, nodeId: string, operationId: string, signal: AbortSignal | undefined, receive: (callbacks: ImageDeliveryCallbacks) => Promise<T>) {
    const key = hostImageProgressKey(projectId, nodeId);
    const owner = Symbol(key);
    progressOwners.set(key, owner);
    const report = (progress: ImageDeliveryProgress, previewUrl?: string) => {
        if (signal?.aborted || progressOwners.get(key) !== owner) return;
        useHostImageDeliveryStore.setState(({ progressByNode }) => ({ progressByNode: { ...progressByNode, [key]: { ...progress, operationId, previewUrl } } }));
    };
    report({ phase: "connecting" });
    try {
        return await receive({
            onProgress: report,
            onPreviewReady: (url) => report({ phase: "saving", percent: 97 }, url),
        });
    } finally {
        if (progressOwners.get(key) === owner) {
            progressOwners.delete(key);
            useHostImageDeliveryStore.setState((state) => {
                const progressByNode = { ...state.progressByNode };
                delete progressByNode[key];
                return { progressByNode };
            });
        }
    }
}

export function setHostImageDelivery(entry: HostImageDelivery) {
    useHostImageDeliveryStore.setState((state) => {
        const current = state.entries[entry.operationId];
        if (current?.status === entry.status && current.error === entry.error && current.projectId === entry.projectId) return state;
        return { entries: { ...state.entries, [entry.operationId]: entry } };
    });
}

export function getHostImageDelivery(operationId: string) {
    return useHostImageDeliveryStore.getState().entries[operationId];
}

export function clearHostImageDelivery(operationId: string) {
    useHostImageDeliveryStore.setState((state) => {
        if (!state.entries[operationId]) return state;
        const entries = { ...state.entries };
        delete entries[operationId];
        return { entries };
    });
}

export function retryHostImageDelivery(projectId: string, operationId: string) {
    window.dispatchEvent(new CustomEvent(HOST_IMAGE_DELIVERY_RETRY_EVENT, { detail: { projectId, operationId } }));
}
