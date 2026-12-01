import { withRequestBudget } from "./request-budget";

export const CANVAS_IMAGE_DELIVERY_HEADER = "X-Visionary-Canvas-Image-Delivery";
const PLAN_TYPE = "application/vnd.visionary.canvas-image-delivery+json";
const TICKET_TYPE = "application/vnd.visionary.image-relay+json";
const RELAY_HEADER = "X-Visionary-Image-Relay";
const REMAINING_HEADER = "X-Visionary-Image-Relay-Remaining-Ms";
const IMAGE_MAX_BYTES = 64 * 1024 * 1024;

type DeliveryPlan = { sourceUrl: string; downloadBudgetSeconds: number; directAttemptTimeoutMs: number; directStallTimeoutMs: number };
type RelayDestination = { url: string; validForMs?: number };
type RelayTicket = RelayDestination & { attemptSeconds: number; originReserveSeconds: number; backup?: RelayDestination };
type HostedImage = {
    blob: Blob;
    storageDeadline: number;
    width?: number;
    height?: number;
    mimeType?: string;
};

class ImageResponseError extends Error {
    constructor(readonly status: number) {
        super(status === 401 ? "登录已失效，请重新打开画布后领取原图。" : "原图下载暂未成功，请重新领取。");
    }
}

function httpsUrl(url: unknown) {
    if (typeof url !== "string") return null;
    try {
        const parsed = new URL(url);
        return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : null;
    } catch { return null; }
}

export function isHostedCanvasImagePath(path: string) {
    return /^\/api\/canvas\/v1\/images\/[\w-]+\/media$/.test(path);
}

function isContentType(response: Response, type: string) {
    return response.headers.get("content-type")?.split(";", 1)[0].trim() === type;
}

async function readDescriptor<T extends object>(response: Response): Promise<T | null> {
    const value: unknown = await response.json().catch(() => null);
    return value && typeof value === "object" && !Array.isArray(value) ? value as T : null;
}

async function readLegacyImage(response: Response) {
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ImageResponseError(response.status);
    }
    const blob = await response.blob();
    if (!blob.size || !/^image\/(png|jpeg|webp|gif|avif|bmp|svg\+xml)$/i.test(blob.type)) throw new Error("原图内容无效，请稍后重新领取。");
    return { blob };
}

async function readImage(response: Response, signal: AbortSignal, onProgress?: () => void) {
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ImageResponseError(response.status);
    }
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim() || "";
    const declared = Number(response.headers.get("content-length") || 0);
    if (!/^image\/(png|jpeg|webp|gif|avif)$/i.test(type) || declared > IMAGE_MAX_BYTES || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("原图内容无效，请稍后重新领取。");
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            if (bytes > IMAGE_MAX_BYTES) throw new Error("原图超过画布可接收的大小。");
            if (value.length) onProgress?.();
            chunks.push(new Uint8Array(value));
        }
    } finally {
        void reader.cancel().catch(() => undefined);
    }
    if (!bytes || (declared > 0 && !response.headers.has("content-encoding") && bytes !== declared)) throw new Error("原图下载不完整。");
    signal.throwIfAborted();
    const blob = new Blob(chunks, { type });
    let dimensions: { width: number; height: number };
    if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob);
        dimensions = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
    } else {
        const image = new Image();
        const url = URL.createObjectURL(blob);
        try {
            image.src = url;
            await image.decode();
            dimensions = { width: image.naturalWidth, height: image.naturalHeight };
        } finally {
            URL.revokeObjectURL(url);
        }
    }
    signal.throwIfAborted();
    return { blob, ...dimensions, mimeType: type };
}

async function fetchDirect(url: string, plan: DeliveryPlan, signal: AbortSignal) {
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const activity = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), plan.directStallTimeoutMs);
    };
    try {
        return await withRequestBudget(signal, plan.directAttemptTimeoutMs, async (deadline) => {
            const attempt = AbortSignal.any([deadline, stall.signal]);
            activity();
            const response = await fetch(url, { credentials: "omit", mode: "cors", cache: "no-store", referrerPolicy: "no-referrer", signal: attempt });
            activity();
            return readImage(response, attempt, activity);
        });
    } finally {
        clearTimeout(timer);
    }
}

export async function fetchHostedCanvasImage(path: string, parent?: AbortSignal, legacyTimeoutMs = 45_000): Promise<HostedImage> {
    const startedAt = performance.now();
    const initial = await withRequestBudget(parent, legacyTimeoutMs, async (signal) => {
        const response = await fetch(path, { headers: { [CANVAS_IMAGE_DELIVERY_HEADER]: "1" }, cache: "no-store", signal });
        return response.ok && isContentType(response, PLAN_TYPE) ? readDescriptor<DeliveryPlan>(response) : readLegacyImage(response);
    });
    const legacyDeadline = startedAt + legacyTimeoutMs;
    if (initial && "blob" in initial) return { ...initial, storageDeadline: legacyDeadline };
    const source = httpsUrl(initial?.sourceUrl);
    if (!initial || !source || !Number.isSafeInteger(initial.downloadBudgetSeconds) || initial.downloadBudgetSeconds < 30 || initial.downloadBudgetSeconds > 600
        || !Number.isSafeInteger(initial.directAttemptTimeoutMs) || initial.directAttemptTimeoutMs < 1000 || initial.directAttemptTimeoutMs > 60_000
        || !Number.isSafeInteger(initial.directStallTimeoutMs) || initial.directStallTimeoutMs < 1000 || initial.directStallTimeoutMs > 60_000) {
        return withRequestBudget(parent, Math.max(0, legacyDeadline - performance.now()), async (signal) => ({
            ...await readLegacyImage(await fetch(path, { cache: "no-store", signal })), storageDeadline: legacyDeadline,
        }));
    }
    const downloadBudgetMs = initial.downloadBudgetSeconds * 1000;
    const deadline = performance.now() + downloadBudgetMs;
    return withRequestBudget(parent, downloadBudgetMs, async (signal) => {
        try {
            return { ...await fetchDirect(source, initial, signal), storageDeadline: deadline };
        } catch {
            signal.throwIfAborted();
        }
        const requestedAt = performance.now();
        try {
            const selected = await withRequestBudget(signal, legacyTimeoutMs, async (attempt) => {
                const response = await fetch(path, { cache: "no-store", signal: attempt, headers: {
                    [RELAY_HEADER]: "1", [REMAINING_HEADER]: String(Math.max(0, Math.floor(deadline - requestedAt))),
                } });
                return response.ok && isContentType(response, TICKET_TYPE) ? readDescriptor<RelayTicket>(response) : readImage(response, attempt);
            });
            if (selected && "blob" in selected) return { ...selected, storageDeadline: deadline };
            if (!selected) throw new Error("中继票据无效。");
            const { attemptSeconds, originReserveSeconds } = selected;
            if (Number.isSafeInteger(attemptSeconds) && attemptSeconds >= 5 && attemptSeconds <= 120
                && Number.isSafeInteger(originReserveSeconds) && originReserveSeconds >= 1 && originReserveSeconds <= 70
                && deadline - performance.now() > (attemptSeconds + originReserveSeconds) * 1000) {
                const relayDeadline = performance.now() + attemptSeconds * 1000;
                for (const destination of [selected, selected.backup]) {
                    const url = httpsUrl(destination?.url);
                    const remaining = relayDeadline - performance.now();
                    if (!destination || !url || remaining <= 0) break;
                    if (destination === selected.backup && (
                        typeof destination.validForMs !== "number" || !Number.isFinite(destination.validForMs)
                        || performance.now() - requestedAt >= destination.validForMs
                    )) break;
                    try {
                        return { ...await withRequestBudget(signal, remaining, async (attempt) => readImage(await fetch(url, {
                            cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: attempt,
                        }), attempt)), storageDeadline: deadline };
                    } catch (error) {
                        signal.throwIfAborted();
                        if (!(error instanceof ImageResponseError && error.status === 429)) break;
                    }
                }
            }
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ImageResponseError && (error.status === 401 || error.status === 403 || error.status === 410)) throw error;
        }
        return { ...await readImage(await fetch(path, { cache: "no-store", signal }), signal), storageDeadline: deadline };
    });
}
