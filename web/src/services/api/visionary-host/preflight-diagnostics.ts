export type ImagePreflightStage = 'admission' | 'reference_read' | 'reference_compress' | 'reference_ticket' | 'reference_upload' | 'local_persist';
export function preflightErrorCode(error: unknown) {
    const e = error as { name?: string; message?: string; status?: number } | null;
    if (e?.name === 'QuotaExceededError') return 'quota';
    if (['InvalidStateError', 'UnknownError', 'NotReadableError'].includes(e?.name || '')) return 'storage';
    if (e?.name === 'VisionaryHostAdmissionBlockedError') return 'admission_blocked';
    if (e?.name === 'VisionaryHostPreDispatchError') return 'security';
    if (e?.status && e.status >= 400 && e.status <= 599) return 'http';
    const message = e?.message || '';
    if (/参考图片已丢失/.test(message)) return 'reference_missing';
    if (/超过.*(?:MB|限制)|最多只能上传/.test(message)) return 'reference_too_large';
    if (/解码|有效图片|图片数据格式/.test(message)) return 'reference_invalid';
    if (/本地.*(?:存储|记录)|持久化/.test(message)) return 'storage';
    if (/压缩/.test(message)) return 'reference_compression';
    if (/Failed to fetch|NetworkError|参考图片读取失败|上传失败/.test(message)) return 'network';
    return 'unknown';
}

export function createImagePreflightDiagnostic(operationId: string, version: string, send: (event: object) => Promise<unknown>) {
    let stage: ImagePreflightStage = 'admission';
    const started = Date.now();
    return {
        stage: (value: ImagePreflightStage) => { stage = value; },
        fail: (error: unknown) => {
            if ((error as { name?: string })?.name === 'AbortError' || (error as { name?: string })?.name === 'VisionaryHostPreflightCancelledError') return;
            const status = (error as { status?: number })?.status;
            // Observability cannot replace the original exception or block recovery.
            try { void send({ operationId, version, stage, code: preflightErrorCode(error), elapsedMs: Math.min(3_600_000, Math.max(0, Date.now() - started)),
                ...(Number.isInteger(status) && status! >= 400 && status! <= 599 ? { httpStatus: status } : {}) }).catch(() => undefined); } catch { /* Best effort. */ }
        },
    };
}
