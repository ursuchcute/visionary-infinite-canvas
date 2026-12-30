// One 8192 × 8192 RGBA surface can use 256 MiB. Only gate full-size
// decodes, never downloads, IDB writes, or smaller images.
const deliveries = new Set<() => void>();
const displays = new Set<() => void>();
let busy = false;

export async function withLargeImageDecode<T>(signal: AbortSignal, decode: () => Promise<T>, display = false): Promise<T> {
    signal.throwIfAborted();
    if (busy) {
        // Keep viewport restoration from consuming a download's timeout.
        const waiting = display ? displays : deliveries;
        await new Promise<void>((resolve, reject) => {
            const cancel = () => {
                waiting.delete(resume);
                reject(signal.reason);
            };
            const resume = () => {
                waiting.delete(resume);
                signal.removeEventListener("abort", cancel);
                resolve();
            };
            waiting.add(resume);
            signal.addEventListener("abort", cancel, { once: true });
        });
    }
    busy = true;
    // Changing src normally rejects decode(). Don't strand the queue if a
    // browser never settles it after a node is removed or a request times out.
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        signal.throwIfAborted();
        return await Promise.race([decode(), cancelled]);
    } finally {
        signal.removeEventListener("abort", abort);
        const next = deliveries.values().next().value ?? displays.values().next().value;
        if (next) next();
        else busy = false;
    }
}
