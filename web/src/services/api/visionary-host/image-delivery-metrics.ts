// Tab-local aggregates only. Never retain tickets, image URLs, operation IDs or user data.
type Stage = "download" | "direct" | "relay" | "backup" | "origin" | "save";
const totals = new Map<Stage, { ok: number; failed: number; elapsedMs: number }>();

export async function measureImageDelivery<T>(stage: Stage, signal: AbortSignal | undefined, run: () => Promise<T>) {
    const start = performance.now();
    let ok = false;
    try {
        const result = await run();
        ok = true;
        return result;
    } finally {
        if (!signal?.aborted) {
            const counters = totals.get(stage) ?? { ok: 0, failed: 0, elapsedMs: 0 };
            counters[ok ? "ok" : "failed"]++;
            counters.elapsedMs += performance.now() - start;
            totals.set(stage, counters);
        }
    }
}

export function getImageDeliveryStats() {
    return Array.from(totals, ([stage, {ok, failed, elapsedMs}]) => ({
        stage, ok, failed, successRate: ok / (ok + failed), meanMs: Math.round(elapsedMs / (ok + failed)),
    }));
}
