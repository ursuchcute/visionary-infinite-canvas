import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { localForageStorage } from "@/lib/localforage-storage";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import { getCanvasProjectCoverSource } from "@/lib/canvas/canvas-project-cover";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { VISIONARY_HOSTED } from "@/constant/visionary-hosted";
import { visionaryHostStorageKey } from "@/services/api/visionary-host/storage-namespace";

export type CanvasProject = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
};

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProject[];
    createProject: (title?: string) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    renameProject: (id: string, title: string) => void;
    deleteProjects: (ids: string[]) => void;
    replaceProjects: (projects: CanvasProject[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "backgroundMode" | "showImageInfo" | "viewport">>) => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const CANVAS_STORE_KEY = "infinite-canvas:canvas_store";
type PersistedCanvasState = Pick<CanvasStore, "projects">;
type QueuedCanvasPersist = {
    name: string;
    value: StorageValue<CanvasStore>;
};
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queuedPersistState: PersistedCanvasState | null = null;
let queuedPersistWrite: QueuedCanvasPersist | null = null;
let activePersistWrite: Promise<void> | null = null;
const projectCoverFingerprints = new Map<string, string | null>();

function startCanvasPersistWrite() {
    if (activePersistWrite) return activePersistWrite;
    const queued = queuedPersistWrite;
    if (!queued) return Promise.resolve();
    queuedPersistWrite = null;
    activePersistWrite = (async () => {
        try {
            await localForageStorage.setItem(visionaryHostStorageKey(queued.name), JSON.stringify(queued.value));
        } catch (error) {
            // Keep the newest unsaved snapshot available for the recovery loop.
            // A terminal Hosted operation must not be acknowledged until this
            // exact canvas snapshot is durably stored.
            if (!queuedPersistWrite) queuedPersistWrite = queued;
            throw error;
        } finally {
            activePersistWrite = null;
        }
    })();
    return activePersistWrite;
}

export async function flushCanvasStorePersistence() {
    while (true) {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        const write = activePersistWrite || (queuedPersistWrite ? startCanvasPersistWrite() : null);
        if (!write) return;
        await write;
    }
}

function refreshProjectCover(project: CanvasProject) {
    const source = getCanvasProjectCoverSource(project);
    const fingerprint = source?.fingerprint || null;
    if (projectCoverFingerprints.get(project.id) === fingerprint) return;
    projectCoverFingerprints.set(project.id, fingerprint);

    void (async () => {
        try {
            const { deleteCanvasProjectCovers, ensureCanvasProjectCover } = await import("@/services/canvas-project-cover");
            if (source) {
                await ensureCanvasProjectCover(source);
            } else {
                await deleteCanvasProjectCovers([project.id]);
            }
        } catch {
            // 缩略图是可丢弃缓存，失败时保留原图路径。
        }
    })();
}

function removeProjectCovers(projectIds: string[]) {
    projectIds.forEach((projectId) => projectCoverFingerprints.delete(projectId));
    void (async () => {
        try {
            const { deleteCanvasProjectCovers } = await import("@/services/canvas-project-cover");
            await deleteCanvasProjectCovers(projectIds);
        } catch {
            // 缓存清理失败不应阻止项目删除。
        }
    })();
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(visionaryHostStorageKey(name));
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<CanvasStore>;
        queuedPersistState = parsed.state as PersistedCanvasState;
        return parsed;
    },
    setItem: (name, value) => {
        const nextState = value.state as PersistedCanvasState;
        if (queuedPersistState && queuedPersistState.projects === nextState.projects) return;
        queuedPersistState = nextState;
        queuedPersistWrite = { name, value };
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            void startCanvasPersistWrite().catch(() => {
                // Recovery awaits flushCanvasStorePersistence and retains the
                // operation when durable storage is unavailable. Routine state
                // persistence remains best-effort, matching the prior behavior.
            });
        }, 400);
    },
    removeItem: (name) => localForageStorage.removeItem(visionaryHostStorageKey(name)),
};

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            projects: [],
            createProject: (title = "未命名画布") => {
                const now = new Date().toISOString();
                const id = nanoid();
                const project: CanvasProject = {
                    id,
                    title,
                    createdAt: now,
                    updatedAt: now,
                    nodes: [],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "dots",
                    showImageInfo: false,
                    viewport: initialViewport,
                };
                set((state) => ({ projects: [project, ...state.projects] }));
                return id;
            },
            importProject: (source) => {
                const now = new Date().toISOString();
                const project: CanvasProject = {
                    id: nanoid(),
                    title: source.title || "导入画布",
                    createdAt: source.createdAt || now,
                    updatedAt: now,
                    nodes: source.nodes || [],
                    connections: source.connections || [],
                    chatSessions: source.chatSessions || [],
                    activeChatId: source.activeChatId || null,
                    backgroundMode: source.backgroundMode === "blank" ? "blank" : "dots",
                    showImageInfo: source.showImageInfo || false,
                    viewport: source.viewport || initialViewport,
                };
                set((state) => ({ projects: [project, ...state.projects] }));
                refreshProjectCover(project);
                return project.id;
            },
            openProject: (id) => {
                const project = get().projects.find((item) => item.id === id);
                return project ? { ...project, backgroundMode: project.backgroundMode === "blank" ? "blank" : "dots" } : null;
            },
            renameProject: (id, title) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, title: title.trim() || project.title, updatedAt: new Date().toISOString() } : project)),
                })),
            deleteProjects: (ids) => {
                set((state) => {
                    const projects = state.projects.filter((project) => !ids.includes(project.id));
                    return { projects };
                });
                removeProjectCovers(ids);
            },
            replaceProjects: (projects) => {
                const nextIds = new Set(projects.map((project) => project.id));
                const removedIds = get()
                    .projects.map((project) => project.id)
                    .filter((id) => !nextIds.has(id));
                set({ projects });
                if (removedIds.length) removeProjectCovers(removedIds);
            },
            updateProject: (id, patch) => {
                let updatedProject: CanvasProject | null = null;
                set((state) => ({
                    projects: state.projects.map((project) => {
                        if (project.id !== id) return project;
                        updatedProject = { ...project, ...patch, updatedAt: new Date().toISOString() };
                        return updatedProject;
                    }),
                }));
                if ("nodes" in patch && updatedProject) refreshProjectCover(updatedProject);
            },
        }),
        {
            name: CANVAS_STORE_KEY,
            storage: canvasStorage,
            partialize: (state) =>
                ({
                    projects: state.projects,
                }) as StorageValue<CanvasStore>["state"],
            skipHydration: VISIONARY_HOSTED,
            // A newer snapshot must never become an empty writable store.
            ...(VISIONARY_HOSTED ? { migrate: () => { throw new Error("画布数据版本不兼容，请刷新页面。"); } } : {}),
            // Mark hosted hydration in the merge itself. A setState callback
            // here would schedule a write even on a failed or read-only load.
            merge: (persisted, current) => {
                if (!VISIONARY_HOSTED) return { ...current, ...(persisted as Partial<CanvasStore>) };
                const projects = persisted === undefined ? [] : (persisted as CanvasStore).projects;
                if (!Array.isArray(projects)) throw new Error("画布本地数据格式异常");
                return { ...current, projects, hydrated: true };
            },
            onRehydrateStorage: () => () => {
                if (!VISIONARY_HOSTED) useCanvasStore.setState({ hydrated: true });
            },
        },
    ),
);

export async function reloadCanvasStoreFromPersistence() {
    // A tab that has just acquired the global Hosted writer lease must treat
    // IndexedDB as authoritative. Never flush a queued snapshot captured
    // before the lease was acquired, because it may predate another tab's
    // completed edits.
    if (activePersistWrite) {
        try {
            await activePersistWrite;
        } catch {
            // The authoritative reload below replaces a failed local write.
        }
    }
    discardCanvasStorePersistenceQueue();
    await useCanvasStore.persist.rehydrate();
    if (VISIONARY_HOSTED && !useCanvasStore.persist.hasHydrated()) throw new Error("画布本地数据读取失败，已暂停编辑。");
}

export function discardCanvasStorePersistenceQueue() {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    queuedPersistWrite = null;
    queuedPersistState = null;
}
