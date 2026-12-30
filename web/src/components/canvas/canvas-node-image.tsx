import { memo, useLayoutEffect, useRef } from "react";
import { VISIONARY_HOSTED } from "@/constant/visionary-hosted";
import { withLargeImageDecode } from "@/services/large-image-decode";

// Keep the graph mounted. Only this display element changes source. The original
// URL remains owned by image-storage and is used for exports, edits and references.
const listeners = new WeakMap<Element, (visible: boolean) => void>();
let viewport: IntersectionObserver | undefined;
function observe(image: HTMLImageElement, notify: (visible: boolean) => void) {
    viewport ??= new IntersectionObserver(entries => {
        for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
    }, { rootMargin: "128px" });
    listeners.set(image, notify);
    viewport.observe(image);
    return () => {
        viewport?.unobserve(image);
        listeners.delete(image);
    };
}

// Cap both encoded data and decoded surfaces (40 × 256² × 4 ≤ 10 MiB).
const thumbnails = new Map<HTMLImageElement, { url: string; size: number }>();
let encoded = 0;
function release(image: HTMLImageElement) {
    const item = thumbnails.get(image);
    if (!item) return;
    thumbnails.delete(image);
    encoded -= item.size;
    if (image.getAttribute("src") === item.url) {
        image.removeAttribute("src");
        image.style.visibility = "hidden";
    }
    URL.revokeObjectURL(item.url);
}

function cache(image: HTMLImageElement, blob: Blob) {
    release(image);
    thumbnails.set(image, { url: URL.createObjectURL(blob), size: blob.size });
    encoded += blob.size;
    while (thumbnails.size > 40 || encoded > 4 * 1024 * 1024) {
        const oldest = thumbnails.keys().next().value;
        if (!oldest) break;
        release(oldest);
    }
}

// Only downsample an already displayed original, never load an offscreen
// original to make a thumbnail. Limit idle work to one image per callback.
const pending = new Set<() => void>();
let scheduled = false;
function schedule() {
    if (scheduled || !pending.size) return;
    scheduled = true;
    const next = () => {
        scheduled = false;
        const job = pending.values().next().value;
        if (job) {
            pending.delete(job);
            job();
        }
        schedule();
    };
    if (typeof requestIdleCallback === "function") requestIdleCallback(next);
    else setTimeout(next, 100);
}

function manage(image: HTMLImageElement, src: string, large: boolean) {
    let active: AbortController | undefined;
    let disposed = false;
    let encoding = false;
    const thumbnail = () => {
        if (!active || !image.complete || image.currentSrc !== src || !image.naturalWidth) return;
        const scale = 256 / Math.max(image.naturalWidth, image.naturalHeight);
        if (scale >= 1) return;
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        try {
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            encoding = true;
            canvas.toBlob(blob => {
                encoding = false;
                if (disposed || !blob) return;
                cache(image, blob);
                if (!active) showPreview();
            }, "image/webp", 0.76);
        } catch {
            encoding = false; // A missing preview must never affect the original.
        } finally {
            canvas.width = canvas.height = 0;
        }
    };
    const loaded = () => {
        if (!active || encoding || thumbnails.has(image) || image.currentSrc !== src) return;
        pending.add(thumbnail);
        schedule();
    };
    function showPreview() {
        const item = thumbnails.get(image);
        if (item) {
            thumbnails.delete(image);
            thumbnails.set(image, item);
            image.src = item.url;
            image.style.visibility = "";
        } else {
            image.removeAttribute("src");
            image.style.visibility = "hidden";
        }
    }
    image.style.visibility = "hidden";
    image.addEventListener("load", loaded);
    const stop = observe(image, visible => {
        if (visible === Boolean(active)) return;
        if (!visible) {
            active?.abort();
            active = undefined;
            pending.delete(thumbnail);
            showPreview();
            return;
        }
        active = new AbortController();
        const show = () => {
            image.src = src;
            image.style.visibility = "";
        };
        if (!large) return show();
        void withLargeImageDecode(active.signal, async () => {
            show();
            await image.decode();
        }, true).catch(() => {
            // Leaving the viewport cancels pending work. Native image loading
            // remains available even if explicit decode() is unsupported.
        });
    });
    return () => {
        disposed = true;
        stop();
        active?.abort();
        pending.delete(thumbnail);
        image.removeEventListener("load", loaded);
        release(image);
        image.removeAttribute("src");
        image.style.visibility = "";
    };
}

type Props = { src: string; alt: string; large: boolean; freeResize?: boolean };
export const CanvasNodeImage = memo(function CanvasNodeImage({ src, alt, large, freeResize }: Props) {
    const ref = useRef<HTMLImageElement>(null);
    const managed = VISIONARY_HOSTED && src.startsWith("blob:") && typeof IntersectionObserver !== "undefined";
    useLayoutEffect(() => {
        if (managed && ref.current) return manage(ref.current, src, large);
    }, [managed, src, large]);
    return <img
        ref={ref}
        src={managed ? undefined : src}
        decoding={managed ? "async" : undefined}
        alt={alt}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        className={`pointer-events-none block h-full w-full select-none ${freeResize ? "object-fill" : "object-contain"}`}
    />;
});
