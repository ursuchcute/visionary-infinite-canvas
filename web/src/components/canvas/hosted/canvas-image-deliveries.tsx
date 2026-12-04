import { useParams } from "react-router-dom";
import { formatBytes } from "@/lib/image-utils";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { hostImageProgressKey, retryHostImageDelivery, useHostImageDeliveryStore } from "@/stores/canvas/use-host-image-delivery-store";

export function CanvasImageDeliveries() {
    const { id: projectId } = useParams();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const entries = useHostImageDeliveryStore((state) => state.entries);
    const pending = Object.values(entries).filter((entry) => entry.projectId === projectId);
    if (!pending.length) return null;
    return (
        <div className="absolute left-16 right-3 top-3 z-[70] max-h-32 overflow-auto text-xs sm:right-auto sm:max-w-md" style={{ color: theme.canvas.selectionStroke }} aria-live="polite">
            {pending.map((entry) => (
                <div key={entry.operationId} className="flex items-center gap-2 py-1">
                    <span>{entry.status === "receiving" ? "图片已生成，正在领取…" : entry.error || "图片已生成，领取暂未完成。"}</span>
                    <button
                        type="button"
                        disabled={entry.status === "receiving"}
                        className="shrink-0 rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50"
                        onClick={() => retryHostImageDelivery(entry.projectId, entry.operationId)}
                    >
                        重新领取原图
                    </button>
                </div>
            ))}
            <p className="py-1 opacity-70">领取不再扣分，可以继续生成其他图片。</p>
        </div>
    );
}

export function CanvasImageDeliveryOverlay({ nodeId, operationId, pending, theme }: { nodeId: string; operationId?: string; pending: boolean; theme: (typeof canvasThemes)[keyof typeof canvasThemes] }) {
    const { id: projectId = "" } = useParams();
    const key = hostImageProgressKey(projectId, nodeId);
    const progress = useHostImageDeliveryStore((state) => {
        const entry = state.progressByNode[key];
        return entry?.operationId === operationId ? entry : undefined;
    });
    if (!progress && !pending) return null;
    const labels = {
        connecting: "正在连接",
        downloading: "图片加载中",
        switching: "正在切换线路",
        decoding: "正在解码",
        saving: "正在保存到画布",
    } as const;
    const label = progress ? labels[progress.phase] : "等待领取原图";
    const percent = progress?.percent;
    const bytes = progress?.receivedBytes;
    return (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center" style={{ background: theme.node.fill }}>
            {progress?.previewUrl && <img className="absolute inset-0 h-full w-full object-contain" src={progress.previewUrl} alt="正在保存的生成图片" />}
            <div className={`relative flex flex-col items-center gap-2 px-2 text-center text-xs ${progress?.previewUrl ? "self-end rounded-t-md py-1.5" : ""}`}
                style={{ background: theme.node.fill, color: theme.node.activeStroke }}>
                <span role="status" aria-live="polite">{label}</span>
                {percent !== undefined ? (
                    <div className="flex items-center gap-2 font-medium tabular-nums">
                        <progress className="h-1.5 w-14 max-w-[45%] sm:w-20" style={{ accentColor: theme.node.activeStroke }} max={100} value={percent} aria-label="图片加载进度" />
                        <span>{percent}%</span>
                    </div>
                ) : (
                    <span className="font-medium tabular-nums">{bytes ? formatBytes(bytes) : "…"}</span>
                )}
            </div>
        </div>
    );
}
