import { withRequestBudget } from "./request-budget";

export const CANVAS_IMAGE_DELIVERY_HEADER = "X-Visionary-Canvas-Image-Delivery";
export const CANVAS_IMAGE_DELIVERY_VERSION_HEADERS = { "X-Visionary-Canvas-Image-Delivery-Version": "2" };
const PROXY_TIMEOUT_MS = 120_000;
const RELAY_NEGOTIATION_RESERVE_MS = 1_500;
const PLAN_TYPE = "application/vnd.visionary.canvas-image-delivery+json";
const TICKET_TYPE = "application/vnd.visionary.image-relay+json";
const RELAY_HEADER = "X-Visionary-Image-Relay";
const REMAINING_HEADER = "X-Visionary-Image-Relay-Remaining-Ms";
const IMAGE_MAX_BYTES = 64 * 1024 * 1024;

type DeliveryPlan = {
    sourceUrl: string | null;
    downloadBudgetSeconds: number;
    directAttemptTimeoutMs: number;
    directStallTimeoutMs: number;
    relayAttemptSeconds?: number | null;
    originReserveSeconds?: number;
    originAttemptTimeoutMs?: number;
};
export type ImageDeliveryProgress = {
    phase: "connecting" | "downloading" | "switching" | "decoding" | "saving";
    percent?: number;
    receivedBytes?: number;
};
type ReportProgress = (progress: ImageDeliveryProgress) => void;

function createProgressReporter(onProgress?: ReportProgress): ReportProgress {
    let previous: ImageDeliveryProgress | undefined;
    let highest = 0;
    return (progress) => {
        if (progress.percent !== undefined) {
            highest = Math.max(highest, Math.round(progress.percent));
            progress = { ...progress, percent: highest };
        } else if ((progress.phase === "switching" || progress.phase === "downloading") && highest > 0) {
            progress = { ...progress, percent: highest };
        }
        if (previous?.phase === progress.phase && (
            progress.percent === undefined
                ? previous.percent === undefined && !!previous.receivedBytes && (progress.receivedBytes ?? 0) - previous.receivedBytes < 256 * 1024
                : progress.percent - (previous.percent ?? -5) < 5 &&
                    (progress.receivedBytes ?? 0) - (previous.receivedBytes ?? 0) < 256 * 1024
        )) return;
        previous = progress;
        onProgress?.(progress);
    };
}

type RelayDestination = { url: string; validForMs?: number };
type RelayTicket = RelayDestination & { attemptSeconds: number; originReserveSeconds: number; backup?: RelayDestination };
type HostedImage = {
    blob: Blob;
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

async function readImage(response: Response, signal: AbortSignal, report: ReportProgress, onActivity?: () => void, legacy = false, onDownloadComplete?: () => void) {
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ImageResponseError(response.status);
    }
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim() || "";
    const raster = /^image\/(png|jpeg|webp|gif|avif)$/i.test(type);
    const length = Number(response.headers.get("content-length"));
    const encoding = response.headers.get("content-encoding");
    const declared = Number.isSafeInteger(length) && length > 0 && (!encoding || encoding === "identity") ? length : 0;
    if ((!raster && !(legacy && /^image\/(bmp|svg\+xml)$/i.test(type))) || declared > IMAGE_MAX_BYTES || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("原图内容无效，请稍后重新领取。");
    }
    report({ phase: "downloading", percent: declared ? 5 : undefined, receivedBytes: 0 });
    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.length;
            if (bytes > IMAGE_MAX_BYTES) throw new Error("原图超过画布可接收的大小。");
            if (!value.length) continue;
            onActivity?.();
            report({ phase: "downloading", percent: declared ? 5 + Math.min(bytes / declared, 1) * 85 : undefined, receivedBytes: bytes });
            chunks.push(value as Uint8Array<ArrayBuffer>);
        }
    } finally {
        void reader.cancel().catch(() => undefined);
    }
    if (!bytes || (declared > 0 && bytes !== declared)) throw new Error("原图下载不完整。");
    signal.throwIfAborted();
    const blob = new Blob(chunks, { type });
    onDownloadComplete?.();
    report({ phase: "decoding", percent: 90 });
    // With no alternate source to try, the storage helper decodes the same
    // object URL the node will display, so a proxy-only image is decoded once.
    if (legacy) return { blob };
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

async function fetchDirect(url: string, plan: DeliveryPlan, signal: AbortSignal, report: ReportProgress) {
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
            return readImage(response, attempt, report, activity, false, () => clearTimeout(timer));
        });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchRelayImage(path: string, signal: AbortSignal, report: ReportProgress, deadline: number, requestedAt: number, negotiationMs: number) {
    const selected = await withRequestBudget(signal, negotiationMs, async (attempt) => {
        const response = await fetch(path, { cache: "no-store", signal: attempt, headers: {
            ...CANVAS_IMAGE_DELIVERY_VERSION_HEADERS,
            [RELAY_HEADER]: "1",
            [REMAINING_HEADER]: String(Math.floor(deadline - requestedAt)),
        } });
        if (response.status === 204) return null;
        return response.ok && isContentType(response, TICKET_TYPE) ? readDescriptor<RelayTicket>(response) : readImage(response, attempt, report);
    });
    if (!selected) return null;
    if ("blob" in selected) return selected;
    const { attemptSeconds, originReserveSeconds } = selected;
    if (!Number.isSafeInteger(attemptSeconds) || attemptSeconds < 5 || attemptSeconds > 120
        || !Number.isSafeInteger(originReserveSeconds) || originReserveSeconds < 1 || originReserveSeconds > 70
        || deadline - performance.now() <= (attemptSeconds + originReserveSeconds) * 1000) return null;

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
            return await withRequestBudget(signal, remaining, async (attempt) => readImage(await fetch(url, {
                cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: attempt,
            }), attempt, report));
        } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof ImageResponseError && error.status === 429)) break;
        }
    }
    return null;
}

export async function fetchHostedCanvasImage(path: string, parent?: AbortSignal, legacyTimeoutMs = 45_000, onProgress?: ReportProgress): Promise<HostedImage> {
    const report = createProgressReporter(onProgress);
    report({ phase: "connecting" });
    const startedAt = performance.now();
    const initial = await withRequestBudget(parent, PROXY_TIMEOUT_MS, async (signal) => {
        const response = await fetch(path, { headers: { ...CANVAS_IMAGE_DELIVERY_VERSION_HEADERS, [CANVAS_IMAGE_DELIVERY_HEADER]: "1" }, cache: "no-store", signal });
        return response.ok && isContentType(response, PLAN_TYPE) ? readDescriptor<DeliveryPlan>(response) : readImage(response, signal, report, undefined, true);
    });
    const legacyDeadline = startedAt + legacyTimeoutMs;
    if (initial && "blob" in initial) return initial;
    const source = httpsUrl(initial?.sourceUrl);
    if (!initial || (!source && initial.sourceUrl !== null) || !Number.isSafeInteger(initial.downloadBudgetSeconds) || initial.downloadBudgetSeconds < 30 || initial.downloadBudgetSeconds > 600
        || !Number.isSafeInteger(initial.directAttemptTimeoutMs) || initial.directAttemptTimeoutMs < 1000 || initial.directAttemptTimeoutMs > 60_000
        || !Number.isSafeInteger(initial.directStallTimeoutMs) || initial.directStallTimeoutMs < 1000 || initial.directStallTimeoutMs > 60_000) {
        return withRequestBudget(parent, Math.max(0, legacyDeadline - performance.now()), async (signal) =>
            readImage(await fetch(path, { cache: "no-store", signal }), signal, report, undefined, true));
    }
    const downloadBudgetMs = initial.downloadBudgetSeconds * 1000;
    const deadline = performance.now() + downloadBudgetMs;
    const seconds = (value: number | null | undefined, max: number, fallback: number) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : fallback;
    const originReserveMs = seconds(initial.originReserveSeconds, 70, 8) * 1000;
    const plannedRelayMs = seconds(initial.relayAttemptSeconds, 120, 0) * 1000;
    const originTimeoutMs = seconds(initial.originAttemptTimeoutMs, PROXY_TIMEOUT_MS, PROXY_TIMEOUT_MS);
    const plannedNegotiationMs = plannedRelayMs > 0 ? RELAY_NEGOTIATION_RESERVE_MS : 0;
    const directBudgetMs = Math.min(initial.directAttemptTimeoutMs, downloadBudgetMs - plannedRelayMs - plannedNegotiationMs - originReserveMs);
    return withRequestBudget(parent, downloadBudgetMs, async (signal) => {
        if (source && directBudgetMs > 0) {
            try {
                return await fetchDirect(source, { ...initial, directAttemptTimeoutMs: directBudgetMs }, signal, report);
            } catch {
                signal.throwIfAborted();
                report({ phase: "switching" });
            }
        }
        const requestedAt = performance.now();
        const relayNegotiationMs = Math.min(originTimeoutMs, deadline - requestedAt - plannedRelayMs - originReserveMs);
        try {
            if (initial.relayAttemptSeconds !== null && relayNegotiationMs > 0) {
                const result = await fetchRelayImage(path, signal, report, deadline, requestedAt, relayNegotiationMs);
                if (result) return result;
            }
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ImageResponseError && (error.status === 401 || error.status === 403 || error.status === 410)) throw error;
        }
        report({ phase: "switching" });
        return withRequestBudget(signal, originTimeoutMs, async (attempt) =>
            readImage(await fetch(path, { cache: "no-store", signal: attempt, headers: CANVAS_IMAGE_DELIVERY_VERSION_HEADERS }), attempt, report));
    });
}
