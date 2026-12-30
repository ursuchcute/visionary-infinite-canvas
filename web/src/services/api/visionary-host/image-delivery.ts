import { withLargeImageDecode } from "../../large-image-decode";
import { measureImageDelivery } from "./image-delivery-metrics";
import { withRequestBudget } from "./request-budget";

export const CANVAS_IMAGE_DELIVERY_HEADER = "X-Visionary-Canvas-Image-Delivery";
export const CANVAS_IMAGE_DELIVERY_VERSION_HEADERS = { "X-Visionary-Canvas-Image-Delivery-Version": "2" };
const PROXY_TIMEOUT_MS = 120_000;
const RELAY_NEGOTIATION_RESERVE_MS = 1_500;
const PLAN_TYPE = "application/vnd.visionary.canvas-image-delivery+json";
const TICKET_TYPE = "application/vnd.visionary.image-relay+json";
const RELAY_HEADER = "X-Visionary-Image-Relay";
const REMAINING_HEADER = "X-Visionary-Image-Relay-Remaining-Ms";
const TIER_HEADERS = { ...CANVAS_IMAGE_DELIVERY_VERSION_HEADERS, "X-Visionary-Relay-Tiers": "v2" };
const LARGE_MAX_BYTES = 384 * 1024 * 1024;
const LARGE_TIMEOUT_MS = 240_000;
const IMAGE_MAX_BYTES = 64 * 1024 * 1024;

type DeliveryPlan = {
    originalSize?: "2K" | "4K" | "8K";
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
        const step = (progress.receivedBytes ?? 0) >= 8 * 1024 * 1024 ? 2 * 1024 * 1024 : 256 * 1024;
        if (previous?.phase === progress.phase && (
            progress.percent === undefined
                ? previous.percent === undefined && !!previous.receivedBytes && (progress.receivedBytes ?? 0) - previous.receivedBytes < step
                : progress.percent - (previous.percent ?? -5) < 5 &&
                    (progress.receivedBytes ?? 0) - (previous.receivedBytes ?? 0) < step
        )) return;
        previous = progress;
        onProgress?.(progress);
    };
}

type RelayDestination = { url: string; validForMs?: number };
type RelayTicket = RelayDestination & { tier?: "4k" | "8k"; attemptSeconds: number; originReserveSeconds: number; backup?: RelayDestination };
type HostedImage = {
    blob: Blob;
    decodedUrl?: string;
    width?: number;
    height?: number;
    mimeType?: string;
};

class ImageResponseError extends Error {
    constructor(readonly status: number) {
        super(status === 410 ? "原图已过期，已停止自动领取。" : status === 401 ? "登录已失效，请重新打开画布后领取原图。" : "原图下载暂未成功，请重新领取。");
    }
}

export function isExpiredCanvasOriginal(error: unknown): error is ImageResponseError {
    return error instanceof ImageResponseError && error.status === 410;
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

// Byte streams let the browser transfer the same buffer back on every read.
// A service worker or an older browser may only provide a default reader.
function byteReader(body: ReadableStream<Uint8Array>) {
    try {
        return body.getReader({ mode: "byob" });
    } catch {
        return undefined;
    }
}

async function readImage(response: Response, signal: AbortSignal, report: ReportProgress, onActivity?: () => void, legacy = false, onDownloadComplete?: () => void, maxBytes = IMAGE_MAX_BYTES) {
    if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ImageResponseError(response.status);
    }
    const type = response.headers.get("content-type")?.split(";", 1)[0].trim() || "";
    const raster = /^image\/(png|jpeg|webp|gif|avif)$/i.test(type);
    const length = Number(response.headers.get("content-length"));
    const encoding = response.headers.get("content-encoding");
    const declared = Number.isSafeInteger(length) && length > 0 && (!encoding || encoding === "identity") ? length : 0;
    if ((!raster && !(legacy && /^image\/(bmp|svg\+xml)$/i.test(type))) || declared > maxBytes || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error("原图内容无效，请稍后重新领取。");
    }
    report({ phase: "downloading", percent: declared ? 5 : undefined, receivedBytes: 0 });
    const large = maxBytes === LARGE_MAX_BYTES;
    const byob = large ? byteReader(response.body) : undefined;
    const reader = byob ? undefined : response.body.getReader();
    const blockSize = Math.min(declared || maxBytes, 4 * 1024 * 1024);
    let buffer = byob ? new ArrayBuffer(blockSize) : undefined;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const parts: Blob[] = [];
    let buffered = 0;
    let bytes = 0;
    const cancel = () => { void (byob ?? reader!).cancel().catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        signal.throwIfAborted();
        while (true) {
            const { done, value } = byob
                ? await byob.read(new Uint8Array(buffer!, buffered))
                : await reader!.read();
            if (done) {
                if (byob && buffered && value) parts.push(new Blob([new Uint8Array(value.buffer, 0, buffered)]));
                break;
            }
            bytes += value.length;
            if (bytes > maxBytes) throw new Error("原图超过画布可接收的大小。");
            if (byob) buffer = value.buffer as ArrayBuffer;
            if (!value.length) continue;
            onActivity?.();
            report({ phase: "downloading", percent: declared ? 5 + Math.min(bytes / declared, 1) * 85 : undefined, receivedBytes: bytes });
            if (!byob) chunks.push(value as Uint8Array<ArrayBuffer>);
            buffered += value.byteLength;
            if (large && buffered >= blockSize) {
                parts.push(new Blob(buffer ? [buffer] : chunks));
                chunks.length = 0;
                buffered = 0;
            }
        }
    } finally {
        signal.removeEventListener("abort", cancel);
        cancel();
    }
    signal.throwIfAborted();
    if (!bytes || (declared > 0 && bytes !== declared)) throw new Error("原图下载不完整。");
    const blob = new Blob(parts.length ? [...parts, ...chunks] : chunks, { type });
    if (blob.size !== bytes) throw new Error("原图下载不完整。");
    parts.length = 0;
    chunks.length = 0;
    onDownloadComplete?.();
    report({ phase: "decoding", percent: 90 });
    signal.throwIfAborted();
    if (large) return withLargeImageDecode(signal, () => decodeOriginal(blob, signal));
    // With no alternate source to try, the storage helper decodes the same
    // object URL the node will display, so a proxy-only image is decoded once.
    if (legacy) return { blob };
    return decodeOriginal(blob, signal);
}

async function decodeOriginal(blob: Blob, signal: AbortSignal) {
    // Decode before switching away from this source, then transfer the same URL to storage.
    const image = new Image();
    const decodedUrl = URL.createObjectURL(blob);
    const discard = () => {
        image.removeAttribute("src");
        URL.revokeObjectURL(decodedUrl);
    };
    signal.addEventListener("abort", discard, { once: true });
    try {
        image.src = decodedUrl;
        await image.decode();
        signal.throwIfAborted();
        return { blob, decodedUrl, width: image.naturalWidth, height: image.naturalHeight, mimeType: blob.type };
    } catch (error) {
        if (!signal.aborted) discard();
        throw error;
    } finally {
        signal.removeEventListener("abort", discard);
    }
}

async function fetchExternal(url: string, plan: DeliveryPlan, signal: AbortSignal, report: ReportProgress, timeoutMs: number, onDirectLength?: (bytes: string) => void) {
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const activity = () => {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), plan.directStallTimeoutMs);
    };
    try {
        return await withRequestBudget(signal, timeoutMs, async (deadline) => {
            const attempt = AbortSignal.any([deadline, stall.signal]);
            activity();
            const response = await fetch(url, { credentials: "omit", mode: "cors", cache: "no-store", referrerPolicy: "no-referrer", redirect: onDirectLength ? "follow" : "error", signal: attempt });
            const length = response.headers.get("content-length");
            if (response.ok && length && !response.headers.has("content-encoding") && /^[1-9]\d{0,9}$/.test(length)) onDirectLength?.(length);
            activity();
            return await readImage(response, attempt, report, activity, false, () => clearTimeout(timer),
                plan.originalSize === "8K" ? LARGE_MAX_BYTES : IMAGE_MAX_BYTES);
        });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchRelayImage(path: string, signal: AbortSignal, report: ReportProgress, deadline: number, plan: DeliveryPlan, negotiationMs: number, bytes?: string): Promise<HostedImage | null> {
    const requestedAt = performance.now();
    const large = plan.originalSize === "8K";
    const sized = plan.originalSize === "4K" || plan.originalSize === "2K";
    const selected = await withRequestBudget(signal, negotiationMs, async (attempt) => {
        const response = await fetch(path, { cache: "no-store", signal: attempt, headers: {
            ...TIER_HEADERS,
            ...(bytes && sized ? { "X-Visionary-Image-Bytes": bytes } : {}),
            [RELAY_HEADER]: "1",
            [REMAINING_HEADER]: String(Math.floor(deadline - requestedAt)),
        } });
        if (response.status === 204) return null;
        return response.ok && isContentType(response, TICKET_TYPE) ? readDescriptor<RelayTicket>(response) : readImage(response, attempt, report);
    });
    if (!selected) return null;
    if ("blob" in selected) return selected;
    const { attemptSeconds, originReserveSeconds } = selected;
    if (!Number.isSafeInteger(attemptSeconds) || attemptSeconds < 5 || attemptSeconds > (large && selected.tier === "8k" ? 240 : 120)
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
            return await measureImageDelivery(destination === selected.backup ? "backup" : "relay", signal,
                () => fetchExternal(url, plan, signal, report, remaining));
        } catch (error) {
            signal.throwIfAborted();
            const status = error instanceof ImageResponseError ? error.status : 0;
            if (status === 413 && sized && !selected.tier && bytes !== "oversize") {
                // One upgrade only. The host checks the stored size and signs a fresh ticket.
                const left = deadline - performance.now() - originReserveSeconds * 1000;
                return left > 0 ? fetchRelayImage(path, signal, report, deadline, plan, Math.min(left, negotiationMs), "oversize") : null;
            }
            const transient = error instanceof TypeError || (error instanceof DOMException && error.name === "AbortError")
                || [502, 503, 504].includes(status);
            if (status !== 429 && !(selected.tier && transient)) break;
        }
    }
    return null;
}

export async function fetchHostedCanvasImage(path: string, parent?: AbortSignal, legacyTimeoutMs = 45_000, onProgress?: ReportProgress): Promise<HostedImage> {
    return measureImageDelivery("download", parent, () => downloadOriginal(path, parent, legacyTimeoutMs, onProgress));
}

async function downloadOriginal(path: string, parent: AbortSignal | undefined, legacyTimeoutMs: number, onProgress?: ReportProgress): Promise<HostedImage> {
    const report = createProgressReporter(onProgress);
    report({ phase: "connecting" });
    const startedAt = performance.now();
    const initial = await withRequestBudget(parent, PROXY_TIMEOUT_MS, async (signal, resetBudget) => {
        const response = await fetch(path, { headers: { ...TIER_HEADERS, [CANVAS_IMAGE_DELIVERY_HEADER]: "1" }, cache: "no-store", signal });
        // Only the authenticated host proxy can grant the Nano 3 large-original budget.
        if (response.ok && response.headers.get("X-Visionary-Canvas-Original") === "8K") {
            resetBudget(Math.max(1, LARGE_TIMEOUT_MS - (performance.now() - startedAt)));
            return readImage(response, signal, report, undefined, true, undefined, LARGE_MAX_BYTES);
        }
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
    const large = initial.originalSize === "8K";
    const downloadBudgetMs = initial.downloadBudgetSeconds * 1000 * (large ? 2 : 1);
    const deadline = performance.now() + downloadBudgetMs;
    const seconds = (value: number | null | undefined, max: number, fallback: number) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max ? value : fallback;
    const originReserveMs = seconds(initial.originReserveSeconds, 70, 8) * 1000;
    const plannedRelayMs = seconds(initial.relayAttemptSeconds, 120, 0) * 1000;
    const originTimeoutMs = large ? LARGE_TIMEOUT_MS : seconds(initial.originAttemptTimeoutMs, PROXY_TIMEOUT_MS, PROXY_TIMEOUT_MS);
    const plannedNegotiationMs = plannedRelayMs > 0 ? RELAY_NEGOTIATION_RESERVE_MS : 0;
    const directBudgetMs = Math.min(initial.directAttemptTimeoutMs, downloadBudgetMs - plannedRelayMs - plannedNegotiationMs - originReserveMs);
    return withRequestBudget(parent, downloadBudgetMs, async (signal) => {
        let bytes: string | undefined;
        const tryDirect = async (remaining: number) => {
            if (!source || remaining <= 0) return null;
            try {
                return await measureImageDelivery("direct", signal,
                    () => fetchExternal(source, initial, signal, report, remaining, (value) => { bytes = value; }));
            } catch {
                signal.throwIfAborted();
                report({ phase: "switching" });
                return null;
            }
        };
        if (!large) {
            const direct = await tryDirect(directBudgetMs);
            if (direct) return direct;
        }
        const relayNegotiationMs = Math.min(originTimeoutMs, deadline - performance.now() - plannedRelayMs - originReserveMs);
        try {
            if (initial.relayAttemptSeconds !== null && relayNegotiationMs > 0) {
                const result = await fetchRelayImage(path, signal, report, deadline, initial, relayNegotiationMs, bytes);
                if (result) return result;
            }
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ImageResponseError && (error.status === 401 || error.status === 403 || error.status === 410)) throw error;
        }
        if (large) {
            const direct = await tryDirect(Math.min(initial.directAttemptTimeoutMs * 2, deadline - performance.now() - originReserveMs));
            if (direct) return direct;
        }
        report({ phase: "switching" });
        return measureImageDelivery("origin", signal, () => withRequestBudget(signal, originTimeoutMs, async (attempt) => {
            const response = await fetch(path, { cache: "no-store", signal: attempt, headers: CANVAS_IMAGE_DELIVERY_VERSION_HEADERS });
            if (large && response.headers.get("X-Visionary-Canvas-Original") === "8K") {
                return readImage(response, attempt, report, undefined, true, undefined, LARGE_MAX_BYTES);
            }
            return readImage(response, attempt, report);
        }));
    });
}
