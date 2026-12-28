import type { Checkin, CustomFilter, Priority, Project, Settings, Task, TaskStatus } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import { Persistence, type StorageHost } from "./storage";
import { toDateStr } from "./domain/date";
import { toggleDone } from "./domain/tasks";
import { expandOccurrences } from "./domain/repeat";
import { categoryColor } from "./domain/projects";
import { displayTitleFromMarkup } from "./domain/title";
import { isTaskDialogCloseGuard } from "./ui/dialogCloseGuard";

const TASKS_FILE = "tasks.json";
const EMPTY_CHILDREN: Task[] = [];
const PROJECTS_FILE = "projects.json";
const SETTINGS_FILE = "settings.json";
const CHECKINS_FILE = "checkins.json";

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
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : [];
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
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.projects) ? raw.projects : [];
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
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.checkins) ? raw.checkins : [];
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
    if (!raw || typeof raw !== "object") return base;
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
    checkins: Checkin[] = [];
    settings: Settings = { ...DEFAULT_SETTINGS };

    private persistence: Persistence;
    private listeners = new Set<() => void>();
    private saveTimer: number | null = null;
    private dirty = { tasks: false, projects: false, checkins: false, settings: false };
    /** 正在写入磁盘的类别：写入期间它们的内容还没有被其他前端看到，重载时需要保留本地改动 */
    private saving = { tasks: false, projects: false, checkins: false, settings: false };
    /** 本地已删除、但对应写入尚未完成的记录；重载时不能把它们从磁盘旧数据里恢复出来 */
    private pendingDeleted = {
        tasks: new Set<string>(),
        projects: new Set<string>(),
        checkins: new Set<string>(),
    };

    constructor(host: StorageHost) {
        this.persistence = new Persistence(host);
    }

    async load(): Promise<void> {
        const [tasks, projects, checkins, settings] = await Promise.all([
            this.persistence.loadArray<Task>(TASKS_FILE, normalizeTasks),
            this.persistence.loadArray<Project>(PROJECTS_FILE, normalizeProjects),
            this.persistence.loadArray<Checkin>(CHECKINS_FILE, normalizeCheckins),
            this.persistence.loadObject<Settings>(SETTINGS_FILE, { ...DEFAULT_SETTINGS }, normalizeSettings),
        ]);
        this.tasks = tasks;
        this.rebuildChildrenIndex();
        this.projects = projects.sort((a, b) => a.sort - b.sort);
        this.checkins = checkins.sort((a, b) => a.sort - b.sort);
        this.settings = settings;
        this.pruneNotified();
    }

    /**
     * 其他前端实例（例如网页版）或跨设备同步写入了插件数据后，用磁盘内容替换当前 Store。
     * 只读不写：没有待保存改动时不会因为重载产生新的 saveData；有待保存改动时按记录合并，
     * 保留本地新增/修改/删除，避免通知到来时正好丢失用户刚做的操作。
     */
    async reloadFromStorage(): Promise<boolean> {
        const [tasks, projects, checkins, settings] = await Promise.all([
            this.persistence.reloadArray<Task>(TASKS_FILE, normalizeTasks),
            this.persistence.reloadArray<Project>(PROJECTS_FILE, normalizeProjects),
            this.persistence.reloadArray<Checkin>(CHECKINS_FILE, normalizeCheckins),
            this.persistence.reloadObject<Settings>(SETTINGS_FILE, normalizeSettings),
        ]);
        let changed = false;
        if (tasks) {
            if (this.dirty.tasks || this.saving.tasks) {
                this.tasks = this.mergePending(this.tasks, tasks, this.pendingDeleted.tasks);
                // 合并结果必须再落盘，尤其是本次写入尚未包含对方新增的记录时
                this.markDirty("tasks");
            } else {
                this.tasks = tasks;
            }
            this.rebuildChildrenIndex();
            changed = true;
        }
        if (projects) {
            const pending = this.dirty.projects || this.saving.projects;
            const next = pending ? this.mergePending(this.projects, projects, this.pendingDeleted.projects) : projects;
            if (pending) this.markDirty("projects");
            this.projects = next.sort((a, b) => a.sort - b.sort);
            changed = true;
        }
        if (checkins) {
            const pending = this.dirty.checkins || this.saving.checkins;
            const next = pending ? this.mergePending(this.checkins, checkins, this.pendingDeleted.checkins) : checkins;
            if (pending) this.markDirty("checkins");
            this.checkins = next.sort((a, b) => a.sort - b.sort);
            changed = true;
        }
        if (settings) {
            // 设置是单个对象，无法按记录合并；本地有未保存修改时以本地为准，否则接受磁盘版本
            if (this.dirty.settings || this.saving.settings) this.markDirty("settings");
            else this.settings = settings;
            changed = true;
        }
        return changed;
    }

    /** 以磁盘记录为底，叠加本地未保存的新增和较新的修改，并保留本地删除 */
    private mergePending<T extends { id: string; updatedAt?: number }>(
        local: T[],
        remote: T[],
        deleted: Set<string>
    ): T[] {
        const merged = new Map<string, T>();
        for (const item of remote) merged.set(item.id, item);
        for (const item of local) {
            const existing = merged.get(item.id);
            if (!existing || (item.updatedAt || 0) >= (existing.updatedAt || 0)) merged.set(item.id, item);
        }
        for (const id of deleted) merged.delete(id);
        return [...merged.values()];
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

    getProject(id: string | null): Project | undefined {
        return id ? this.projects.find(p => p.id === id) : undefined;
    }

    getTask(id: string): Task | undefined {
        return this.tasks.find(t => t.id === id);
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
        return this.checkins.find(c => c.id === id);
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
        this.markDirty("checkins");
        this.emit();
        return checkin;
    }

    updateCheckin(id: string, patch: Partial<Checkin>): Checkin | undefined {
        const idx = this.checkins.findIndex(c => c.id === id);
        if (idx < 0) return undefined;
        const next = { ...this.checkins[idx], ...patch, id, updatedAt: Date.now() };
        this.checkins[idx] = next;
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
        this.checkins = this.checkins.filter(c => c.id !== id);
        this.pendingDeleted.checkins.add(id);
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
        this.markDirty("tasks");
        this.emit();
        return next;
    }

    deleteTask(id: string): Task | undefined {
        const idx = this.tasks.findIndex(t => t.id === id);
        if (idx < 0) return undefined;
        const [removed] = this.tasks.splice(idx, 1);
        this.removeFromChildrenIndex(removed);
        this.pendingDeleted.tasks.add(id);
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
        this.markDirty("projects");
        this.emit();
        return next;
    }

    deleteProject(id: string): void {
        this.pendingDeleted.projects.add(id);
        this.projects = this.projects.filter(p => p.id !== id);
        for (const task of this.tasks) {
            if (task.projectId === id) task.projectId = null;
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
                if ((project.category || "") === oldName) project.category = nextName;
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
            if ((project.category || "") === key) project.category = "";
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
        this.dirty[kind] = true;
        if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
        this.saveTimer = window.setTimeout(() => {
            this.saveTimer = null;
            void this.flush();
        }, 350);
    }

    async flush(): Promise<void> {
        if (this.saveTimer !== null) {
            window.clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.dirty.tasks) {
            this.dirty.tasks = false;
            const payload = this.tasks.map(t => ({ ...t }));
            const deleted = [...this.pendingDeleted.tasks];
            this.saving.tasks = true;
            try {
                await this.persistence.save(TASKS_FILE, payload);
            } finally {
                this.saving.tasks = false;
            }
            for (const id of deleted) this.pendingDeleted.tasks.delete(id);
        }
        if (this.dirty.projects) {
            this.dirty.projects = false;
            const payload = this.projects.map(p => ({ ...p }));
            const deleted = [...this.pendingDeleted.projects];
            this.saving.projects = true;
            try {
                await this.persistence.save(PROJECTS_FILE, payload);
            } finally {
                this.saving.projects = false;
            }
            for (const id of deleted) this.pendingDeleted.projects.delete(id);
        }
        if (this.dirty.checkins) {
            this.dirty.checkins = false;
            const payload = this.checkins.map(c => ({ ...c }));
            const deleted = [...this.pendingDeleted.checkins];
            this.saving.checkins = true;
            try {
                await this.persistence.save(CHECKINS_FILE, payload);
            } finally {
                this.saving.checkins = false;
            }
            for (const id of deleted) this.pendingDeleted.checkins.delete(id);
        }
        if (this.dirty.settings) {
            this.dirty.settings = false;
            this.saving.settings = true;
            try {
                await this.persistence.save(SETTINGS_FILE, { ...this.settings });
            } finally {
                this.saving.settings = false;
            }
        }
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
        const tasks = hasTasks ? normalizeTasks(raw) : [];
        const projects = hasProjects ? normalizeProjects(raw) : [];
        const checkins = hasCheckins ? normalizeCheckins({ checkins: raw.checkins }) : [];
        if (mode === "replace") {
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
