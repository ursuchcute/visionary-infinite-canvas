import type { canvasThemes } from "@/lib/canvas-theme";

type CanvasTheme = (typeof canvasThemes)[keyof typeof canvasThemes];

export function parameterPanelStyle(theme: CanvasTheme) {
    return {
        background: theme.toolbar.panel,
        border: `1px solid ${theme.toolbar.border}`,
        borderRadius: 16,
        boxShadow: "0 18px 54px rgba(0, 0, 0, 0.28)",
        padding: 12,
        color: theme.node.text,
    };
}

export function parameterOptionStyle(theme: CanvasTheme, active: boolean) {
    return {
        background: active ? theme.node.text : theme.node.fill,
        color: active ? theme.node.panel : theme.node.text,
        boxShadow: active ? "none" : `inset 0 0 0 1px ${theme.node.stroke}`,
    };
}
