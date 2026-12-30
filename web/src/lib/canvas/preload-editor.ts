import { VISIONARY_HOSTED } from "@/constant/visionary-hosted";

let timer: number | undefined;
let started = false;

function cancel() {
    window.clearTimeout(timer);
    timer = undefined;
}

function schedule() {
    if (!VISIONARY_HOSTED || started || timer !== undefined || window.innerWidth < 900) return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (connection?.saveData || /2g|3g/.test(connection?.effectiveType ?? "")) return;
    timer = window.setTimeout(() => {
        timer = undefined;
        if (document.hidden) return;
        started = true;
        void import("@/pages/canvas/project").catch(() => { started = false; });
    }, 130);
}

export const editorIntent = { onMouseEnter: schedule, onMouseLeave: cancel, onFocus: schedule, onBlur: cancel };
