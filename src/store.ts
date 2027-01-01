import type { Checkin, CustomFilter, Priority, Project, Settings, Task, TaskStatus } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import { Persistence, type SaveResult, type StorageHost } from "./storage";
import { toDateStr } from "./domain/date";
import { toggleDone } from "./domain/tasks";
import { expandOccurrences } from "./domain/repeat";
import { categoryColor } from "./domain/projects";
import { displayTitleFromMarkup } from "./domain/title";
import { isTaskDialogCloseGuard } from "./ui/dialogCloseGuard";
import { deletedToRecord, mergeVersionedRecords } from "./domain/merge";

const TASKS_FILE = "tasks.json";
const EMPTY_CHILDREN: Task[] = [];
const PROJECTS_FILE = "projects.json";
const SETTINGS_FILE = "settings.json";
const CHECKINS_FILE = "checkins.json";
const WRITE_SETTLE_MS = 15;
const MAX_SAVE_CONFLICT_RETRIES = 5;

function waitFor(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export interface NewTaskInput {
    title: string;
    startDate?: string | null;
    startTime?: string | null;
    endDate?: string | null;
    endTime?: string | null;
    reminderOffset?: number;
    projectId?: string | null;
    priority?: Task["priority"];
    status?: Task["status"];
    pinned?: boolean;
    note?: string;
    blockId?: string | null;
    docId?: string | null;
    parentId?: string | null;
    repeat?: Task["repeat"];
    someday?: boolean;
    anytime?: boolean;
}

function uid(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }
}

function normalizeTasks(raw: any): Task[] {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.tasks) ? raw.tasks : null;
    if (!list) throw new Error("invalid tasks data");
    return list
        .filter((t: any) => t && typeof t.id === "string" && typeof t.title === "string")
        .map((t: any) => ({
            ...t,
            title: displayTitleFromMarkup(t.title),
            note: t.note || "",
            instances: t.instances && typeof t.instances === "object" ? t.instances : {},
            extraOccurrences: Array.isArray(t.extraOccurrences) ? t.extraOccurrences.filter((d: any) => typeof d === "string") : [],
            pinned: !!t.pinned,
            someday: !!t.someday,
            anytime: !!t.anytime,
            notified: t.notified && typeof t.notified === "object" ? t.notified : {},
            repeat: t.repeat || null,
            projectId: t.projectId || null,
            blockId: t.blockId || null,
            docId: t.docId || null,
            parentId: t.parentId || null,
            startDate: t.startDate || null,
            startTime: t.startTime || null,
            endDate: t.endDate || null,
            endTime: t.endTime || null,
            reminderOffset: typeof t.reminderOffset === "number" && t.reminderOffset >= 0 ? t.reminderOffset : 0,
            completedAt: typeof t.completedAt === "number" ? t.completedAt : null,
            pomodoroCount: typeof t.pomodoroCount === "number" ? t.pomodoroCount : 0,
            pomodoroMinutes: typeof t.pomodoroMinutes === "number" ? t.pomodoroMinutes : 0,
            pomodoroHistory: t.pomodoroHistory && typeof t.pomodoroHistory === "object" ? t.pomodoroHistory : {},
            createdAt: t.createdAt || Date.now(),
            updatedAt: t.updatedAt || t.createdAt || Date.now(),
            sort: typeof t.sort === "number" ? t.sort : 0,
            status: ["doing", "done", "abandoned"].includes(t.status) ? t.status : "todo",
            priority: ["low", "medium", "high"].includes(t.priority) ? t.priority : "none",
        }));
}

function normalizeProjects(raw: any): Project[] {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.projects) ? raw.projects : null;
    if (!list) throw new Error("invalid projects data");
    return list
        .filter((p: any) => p && typeof p.id === "string" && typeof p.name === "string")
        .map((p: any) => ({
            ...p,
            color: p.color || "#3b82f6",
            note: p.note || "",
            category: typeof p.category === "string" ? p.category : "",
            status: ["auto", "active", "paused", "done"].includes(p.status) ? p.status : "auto",
            emoji: typeof p.emoji === "string" ? p.emoji : "",
            docId: p.docId || null,
            startDate: p.startDate || null,
            endDate: p.endDate || null,
            archived: !!p.archived,
            sort: typeof p.sort === "number" ? p.sort : 0,
            createdAt: p.createdAt || Date.now(),
            updatedAt: p.updatedAt || Date.now(),
        }));
}

function normalizeCheckins(raw: any): Checkin[] {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.checkins) ? raw.checkins : null;
    if (!list) throw new Error("invalid checkins data");
    return list
        .filter((c: any) => c && typeof c.id === "string" && typeof c.title === "string")
        .map((c: any) => ({
            ...c,
            note: c.note || "",
            color: c.color || "#20b084",
            blockId: c.blockId || null,
            docId: c.docId || null,
            target: typeof c.target === "number" && c.target > 0 ? Math.floor(c.target) : 1,
            unit: typeof c.unit === "string" && c.unit.trim() ? c.unit.trim() : "次",
            frequency: ["daily", "weekly", "monthly"].includes(c.frequency) ? c.frequency : "daily",
            interval: typeof c.interval === "number" && c.interval > 0 ? Math.floor(c.interval) : 1,
            startDate: c.startDate || null,
            endDate: c.endDate || null,
            records: normalizeCheckinRecords(c.records),
            archived: !!c.archived,
            sort: typeof c.sort === "number" ? c.sort : 0,
            createdAt: c.createdAt || Date.now(),
            updatedAt: c.updatedAt || c.createdAt || Date.now(),
        }));
}

function normalizeCheckinRecords(raw: any): Record<string, import("./types").CheckinRecord> {
    const out: Record<string, import("./types").CheckinRecord> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [date, value] of Object.entries(raw)) {
        if (typeof value === "number") {
            out[date] = { at: value, count: 1, target: 1, success: true, mood: null, events: [{ at: value }], logBlockId: null };
        } else if (value && typeof value === "object") {
            const v = value as any;
            const target = typeof v.target === "number" && v.target > 0 ? v.target : 1;
            const count = typeof v.count === "number" && v.count > 0 ? v.count : 1;
            const mood = typeof v.mood === "number" && v.mood >= 1 && v.mood <= 5 ? v.mood : null;
            const events = Array.isArray(v.events) && v.events.length
                ? v.events.filter((e: any) => e && typeof e.at === "number").map((e: any) => ({
                    at: e.at,
                    mood: typeof e.mood === "number" && e.mood >= 1 && e.mood <= 5 ? e.mood : null,
                }))
                : Array.from({ length: count }, (_, i) => ({ at: typeof v.at === "number" ? v.at : Date.now(), mood: i === count - 1 ? mood : null }));
            out[date] = {
                at: typeof v.at === "number" ? v.at : Date.now(),
                count,
                target,
                success: typeof v.success === "boolean" ? v.success : count >= target,
                mood,
                events,
                logBlockId: v.logBlockId || null,
            };
        }
    }
    return out;
}

function normalizeCustomFilters(raw: any): CustomFilter[] {
    if (!Array.isArray(raw)) return [];
    const priorities: Priority[] = ["none", "low", "medium", "high"];
    const dates = ["any", "today", "upcoming", "overdue", "nodate"];
    return raw
        .filter((f: any) => f && typeof f.id === "string" && typeof f.name === "string" && f.name.trim())
        .map((f: any) => ({
            id: f.id,
            name: f.name.trim().slice(0, 40),
            categories: (Array.isArray(f.categories)
                ? [...new Set(f.categories.filter((c: any) => typeof c === "string" && c.trim()).map((c: string) => c.trim()))]
                : []) as string[],
            projectIds: (Array.isArray(f.projectIds)
                ? [...new Set(f.projectIds.filter((id: any) => typeof id === "string" && id))]
                : []) as string[],
            priorities: Array.isArray(f.priorities)
                ? [...new Set(f.priorities.filter((p: any) => priorities.includes(p)))] as Priority[]
                : [],
            statuses: (Array.isArray(f.statuses)
                ? [...new Set(f.statuses.filter((s: any) => ["todo", "doing", "done", "abandoned"].includes(s)))]
                : []) as TaskStatus[],
            date: dates.includes(f.date) ? f.date : "any",
        }));
}

function normalizeSettings(raw: any): Settings {
    const base = { ...DEFAULT_SETTINGS };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid settings data");
    return {
        ...base,
        ...raw,
        version: 1,
        dayStartTime: /^\d{2}:\d{2}$/.test(raw.dayStartTime) ? raw.dayStartTime : base.dayStartTime,
        defaultReminderTime: /^\d{2}:\d{2}$/.test(raw.defaultReminderTime)
            ? raw.defaultReminderTime
            : base.defaultReminderTime,
        weekStart: raw.weekStart === 0 ? 0 : 1,
        dateHeadingLevel: [1, 2, 3, 4, 5, 6].includes(raw.dateHeadingLevel) ? raw.dateHeadingLevel : 3,
        checkinEnabled: raw.checkinEnabled !== false,
        categories: Array.isArray(raw.categories)
            ? raw.categories
                .filter((c: any) => c && typeof c.name === "string" && c.name.trim())
                .map((c: any, i: number) => ({
                    name: c.name.trim(),
                    color: typeof c.color === "string" && c.color ? c.color : "#94a3b8",
                    emoji: typeof c.emoji === "string" ? c.emoji : "🏷️",
                    sort: typeof c.sort === "number" ? c.sort : i + 1,
                }))
            : [],
        customFilters: normalizeCustomFilters(raw.customFilters),

        autoTaskFromList: raw.autoTaskFromList !== false,
        autoTaskHeadingLevel: ["h5", "h6", "both"].includes(raw.autoTaskHeadingLevel)
            ? raw.autoTaskHeadingLevel
            : "off",
        mankeepEnabled: raw.mankeepEnabled !== false,
        mankeepCalendar: raw.mankeepCalendar !== false,
        mankeepKanban: raw.mankeepKanban === true,
        mankeepTable: raw.mankeepTable === true,
        mankeepGantt: raw.mankeepGantt === true,
        calendarColorMode: raw.calendarColorMode === "vivid" ? "vivid" : "muted",
        privacyMode: !!raw.privacyMode,
    };
}

export class Store {
    tasks: Task[] = [];
    projects: Project[] = [];
    /** parentId → 子任务列表；列表渲染和完成状态计算只读这个索引 */
    private childrenByParent = new Map<string, Task[]>();
    private taskById = new Map<string, Task>();
    private projectById = new Map<string, Project>();
    private checkinById = new Map<string, Checkin>();
    checkins: Checkin[] = [];
    settings: Settings = { ...DEFAULT_SETTINGS };

    private persistence: Persistence;
    private listeners = new Set<() => void>();
    private saveTimer: number | null = null;
    private dirty = { tasks: false, projects: false, checkins: false, settings: false };
    /** 每次 markDirty 递增；保存完成时据此判断保存期间是否又有新修改 */
    private dirtyVersion = { tasks: 0, projects: 0, checkins: 0, settings: 0 };
    /** 正在写入磁盘的类别：写入期间它们的内容还没有被其他前端看到，重载时需要保留本地改动 */
    private saving = { tasks: false, projects: false, checkins: false, settings: false };
    /** 持久删除标记：即使对应保存已成功也要保留，防止旧窗口或旧设备把记录重新带回来 */
    private tombstones = {
        tasks: new Map<string, number>(),
        projects: new Map<string, number>(),
        checkins: new Map<string, number>(),
    };
    private revisions = { tasks: 0, projects: 0, checkins: 0, settings: 0 };
    /** replace 导入/恢复期间，本窗口内容必须整份覆盖远端，不能把远端旧记录合并回来 */
    private forceReplace = { tasks: false, projects: false, checkins: false };
    private flushPromise: Promise<void> | null = null;
    private flushAgain = false;
    private disposed = false;
    private retryTimer: number | null = null;
    private retryDelay: number;
    private readonly retryBaseMs: number;
    private readonly retryMaxMs: number;
    private saveError: string | null = null;
    private saveErrorListeners = new Set<(error: string | null) => void>();

    constructor(host: StorageHost, options: { retryBaseMs?: number; retryMaxMs?: number } = {}) {
        this.persistence = new Persistence(host);
        this.retryBaseMs = Math.max(1, options.retryBaseMs ?? 1000);
        this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 30_000);
        this.retryDelay = this.retryBaseMs;
    }

    async load(): Promise<void> {
        const [tasks, projects, checkins, settings] = await Promise.all([
            this.persistence.loadCollection<Task>(TASKS_FILE, "tasks", normalizeTasks),
            this.persistence.loadCollection<Project>(PROJECTS_FILE, "projects", normalizeProjects),
            this.persistence.loadCollection<Checkin>(CHECKINS_FILE, "checkins", normalizeCheckins),
            this.persistence.loadSettings<Settings>(SETTINGS_FILE, normalizeSettings),
        ]);
        const failures: string[] = [];
        if (tasks.status === "error") failures.push(`${TASKS_FILE}: ${tasks.error}`);
        if (projects.status === "error") failures.push(`${PROJECTS_FILE}: ${projects.error}`);
        if (checkins.status === "error") failures.push(`${CHECKINS_FILE}: ${checkins.error}`);
        if (settings.status === "error") failures.push(`${SETTINGS_FILE}: ${settings.error}`);
        if (failures.length) {
            // 读取失败必须中止加载：否则空数组会在下一次保存时覆盖磁盘上的真实数据
            throw new Error(`load plugin data failed: ${failures.join("; ")}`);
        }
        this.tasks = tasks.status === "ok" ? tasks.data.items : [];
        this.revisions.tasks = tasks.status === "ok" ? tasks.data.revision : 0;
        this.tombstones.tasks = tasks.status === "ok" ? new Map(Object.entries(tasks.data.deleted)) : new Map();
        this.rebuildChildrenIndex();
        this.projects = projects.status === "ok" ? projects.data.items.sort((a, b) => a.sort - b.sort) : [];
        this.revisions.projects = projects.status === "ok" ? projects.data.revision : 0;
        this.tombstones.projects = projects.status === "ok" ? new Map(Object.entries(projects.data.deleted)) : new Map();
        this.checkins = checkins.status === "ok" ? checkins.data.items.sort((a, b) => a.sort - b.sort) : [];
        this.revisions.checkins = checkins.status === "ok" ? checkins.data.revision : 0;
        this.tombstones.checkins = checkins.status === "ok" ? new Map(Object.entries(checkins.data.deleted)) : new Map();
        this.settings = settings.status === "ok" ? settings.data.value : { ...DEFAULT_SETTINGS };
        this.revisions.settings = settings.status === "ok" ? settings.data.revision : 0;
        this.rebuildLookupIndexes();
        this.pruneNotified();
    }

    /**
     * 其他前端实例（例如网页版）或跨设备同步写入了插件数据后，用磁盘内容替换当前 Store。
     * 只读不写：没有待保存改动时不会因为重载产生新的 saveData；有待保存改动时按记录合并，
     * 保留本地新增/修改/删除，避免通知到来时正好丢失用户刚做的操作。
     */
    async reloadFromStorage(): Promise<boolean> {
        const [tasks, projects, checkins, settings] = await Promise.all([
            this.persistence.reloadCollection<Task>(TASKS_FILE, "tasks", normalizeTasks),
            this.persistence.reloadCollection<Project>(PROJECTS_FILE, "projects", normalizeProjects),
            this.persistence.reloadCollection<Checkin>(CHECKINS_FILE, "checkins", normalizeCheckins),
            this.persistence.reloadSettings<Settings>(SETTINGS_FILE, normalizeSettings),
        ]);
        let changed = false;
        if (tasks.status === "ok") {
            const remote = tasks.data;
            if (this.forceReplace.tasks) {
                this.revisions.tasks = Math.max(this.revisions.tasks, remote.revision);
                this.markDirty("tasks");
            } else {
                // 始终合并而不是直接替换：即使某个窗口的一次保存被覆盖，本窗口仍保留自己刚写的记录，
                // 下一次合并会把它恢复并再次落盘；远端删除由持久 tombstone 压过本地的旧副本。
                const merged = this.mergeCollection(this.tasks, this.tombstones.tasks, remote.items, remote.deleted);
                const localDiffers = JSON.stringify(merged.items) !== JSON.stringify(remote.items)
                    || !this.sameDeleted(merged.deleted, remote.deleted);
                this.applyCollectionState("tasks", merged.items, merged.deleted);
                this.revisions.tasks = Math.max(this.revisions.tasks, remote.revision);
                if (localDiffers) this.markDirty("tasks");
            }
            changed = true;
        } else if (tasks.status === "error") {
            console.warn("[stm] reload tasks failed:", tasks.error);
        }
        if (projects.status === "ok") {
            const remote = projects.data;
            if (this.forceReplace.projects) {
                this.revisions.projects = Math.max(this.revisions.projects, remote.revision);
                this.markDirty("projects");
            } else {
                const merged = this.mergeCollection(this.projects, this.tombstones.projects, remote.items, remote.deleted);
                const localDiffers = JSON.stringify(merged.items) !== JSON.stringify(remote.items)
                    || !this.sameDeleted(merged.deleted, remote.deleted);
                this.applyCollectionState("projects", merged.items, merged.deleted);
                this.revisions.projects = Math.max(this.revisions.projects, remote.revision);
                if (localDiffers) this.markDirty("projects");
            }
            changed = true;
        } else if (projects.status === "error") {
            console.warn("[stm] reload projects failed:", projects.error);
        }
        if (checkins.status === "ok") {
            const remote = checkins.data;
            if (this.forceReplace.checkins) {
                this.revisions.checkins = Math.max(this.revisions.checkins, remote.revision);
                this.markDirty("checkins");
            } else {
                const merged = this.mergeCollection(this.checkins, this.tombstones.checkins, remote.items, remote.deleted);
                const localDiffers = JSON.stringify(merged.items) !== JSON.stringify(remote.items)
                    || !this.sameDeleted(merged.deleted, remote.deleted);
                this.applyCollectionState("checkins", merged.items, merged.deleted);
                this.revisions.checkins = Math.max(this.revisions.checkins, remote.revision);
                if (localDiffers) this.markDirty("checkins");
            }
            changed = true;
        } else if (checkins.status === "error") {
            console.warn("[stm] reload checkins failed:", checkins.error);
        }
        if (settings.status === "ok") {
            // 设置是单个对象，无法按记录合并；本地有未保存修改时以本地为准，否则接受磁盘版本
            if (this.dirty.settings || this.saving.settings) this.markDirty("settings");
            else {
                this.settings = settings.data.value;
                this.revisions.settings = settings.data.revision;
            }
            changed = true;
        } else if (settings.status === "error") {
            console.warn("[stm] reload settings failed:", settings.error);
        }
        return changed;
    }

    private sameDeleted(local: Map<string, number>, remote: Record<string, number>): boolean {
        const left = [...local.entries()].sort(([a], [b]) => a.localeCompare(b));
        const right = Object.entries(remote).sort(([a], [b]) => a.localeCompare(b));
        return JSON.stringify(left) === JSON.stringify(right);
    }

    /**
     * 按记录做确定性合并：比较 updatedAt，时间相同时用序列化内容打破平局；
     * 删除标记与记录冲突时删除优先（时间相同也视为删除生效），保证多个窗口最终得到相同结果。
     */
    private mergeCollection<T extends { id: string; updatedAt?: number }>(
        localItems: T[],
        localDeleted: Map<string, number>,
        remoteItems: T[],
        remoteDeleted: Record<string, number>,
    ): { items: T[]; deleted: Map<string, number> } {
        return mergeVersionedRecords(localItems, localDeleted, remoteItems, remoteDeleted);
    }

    onChange(fn: () => void): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit(): void {
        for (const fn of this.listeners) {
            try {
                fn();
            } catch (err) {
                console.error("[stm] listener error", err);
            }
        }
    }

    /** 保存错误变化通知；error 为 null 表示已恢复成功 */
    onSaveError(listener: (error: string | null) => void): () => void {
        this.saveErrorListeners.add(listener);
        return () => this.saveErrorListeners.delete(listener);
    }

    get lastSaveError(): string | null {
        return this.saveError;
    }

    get pendingChanges(): boolean {
        return this.dirty.tasks || this.dirty.projects || this.dirty.checkins || this.dirty.settings;
    }

    private setSaveError(error: string | null): void {
        if (this.saveError === error) return;
        this.saveError = error;
        for (const listener of this.saveErrorListeners) {
            try {
                listener(error);
            } catch (err) {
                console.error("[stm] save error listener failed", err);
            }
        }
    }

    getProject(id: string | null): Project | undefined {
        return id ? this.projectById.get(id) : undefined;
    }

    getTask(id: string): Task | undefined {
        return this.taskById.get(id);
    }

    /** 子任务索引：取代每次渲染时全量扫描 tasks */
    getChildren(parentId: string): Task[] {
        return this.childrenByParent.get(parentId) || EMPTY_CHILDREN;
    }

    private rebuildChildrenIndex(): void {
        const map = new Map<string, Task[]>();
        for (const task of this.tasks) {
            if (!task.parentId) continue;
            const list = map.get(task.parentId);
            if (list) list.push(task);
            else map.set(task.parentId, [task]);
        }
        this.childrenByParent = map;
    }

    private rebuildLookupIndexes(): void {
        this.taskById = new Map(this.tasks.map(task => [task.id, task]));
        this.projectById = new Map(this.projects.map(project => [project.id, project]));
        this.checkinById = new Map(this.checkins.map(checkin => [checkin.id, checkin]));
    }

    private addToChildrenIndex(task: Task): void {
        if (!task.parentId) return;
        const list = this.childrenByParent.get(task.parentId);
        if (list) list.push(task);
        else this.childrenByParent.set(task.parentId, [task]);
    }

    private removeFromChildrenIndex(task: Task): void {
        if (!task.parentId) return;
        const list = this.childrenByParent.get(task.parentId);
        if (!list) return;
        const idx = list.findIndex(t => t.id === task.id);
        if (idx >= 0) list.splice(idx, 1);
        if (!list.length) this.childrenByParent.delete(task.parentId);
    }

    private replaceTaskInChildrenIndex(previous: Task, next: Task): void {
        if ((previous.parentId || "") !== (next.parentId || "")) {
            this.removeFromChildrenIndex(previous);
            this.addToChildrenIndex(next);
            return;
        }
        if (!next.parentId) return;
        const list = this.childrenByParent.get(next.parentId);
        if (!list) {
            this.addToChildrenIndex(next);
            return;
        }
        const idx = list.findIndex(t => t.id === next.id);
        if (idx >= 0) list[idx] = next;
        else list.push(next);
    }

    getCheckin(id: string): Checkin | undefined {
        return this.checkinById.get(id);
    }

    createCheckin(input: { title: string; note?: string; blockId?: string | null; docId?: string | null; target?: number; unit?: string; frequency?: Checkin["frequency"]; interval?: number; startDate?: string | null; endDate?: string | null; color?: string }): Checkin {
        const now = Date.now();
        const maxSort = this.checkins.reduce((m, c) => Math.max(m, c.sort || 0), 0);
        const checkin: Checkin = {
            id: uid(),
            title: input.title.trim() || "未命名打卡",
            note: input.note || "",
            color: input.color || ["#20b084", "#4C7EF3", "#E08A45", "#7C5CF3", "#E2604A", "#2AA198"][this.checkins.length % 6],
            blockId: input.blockId || null,
            docId: input.docId || null,
            target: input.target && input.target > 0 ? input.target : 1,
            unit: input.unit?.trim() || "次",
            frequency: input.frequency || "daily",
            interval: input.interval && input.interval > 0 ? input.interval : 1,
            startDate: input.startDate || null,
            endDate: input.endDate || null,
            records: {},
            archived: false,
            sort: maxSort + 1,
            createdAt: now,
            updatedAt: now,
        };
        this.checkins.push(checkin);
        this.checkinById.set(checkin.id, checkin);
        this.markDirty("checkins");
        this.emit();
        return checkin;
    }

    updateCheckin(id: string, patch: Partial<Checkin>): Checkin | undefined {
        const idx = this.checkins.findIndex(c => c.id === id);
        if (idx < 0) return undefined;
        const next = { ...this.checkins[idx], ...patch, id, updatedAt: Date.now() };
        this.checkins[idx] = next;
        this.checkinById.set(id, next);
        this.markDirty("checkins");
        this.emit();
        return next;
    }

    clearCheckin(id: string, date: string): Checkin | undefined {
        const checkin = this.getCheckin(id);
        if (!checkin) return undefined;
        const records = { ...checkin.records };
        delete records[date];
        return this.updateCheckin(id, { records });
    }

    deleteCheckin(id: string): void {
        this.tombstones.checkins.set(id, Date.now());
        this.checkins = this.checkins.filter(c => c.id !== id);
        this.checkinById.delete(id);
        this.markDirty("checkins");
        this.emit();
    }

    toggleCheckin(id: string, date: string): Checkin | undefined {
        const checkin = this.getCheckin(id);
        if (!checkin) return undefined;
        const records = { ...checkin.records };
        const target = Math.max(1, checkin.target || 1);
        const current = records[date];
        const now = Date.now();
        if (!current) {
            records[date] = { at: now, count: 1, target, success: true, events: [{ at: now, mood: null }] };
        } else {
            const count = (current.count || 0) + 1;
            const events = [...(current.events || []), { at: now, mood: null }];
            records[date] = { ...current, count, target, at: now, success: true, events };
        }
        return this.updateCheckin(id, { records });
    }

    createTask(input: NewTaskInput): Task {
        const now = Date.now();
        const maxSort = this.tasks.reduce((m, t) => Math.max(m, t.sort || 0), 0);
        const task: Task = {
            id: uid(),
            title: input.title.trim() || "未命名事项",
            note: input.note || "",
            projectId: input.projectId || null,
            status: input.status || "todo",
            priority: input.priority || "none",
            pinned: !!input.pinned,
            startDate: input.startDate || null,
            startTime: input.startTime || null,
            endDate: input.endDate || null,
            endTime: input.endTime || null,
            reminderOffset: typeof input.reminderOffset === "number" && input.reminderOffset >= 0 ? input.reminderOffset : 0,
            blockId: input.blockId || null,
            docId: input.docId || null,
            parentId: input.parentId || null,
            subtaskListId: null,
            sort: maxSort + 1,
            repeat: input.repeat || null,
            completedAt: null,
            pomodoroCount: 0,
            pomodoroMinutes: 0,
            pomodoroHistory: {},
            instances: {},
            extraOccurrences: [],
            someday: !!input.someday,
            anytime: !!input.anytime,
            notified: {},
            createdAt: now,
            updatedAt: now,
        };
        this.tasks.push(task);
        this.addToChildrenIndex(task);
        this.taskById.set(task.id, task);
        this.markDirty("tasks");
        this.emit();
        return task;
    }

    updateTask(id: string, patch: Partial<Task>): Task | undefined {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const previous = this.tasks[idx];
        const next = { ...previous, ...patch, id, updatedAt: Date.now() };
        this.tasks[idx] = next;
        this.replaceTaskInChildrenIndex(previous, next);
        this.taskById.set(id, next);
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    deleteTask(id: string): Task | undefined {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const [removed] = this.tasks.splice(idx, 1);
        this.removeFromChildrenIndex(removed);
        this.taskById.delete(id);
        this.tombstones.tasks.set(id, Date.now());
        this.markDirty("tasks");
        this.emit();
        return removed;
    }

    /** 只更新某次 occurrence 的标题/备注/时间，不改变重复系列本身 */
    updateOccurrence(id: string, date: string, patch: Partial<Pick<Task, "title" | "note" | "startTime" | "endTime">>): Task | undefined {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const previous = this.tasks[idx];
        const next: Task = {
            ...previous,
            instances: { ...(previous.instances || {}), [date]: { ...(previous.instances?.[date] || {}), ...patch } },
            updatedAt: Date.now(),
        };
        this.tasks[idx] = next;
        this.replaceTaskInChildrenIndex(previous, next);
        this.taskById.set(id, next);
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    /** 清除某一次 occurrence 的标题/备注/时间覆盖，恢复系列默认值 */
    clearOccurrenceOverride(id: string, date: string): Task | undefined {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const previous = this.tasks[idx];
        const inst = previous.instances?.[date];
        if (!inst) return previous;
        const nextInst = { ...inst };
        delete nextInst.title;
        delete nextInst.note;
        delete nextInst.startTime;
        delete nextInst.endTime;
        const instances = { ...(previous.instances || {}) };
        if (Object.keys(nextInst).length) instances[date] = nextInst;
        else delete instances[date];
        const next: Task = { ...previous, instances, updatedAt: Date.now() };
        this.tasks[idx] = next;
        this.replaceTaskInChildrenIndex(previous, next);
        this.taskById.set(id, next);
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    /** 把一次重复 occurrence 单独拖到另一天（不改变整个系列的起点） */
    moveOccurrence(id: string, fromDate: string, toDate: string): Task | undefined {
        if (!fromDate || !toDate || fromDate === toDate) return this.getTask(id);
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const previous = this.tasks[idx];
        if (!previous.repeat) return undefined;
        if (expandOccurrences(previous, toDate, toDate, 5).includes(toDate)) return undefined;
        const source = previous.instances?.[fromDate] || {};
        const target = previous.instances?.[toDate] || {};
        const instances = {
            ...(previous.instances || {}),
            [fromDate]: { ...source, skipped: true },
            [toDate]: { ...target, ...source, skipped: false },
        };
        const extras = new Set(previous.extraOccurrences || []);
        extras.add(toDate);
        const next: Task = { ...previous, instances, extraOccurrences: [...extras], updatedAt: Date.now() };
        this.tasks[idx] = next;
        this.replaceTaskInChildrenIndex(previous, next);
        this.taskById.set(id, next);
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    setDone(id: string, date: string | null): Task | undefined {
        const task = this.getTask(id);
        if (!task || isTaskDialogCloseGuard(id)) return undefined;
        const next = toggleDone(task, date);
        const idx = this.tasks.findIndex(t => t.id === id);
        const previous = this.tasks[idx];
        this.tasks[idx] = next;
        this.replaceTaskInChildrenIndex(previous, next);
        this.taskById.set(id, next);
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    markNotified(taskId: string, key: string): void {
        const task = this.getTask(taskId);
        if (!task) return;
        task.notified = { ...(task.notified || {}), [key]: Date.now() };
        this.markDirty("tasks");
    }

    createProject(input: {
        name: string;
        color: string;
        note?: string;
        category?: string;
        status?: import("./types").ProjectManualStatus;
        emoji?: string;
        docId?: string | null;
        startDate?: string | null;
        endDate?: string | null;
    }): Project {
        const now = Date.now();
        const maxSort = this.projects.reduce((m, p) => Math.max(m, p.sort || 0), 0);
        const project: Project = {
            id: uid(),
            name: input.name.trim() || "未命名项目",
            color: input.color || "#3b82f6",
            note: input.note || "",
            category: input.category || "",
            status: input.status || "auto",
            emoji: input.emoji || "",
            docId: input.docId || null,
            startDate: input.startDate || null,
            endDate: input.endDate || null,
            archived: false,
            sort: maxSort + 1,
            createdAt: now,
            updatedAt: now,
        };
        this.ensureCategory(project.category);
        this.projects.push(project);
        this.projectById.set(project.id, project);
        this.markDirty("projects");
        this.emit();
        return project;
    }

    updateProject(id: string, patch: Partial<Project>): Project | undefined {
        const idx = this.projects.findIndex(p => p.id === id);
        if (idx < 0) return undefined;
        const next = { ...this.projects[idx], ...patch, id, updatedAt: Date.now() };
        if (next.category) this.ensureCategory(next.category);
        this.projects[idx] = next;
        this.projectById.set(id, next);
        this.markDirty("projects");
        this.emit();
        return next;
    }

    deleteProject(id: string): void {
        this.tombstones.projects.set(id, Date.now());
        this.projects = this.projects.filter(p => p.id !== id);
        this.projectById.delete(id);
        for (const task of this.tasks) {
            if (task.projectId === id) {
                task.projectId = null;
                // 解除关联也是一次记录级修改，必须让合并逻辑能看出本地版本更新
                task.updatedAt = Date.now();
            }
        }
        this.markDirty("projects");
        this.markDirty("tasks");
        this.emit();
    }

    /** 分类元数据：设置中的分类 + 项目里已使用但还没登记的分类 */
    getCategories(): import("./types").CategoryMeta[] {
        const map = new Map<string, import("./types").CategoryMeta>();
        for (const c of this.settings.categories || []) {
            if (!c?.name) continue;
            map.set(c.name, { ...c });
        }
        for (const project of this.projects) {
            const name = (project.category || "").trim();
            if (!name || map.has(name)) continue;
            map.set(name, { name, color: categoryColor(name), emoji: "🏷️", sort: map.size + 1 });
        }
        return [...map.values()].sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.name.localeCompare(b.name, "zh-Hans-CN"));
    }

    getCategory(name: string): import("./types").CategoryMeta | null {
        return this.getCategories().find(c => c.name === name) || null;
    }

    private ensureCategory(name: string): void {
        const key = name.trim();
        if (!key) return;
        const categories = [...(this.settings.categories || [])];
        if (categories.some(c => c.name === key)) return;
        categories.push({ name: key, color: categoryColor(key), emoji: "🏷️", sort: categories.length + 1 });
        this.settings = { ...this.settings, categories };
        this.markDirty("settings");
    }

    saveCategory(name: string, patch: { color?: string; emoji?: string }, original?: string): void {
        const nextName = name.trim();
        if (!nextName) return;
        const oldName = (original || nextName).trim();
        const categories = this.getCategories().map(c => ({ ...c }));
        const idx = categories.findIndex(c => c.name === oldName);
        if (idx >= 0) {
            categories[idx] = {
                ...categories[idx],
                name: nextName,
                color: patch.color || categories[idx].color,
                emoji: patch.emoji ?? categories[idx].emoji,
            };
        } else {
            categories.push({ name: nextName, color: patch.color || categoryColor(nextName), emoji: patch.emoji || "🏷️", sort: categories.length + 1 });
        }
        if (oldName && oldName !== nextName) {
            for (const project of this.projects) {
                if ((project.category || "") === oldName) {
                    project.category = nextName;
                    project.updatedAt = Date.now();
                }
            }
            this.markDirty("projects");
        }
        this.settings = { ...this.settings, categories: categories.map((c, i) => ({ ...c, sort: i + 1 })) };
        this.markDirty("settings");
        this.emit();
    }

    deleteCategory(name: string): void {
        const key = name.trim();
        if (!key) return;
        this.settings = {
            ...this.settings,
            categories: (this.settings.categories || []).filter(c => c.name !== key).map((c, i) => ({ ...c, sort: i + 1 })),
        };
        for (const project of this.projects) {
            if ((project.category || "") === key) {
                project.category = "";
                project.updatedAt = Date.now();
            }
        }
        this.markDirty("settings");
        this.markDirty("projects");
        this.emit();
    }

    moveCategory(name: string, delta: number): void {
        const list = this.getCategories();
        const index = list.findIndex(c => c.name === name);
        if (index < 0) return;
        const target = Math.max(0, Math.min(list.length - 1, index + delta));
        if (target === index) return;
        const [item] = list.splice(index, 1);
        list.splice(target, 0, item);
        this.settings = { ...this.settings, categories: list.map((c, i) => ({ ...c, sort: i + 1 })) };
        this.markDirty("settings");
        this.emit();
    }

    resetCategories(): void {
        const defaults = [
            { name: "工作", emoji: "🎯", color: "#ef4444" },
            { name: "学习", emoji: "📚", color: "#14b8a6" },
            { name: "锻炼", emoji: "🏃", color: "#8b5cf6" },
            { name: "生活", emoji: "🛒", color: "#ec4899" },
        ];
        this.settings = { ...this.settings, categories: defaults.map((c, i) => ({ ...c, sort: i + 1 })) };
        this.markDirty("settings");
        this.emit();
    }

    categoryColor(name: string): string {
        return this.getCategory(name)?.color || categoryColor(name);
    }

    updateSettings(patch: Partial<Settings>): void {
        this.settings = { ...this.settings, ...patch, version: 1 };
        this.markDirty("settings");
        this.emit();
    }

    private pruneNotified(): void {
        const cutoff = Date.now() - 30 * 86400_000;
        let changed = false;
        for (const task of this.tasks) {
            for (const [key, ts] of Object.entries(task.notified || {})) {
                if (!ts || ts < cutoff) {
                    delete task.notified[key];
                    changed = true;
                }
            }
        }
        if (changed) this.markDirty("tasks");
    }

    private markDirty(kind: "tasks" | "projects" | "checkins" | "settings"): void {
        if (this.disposed) return;
        this.dirty[kind] = true;
        this.dirtyVersion[kind]++;
        if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = null;
            void this.flush();
        }, 350);
    }

    private hasDirty(): boolean {
        return this.dirty.tasks || this.dirty.projects || this.dirty.checkins || this.dirty.settings;
    }

    /**
     * 同一实例只允许一个保存流程在跑：保存期间的新请求合并到下一轮。
     * dirty 和删除标记只在对应写入成功后清除；保存期间的新修改通过 dirtyVersion 识别并继续保存。
     */
    async flush(): Promise<void> {
        if (this.disposed) return;
        if (this.flushPromise) {
            this.flushAgain = true;
            return this.flushPromise;
        }
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.retryTimer !== null) {
            window.clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.flushPromise = (async () => {
            let ok = true;
            do {
                this.flushAgain = false;
                ok = await this.flushOnce();
            } while (ok && (this.flushAgain || this.hasDirty()));
            if (ok && !this.hasDirty()) {
                this.retryDelay = this.retryBaseMs;
                this.setSaveError(null);
            } else {
                this.scheduleRetry();
            }
        })().catch(err => {
            console.error("[stm] flush failed unexpectedly", err);
            this.setSaveError(err instanceof Error ? err.message : String(err || "save failed"));
            this.scheduleRetry();
        }).finally(() => {
            this.flushPromise = null;
        });
        return this.flushPromise;
    }

    private async flushOnce(): Promise<boolean> {
        for (const kind of ["tasks", "projects", "checkins", "settings"] as const) {
            if (!this.dirty[kind]) continue;
            if (!(await this.saveKind(kind))) return false;
        }
        return true;
    }

    private async saveKind(kind: "tasks" | "projects" | "checkins" | "settings"): Promise<boolean> {
        if (kind === "settings") return this.saveSettings();
        return this.saveCollection(kind);
    }

    private applyCollectionState(kind: "tasks" | "projects" | "checkins", items: any[], deleted: Map<string, number>): void {
        if (kind === "tasks") {
            this.tasks = items as Task[];
            this.rebuildChildrenIndex();
        } else if (kind === "projects") {
            this.projects = (items as Project[]).sort((a, b) => a.sort - b.sort);
        } else {
            this.checkins = (items as Checkin[]).sort((a, b) => a.sort - b.sort);
        }
        this.tombstones[kind] = deleted;
        this.rebuildLookupIndexes();
    }

    /**
     * 保存前重新读取磁盘并按记录合并，写入后回读确认 writeId。
     * 若期间被其他窗口覆盖，则带着当前内存数据再次合并并重试；删除标记随文件一起持久化。
     */
    private async saveCollection(kind: "tasks" | "projects" | "checkins"): Promise<boolean> {
        const file = kind === "tasks" ? TASKS_FILE
            : kind === "projects" ? PROJECTS_FILE
                : CHECKINS_FILE;
        const normalize = kind === "tasks" ? normalizeTasks
            : kind === "projects" ? normalizeProjects
                : normalizeCheckins;
        for (let attempt = 0; attempt < MAX_SAVE_CONFLICT_RETRIES; attempt++) {
            const version = this.dirtyVersion[kind];
            const remoteRes = await this.persistence.loadCollection<any>(file, kind, normalize as any);
            if (remoteRes.status === "error") {
                this.setSaveError(remoteRes.error || `read ${file} failed`);
                return false;
            }
            const remote = remoteRes.status === "ok"
                ? remoteRes.data
                : { items: [], revision: 0, deleted: {} };
            const localItems: any[] = kind === "tasks" ? this.tasks
                : kind === "projects" ? this.projects
                    : this.checkins;
            const beforeSignature = JSON.stringify(localItems);
            const localDeleted = new Map(this.tombstones[kind]);
            const merged = this.forceReplace[kind]
                ? { items: localItems, deleted: localDeleted }
                : this.mergeCollection<any>(localItems, localDeleted, remote.items, remote.deleted);
            const revision = Math.max(remote.revision, this.revisions[kind]) + 1;
            const writeId = uid();
            const payload: any = {
                schema: 2,
                revision,
                updatedAt: Date.now(),
                writeId,
                deleted: deletedToRecord(merged.deleted),
            };
            payload[kind] = merged.items;
            this.applyCollectionState(kind, merged.items, merged.deleted);
            this.revisions[kind] = revision;
            this.saving[kind] = true;
            let saved: SaveResult;
            try {
                saved = await this.persistence.save(file, payload);
            } finally {
                this.saving[kind] = false;
            }
            if (!saved.ok) {
                this.setSaveError(saved.error || "save failed");
                return false;
            }
            if (!this.persistence.canVerify) {
                if (JSON.stringify(merged.items) !== beforeSignature) this.emit();
                if (this.dirtyVersion[kind] === version) {
                    this.dirty[kind] = false;
                    this.forceReplace[kind] = false;
                }
                return true;
            }
            // 给同时写入的其他窗口一点落盘时间，再回读确认
            await waitFor(WRITE_SETTLE_MS);
            const check = await this.persistence.reloadCollection<any>(file, kind, normalize as any);
            if (check.status === "error") {
                this.setSaveError(check.error || "verify save failed");
                return false;
            }
            if (check.status !== "ok" || check.data.writeId !== writeId) {
                if (check.status === "ok") this.revisions[kind] = Math.max(this.revisions[kind], check.data.revision);
                continue;
            }
            this.revisions[kind] = check.data.revision;
            if (JSON.stringify(merged.items) !== beforeSignature) this.emit();
            if (this.dirtyVersion[kind] === version) {
                this.dirty[kind] = false;
                this.forceReplace[kind] = false;
            }
            return true;
        }
        this.setSaveError("save conflict: too many retries");
        return false;
    }

    private async saveSettings(): Promise<boolean> {
        const kind = "settings";
        for (let attempt = 0; attempt < MAX_SAVE_CONFLICT_RETRIES; attempt++) {
            const version = this.dirtyVersion[kind];
            const remoteRes = await this.persistence.loadSettings<Settings>(SETTINGS_FILE, normalizeSettings);
            if (remoteRes.status === "error") {
                this.setSaveError(remoteRes.error || "read settings failed");
                return false;
            }
            const remoteRevision = remoteRes.status === "ok" ? remoteRes.data.revision : 0;
            const revision = Math.max(remoteRevision, this.revisions[kind]) + 1;
            const writeId = uid();
            const payload = {
                ...this.settings,
                __stmMeta: { schema: 2, revision, updatedAt: Date.now(), writeId },
            };
            this.revisions[kind] = revision;
            this.saving[kind] = true;
            let saved: SaveResult;
            try {
                saved = await this.persistence.save(SETTINGS_FILE, payload);
            } finally {
                this.saving[kind] = false;
            }
            if (!saved.ok) {
                this.setSaveError(saved.error || "save failed");
                return false;
            }
            if (!this.persistence.canVerify) {
                if (this.dirtyVersion[kind] === version) this.dirty[kind] = false;
                return true;
            }
            await waitFor(WRITE_SETTLE_MS);
            const check = await this.persistence.reloadSettings<Settings>(SETTINGS_FILE, normalizeSettings);
            if (check.status === "error") {
                this.setSaveError(check.error || "verify save failed");
                return false;
            }
            if (check.status !== "ok" || check.data.writeId !== writeId) {
                if (check.status === "ok") this.revisions[kind] = Math.max(this.revisions[kind], check.data.revision);
                continue;
            }
            this.revisions[kind] = check.data.revision;
            if (this.dirtyVersion[kind] === version) this.dirty[kind] = false;
            return true;
        }
        this.setSaveError("save conflict: too many retries");
        return false;
    }

    private scheduleRetry(): void {
        if (this.disposed || this.retryTimer !== null) return;
        const delay = this.retryDelay;
        this.retryDelay = Math.min(this.retryDelay * 2, this.retryMaxMs);
        this.retryTimer = window.setTimeout(() => {
            this.retryTimer = null;
            void this.flush();
        }, delay);
    }

    /** 停止定时器并禁止后续自动保存；插件卸载时在最后一次 flush 之后调用 */
    dispose(): void {
        this.disposed = true;
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.retryTimer !== null) {
            window.clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
        this.saveErrorListeners.clear();
    }

    /** 从旧「任务笔记管理」插件的 reminder.json / project.json / categories.json 合并导入 */
    async importLegacy(files: Record<string, any>): Promise<number> {
        const parseTime = (value: any): number | null => {
            if (typeof value === "number" && Number.isFinite(value)) return value;
            if (typeof value !== "string" || !value.trim()) return null;
            const ms = Date.parse(value.includes("T") ? value : value.replace(" ", "T"));
            return Number.isFinite(ms) ? ms : null;
        };
        const categories = Array.isArray(files.categories) ? files.categories : [];
        const catMap = new Map<string, any>(categories.map((c: any) => [String(c.id), c]));
        const oldProjects = Object.values(files.project && typeof files.project === "object" ? files.project : {}).filter(
            (p: any) => p && typeof p === "object" && typeof p.id === "string" && typeof p.title === "string"
        ) as any[];
        const projectIds = new Set(oldProjects.map(p => p.id));
        const projects: any[] = oldProjects.map(p => {
            const cat = catMap.get(String(p.categoryId));
            return {
                id: p.id,
                name: p.title,
                color: p.color || cat?.color || "#3b82f6",
                note: p.note || "",
                category: cat?.name || "",
                emoji: "",
                docId: null,
                startDate: p.startDate || null,
                endDate: p.endDate || null,
                archived: !!p.archived,
                sort: typeof p.sort === "number" ? p.sort : 0,
                createdAt: parseTime(p.createdTime) || Date.now(),
                updatedAt: parseTime(p.updatedTime) || Date.now(),
            };
        });
        const oldReminders = Object.values(files.reminder && typeof files.reminder === "object" ? files.reminder : {}).filter(
            (r: any) => r && typeof r === "object" && typeof r.id === "string" && typeof r.title === "string"
        ) as any[];
        const tasks: any[] = [];
        for (const r of oldReminders) {
            const completed = !!r.completed;
            const kanban = String(r.kanbanStatus || "").toLowerCase();
            const status = completed ? "done" : kanban === "doing" ? "doing" : kanban === "abandoned" || kanban === "cancelled" ? "abandoned" : "todo";
            const projectId = typeof r.projectId === "string" && projectIds.has(r.projectId) ? r.projectId : null;
            const priority = ["low", "medium", "high"].includes(r.priority) ? r.priority : "none";
            const startDate = r.date || r.availableStartDate || null;
            const endDate = r.endDate || null;
            const completedAt = completed ? parseTime(r.completedAt) || parseTime(r.completedTime) : null;
            tasks.push({
                id: r.id,
                title: r.title,
                note: r.note || "",
                projectId,
                priority,
                status,
                startDate,
                startTime: r.time || null,
                endDate,
                endTime: r.endTime || null,
                blockId: r.blockId || null,
                docId: r.docId || null,
                parentId: r.parentId || null,
                completedAt,
                repeat: null,
                sort: typeof r.sort === "number" ? r.sort : 0,
                createdAt: parseTime(r.createdAt) || parseTime(r.createdTime) || Date.now(),
                updatedAt: parseTime(r.updatedAt) || parseTime(r.createdAt) || Date.now(),
            });
        }
        this.importSnapshot({ tasks, projects }, "merge");
        return tasks.length;
    }

    /** 导入事项/项目/设置；merge 按 id 覆盖，replace 整体替换已有数据 */
    importSnapshot(raw: any, mode: "merge" | "replace" = "merge"): { tasks: number; projects: number; checkins: number } {
        if (!raw || typeof raw !== "object") throw new Error("invalid snapshot");
        const hasTasks = Array.isArray(raw) || Array.isArray(raw.tasks);
        const hasProjects = Array.isArray(raw.projects);
        const hasCheckins = Array.isArray(raw.checkins);
        if (!hasTasks && !hasProjects && !hasCheckins) throw new Error("no tasks, projects or checkins");
        const importedAt = Date.now();
        const stamp = <T extends { updatedAt?: number }>(items: T[]): T[] =>
            items.map(item => ({ ...item, updatedAt: importedAt }));
        const tasks = hasTasks ? stamp(normalizeTasks(raw)) : [];
        const projects = hasProjects ? stamp(normalizeProjects(raw)) : [];
        const checkins = hasCheckins ? stamp(normalizeCheckins({ checkins: raw.checkins })) : [];
        if (hasTasks) this.trackImported("tasks", this.tasks.map(t => t.id), tasks.map(t => t.id), mode === "replace");
        if (hasProjects) this.trackImported("projects", this.projects.map(p => p.id), projects.map(p => p.id), mode === "replace");
        if (hasCheckins) this.trackImported("checkins", this.checkins.map(c => c.id), checkins.map(c => c.id), mode === "replace");
        if (mode === "replace") {
            if (hasTasks) this.forceReplace.tasks = true;
            if (hasProjects) this.forceReplace.projects = true;
            if (hasCheckins) this.forceReplace.checkins = true;
            if (hasTasks) this.tasks = tasks;
            if (hasProjects) this.projects = projects;
            if (hasCheckins) this.checkins = checkins;
        } else {
            if (hasTasks) {
                const map = new Map(this.tasks.map(t => [t.id, t]));
                for (const task of tasks) map.set(task.id, task);
                this.tasks = [...map.values()];
            }
            if (hasProjects) {
                const map = new Map(this.projects.map(p => [p.id, p]));
                for (const project of projects) map.set(project.id, project);
                this.projects = [...map.values()];
            }
            if (hasCheckins) {
                const map = new Map(this.checkins.map(c => [c.id, c]));
                for (const checkin of checkins) map.set(checkin.id, checkin);
                this.checkins = [...map.values()];
            }
        }
        this.rebuildLookupIndexes();
        if (hasTasks) this.rebuildChildrenIndex();
        if (raw.settings && typeof raw.settings === "object") {
            this.settings =
                mode === "replace"
                    ? normalizeSettings(raw.settings)
                    : normalizeSettings({ ...this.settings, ...raw.settings });
        }
        this.markDirty("tasks");
        this.markDirty("projects");
        this.markDirty("checkins");
        this.markDirty("settings");
        this.emit();
        return { tasks: tasks.length, projects: projects.length, checkins: checkins.length };
    }

    /**
     * 导入记录的删除标记：replace 时被移除的旧 id 必须留下墓碑，避免保存期间的合并把旧记录复活；
     * 导入中重新出现的 id 则撤销本地旧墓碑。
     */
    private trackImported(kind: "tasks" | "projects" | "checkins", previousIds: string[], nextIds: string[], replace: boolean): void {
        const deleted = this.tombstones[kind];
        const next = new Set(nextIds);
        for (const id of next) deleted.delete(id);
        if (replace) {
            for (const id of previousIds) {
                if (!next.has(id)) deleted.set(id, Date.now());
            }
        }
    }

    exportSnapshot(): string {
        return JSON.stringify(
            { version: 1, exportedAt: new Date().toISOString(), tasks: this.tasks, projects: this.projects, checkins: this.checkins, settings: this.settings },
            null,
            2
        );
    }

    todayKey(dayStart: string): string {
        return toDateStr(new Date());
    }
}
