import { Dialog, Plugin, confirm, getAllEditor, platformUtils, showMessage, openTab } from "siyuan";
import "./styles.scss";
import { Store } from "./store";
import { readPluginFile } from "./storage";
import type { Settings } from "./types";
import { createT, type T } from "./i18n";
import { TaskPanel } from "./views/TaskPanel";
import { KanbanView } from "./views/KanbanView";
import { CalendarView } from "./views/CalendarView";
import { GanttView } from "./views/GanttView";
import { TableView } from "./views/TableView";
import { CheckinCalendarView } from "./views/CheckinCalendarView";
import { CheckinPanel } from "./views/CheckinPanel";
import { TaskDialog, type TaskDialogOptions } from "./dialogs/TaskDialog";
import { ProjectDialog } from "./dialogs/ProjectDialog";
import { ProjectManagerDialog } from "./dialogs/ProjectManagerDialog";
import { StatisticsDialog } from "./dialogs/StatisticsDialog";
import { SettingsDialog } from "./dialogs/SettingsDialog";
import { CheckinDialog } from "./dialogs/CheckinDialog";
import { QuickAddDialog } from "./dialogs/QuickAddDialog";
import { ReminderService } from "./services/reminderService";
import { PomodoroService } from "./services/pomodoroService";
import { STM_SYMBOL } from "./ui/icons";
import { installSelectPopover } from "./ui/selectPopover";
import { dialogWidth } from "./ui/dom";
import { registerMenus } from "./integration/menus";
import { resolveDateForBlock as resolveBlockDate } from "./integration/blockDate";
import { resolveProjectForBlock as resolveBlockProject } from "./integration/blockProject";
import { installDocumentMention } from "./integration/documentMention";
import { contactMentions } from "./integration/contactMentions";
import { ensureDateHeading, insertTaskBlock, moveBlockUnderDate, pruneEmptyDateHeadings } from "./integration/dateHeadings";
import { bindTaskToBlock, deleteTaskWithCleanup, syncBlockTitle } from "./integration/blockBinding";
import { startBlockSyncPoller, syncTaskFromBlock, verifyBlockDate, verifyBlockTitle } from "./integration/blockSync";
import { enqueueBlockWrite, isBlockWritePending } from "./integration/blockWriteQueue";
import { syncExistingSubtasks } from "./integration/subtasks";
import { startBlockWriteRecovery } from "./integration/blockWriteRecovery";
import { logicalToday, parseDateFromText } from "./domain/date";
import { clearCheckinRecord, syncCheckinLog } from "./integration/checkinLog";

const DOCK_TYPE = "stm-tasks";
const CHECKIN_DOCK_TYPE = "stm-checkins";
const KANBAN_TYPE = "kanban";
const CALENDAR_TYPE = "calendar";
const GANTT_TYPE = "gantt";
const TABLE_TYPE = "table";
const CHECKIN_CALENDAR_TYPE = "checkin-calendar";

function isMobileUi(): boolean {
    try {
        return platformUtils.isInIOS() || platformUtils.isInAndroid() || window.innerWidth <= 720;
    } catch {
        return window.innerWidth <= 720;
    }
}

export default class STMPlugin extends Plugin {
    store!: Store;
    t!: T;

    private panel: TaskPanel | null = null;
    private checkinPanel: CheckinPanel | null = null;
    private reminder: ReminderService | null = null;
    private documentMentionCleanup: (() => void) | null = null;
    private menuCleanups: Array<() => void> = [];
    private selectPopoverCleanup: (() => void) | null = null;
    private saveErrorCleanup: (() => void) | null = null;
    private onPageHide = (): void => {
        if (this.store) void this.store.flush();
    };
    private onVisibilityChange = (): void => {
        if (document.visibilityState === "hidden" && this.store) void this.store.flush();
    };
    private tabViews = new Map<any, { destroy(): void; resize?(): void }>();
    private onWsMain = (event: any): void => {
        const msg = event?.detail || event;
        if (msg?.cmd !== "transactions") return;
        const txs = Array.isArray(msg.data) ? msg.data : msg.data ? [msg.data] : [];
        for (const tx of txs) {
            for (const op of tx?.doOperations || tx?.operations || []) {
                if (op?.action !== "delete" && op?.action !== "update" && op?.action !== "move") continue;
                const ids = Array.isArray(op.ids) ? op.ids : op.id ? [op.id] : [];
                for (const id of ids) {
                    const task = this.store?.tasks.find(t => t.blockId === id);
                    if (!task) continue;
                    if (op.action === "delete") {
                        if (isBlockWritePending(id)) continue;
                        this.store.deleteTask(task.id);
                        void contactMentions.removeBlock(id);
                        const roots = new Set<string>();
                        if (task.docId) roots.add(task.docId);
                        try {
                            for (const editor of getAllEditor()) {
                                const rootId = editor?.protyle?.block?.rootID;
                                if (rootId) roots.add(rootId);
                            }
                        } catch {
                            /* ignore */
                        }
                        for (const rootId of roots) void pruneEmptyDateHeadings(rootId);
                    } else {
                        const old = this.blockSyncTimers.get(id);
                        if (old) window.clearTimeout(old);
                        this.blockSyncTimers.set(
                            id,
                            window.setTimeout(() => {
                                this.blockSyncTimers.delete(id);
                                void syncTaskFromBlock(this, id);
                            }, 260)
                        );
                    }
                }
            }
        }
    };

    private blockSyncTimers = new Map<string, number>();
    private blockSyncStop: (() => void) | null = null;
    private blockWriteRecoveryStop: (() => void) | null = null;
    private pomodoro: PomodoroService | null = null;
    private mobileViewDialog: Dialog | null = null;


    private dataReload: Promise<void> | null = null;
    private dataReloadAgain = false;

    /** 严格读取插件文件，避免 loadData 在读取失败时回退旧缓存；由 Store/Persistence 调用 */
    readFile(name: string) {
        return readPluginFile(this.name, name);
    }

    /**
     * 其他前端实例（例如网页版与桌面端同时打开）通过文件接口写入插件数据，或跨设备同步合并数据后，
     * 思源会通知当前实例。必须重新读取 Store：否则当前窗口仍持有旧数组，下一次保存会用整份旧数据
     * 覆盖掉其他窗口刚建立的任务——文档块还在，日历里却消失了。只重读数据并刷新视图，不重载插件。
     */
    onDataChanged(): Promise<void> {
        if (!this.store) return Promise.resolve();
        if (this.dataReload) {
            this.dataReloadAgain = true;
            return this.dataReload;
        }
        this.dataReload = (async () => {
            do {
                this.dataReloadAgain = false;
                try {
                    const changed = await this.store.reloadFromStorage();
                    if (changed) this.store.emit();
                    void contactMentions.reloadFromStorage();
                } catch (err) {
                    console.warn("[stm] reload data after external change failed", err);
                }
            } while (this.dataReloadAgain);
        })().finally(() => {
            this.dataReload = null;
        });
        return this.dataReload;
    }

    async onload(): Promise<void> {
        this.t = createT(this.i18n);
        this.addIcons(STM_SYMBOL);

        this.store = new Store(this);
        try {
            await this.store.load();
        } catch (err) {
            console.error("[stm] load plugin data failed", err);
            showMessage(this.t("loadFailed"), 8000, "error");
            throw err;
        }
        this.saveErrorCleanup = this.store.onSaveError(message => {
            if (message) showMessage(this.t("saveFailedRetrying"), 6000, "error");
        });
        // 关闭窗口/退出思源不会触发插件生命周期钩子，这里尽力触发一次持久化
        window.addEventListener("pagehide", this.onPageHide);
        window.addEventListener("beforeunload", this.onPageHide);
        document.addEventListener("visibilitychange", this.onVisibilityChange);
        await contactMentions.init(this);
        this.eventBus.on("ws-main", this.onWsMain);

        this.registerDock();
        this.registerCheckinDock();
        this.registerTabs();
        this.registerCommands();
        this.menuCleanups = registerMenus(this);
        this.selectPopoverCleanup = installSelectPopover();

        this.reminder = new ReminderService({ store: this.store, t: this.t, app: this.app });
        this.reminder.start();
        this.pomodoro = new PomodoroService(this);
        this.blockSyncStop = startBlockSyncPoller(this);
        this.blockWriteRecoveryStop = await startBlockWriteRecovery(this);
    }

    onLayoutReady(): void {
        this.documentMentionCleanup = installDocumentMention(this);
        if (!this.store.settings.dockEnabled) {
            try {
                this.removeDock(DOCK_TYPE);
            } catch (err) {
                console.warn("[stm] remove dock failed", err);
            }
        }
        if (!this.store.settings.checkinEnabled) {
            try {
                this.removeDock(CHECKIN_DOCK_TYPE);
            } catch (err) {
                console.warn("[stm] remove check-in dock failed", err);
            }
        }
    }

    async onunload(): Promise<void> {
        this.saveErrorCleanup?.();
        this.saveErrorCleanup = null;
        window.removeEventListener("pagehide", this.onPageHide);
        window.removeEventListener("beforeunload", this.onPageHide);
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        this.selectPopoverCleanup?.();
        this.selectPopoverCleanup = null;
        this.reminder?.stop();
        this.reminder = null;
        this.documentMentionCleanup?.();
        this.documentMentionCleanup = null;
        this.eventBus.off("ws-main", this.onWsMain);
        for (const timer of this.blockSyncTimers.values()) window.clearTimeout(timer);
        this.blockSyncTimers.clear();
        this.blockSyncStop?.();
        this.blockSyncStop = null;
        this.blockWriteRecoveryStop?.();
        this.blockWriteRecoveryStop = null;
        this.pomodoro?.stop();
        this.pomodoro = null;
        this.mobileViewDialog?.destroy();
        this.mobileViewDialog = null;
        void contactMentions.stop();
        this.panel?.destroy();
        this.panel = null;
        this.checkinPanel?.destroy();
        this.checkinPanel = null;
        for (const view of this.tabViews.values()) {
            try {
                view.destroy();
            } catch (err) {
                console.warn("[stm] destroy tab view failed", err);
            }
        }
        this.tabViews.clear();
        for (const cleanup of this.menuCleanups.splice(0)) {
            try {
                cleanup();
            } catch (err) {
                console.warn("[stm] cleanup menu failed", err);
            }
        }
        await this.store?.flush();
        this.store?.dispose();
    }

    today(): string {
        return logicalToday(this.store.settings.dayStartTime);
    }

    /** 供菜单/命令使用：读取块上下文中的日期标题 */
    async resolveTaskDate(blockId: string): Promise<string | null> {
        return resolveBlockDate(blockId);
    }

    /** 供菜单/命令使用：读取块所属文档关联的项目 */
    async resolveTaskProject(blockId: string): Promise<string | null> {
        return resolveBlockProject(this.store, blockId);
    }

    /** 立即同步联系人改名后的正文引用（也给设置/测试用） */
    async syncContactMentions(): Promise<void> {
        await contactMentions.sync(true);
    }

    /** 确保文档里有某日期的标题（倒序），返回标题块 ID */
    async ensureDateHeading(docId: string, date: string, level?: number): Promise<string | null> {
        return ensureDateHeading(docId, date, level ?? this.store.settings.dateHeadingLevel);
    }

    /** 把任务绑定块移动到对应日期标题下 */
    async moveTaskBlockToDate(taskId: string, date: string): Promise<boolean> {
        const task = this.store.getTask(taskId);
        if (!task?.blockId) return false;
        const blockId = task.blockId;
        try {
            await enqueueBlockWrite(blockId, async () => {
                const ok = await moveBlockUnderDate(blockId, date, this.store.settings.dateHeadingLevel);
                if (!ok) throw new Error("move task block to date failed");
            }, { verify: () => verifyBlockDate(blockId, date) });
            return true;
        } catch (err) {
            console.warn("[stm] move task block to date failed", err);
            return false;
        }
    }

    /** 删除事项并同步清理绑定块（供测试/API 使用） */
    async deleteTask(taskId: string): Promise<void> {
        await deleteTaskWithCleanup(this.store, taskId);
    }

    /** 同步绑定块里的标题文本（保留联系人引用和子块） */
    async syncTaskBlockTitle(taskId: string, oldTitle: string, newTitle: string): Promise<boolean> {
        const task = this.store.getTask(taskId);
        if (!task?.blockId) return false;
        const blockId = task.blockId;
        try {
            await enqueueBlockWrite(blockId, async () => {
                const ok = await syncBlockTitle(blockId, oldTitle, newTitle);
                if (!ok) throw new Error("sync task block title failed");
            }, { verify: () => verifyBlockTitle(blockId, newTitle) });
            return true;
        } catch (err) {
            console.warn("[stm] sync task block title failed", err);
            return false;
        }
    }

    /**
     * 日历/看板直接新建事项时：按日期写入项目关联文档，并挂载新块。
     * 没有项目、项目没有关联文档、或事项已有绑定块时不动。
     */
    async insertCreatedTask(taskId: string): Promise<boolean> {
        const task = this.store.getTask(taskId);
        if (!task || !task.startDate) return false;
        if (task.blockId) {
            // 旧任务已有父块但可能还有本地子任务：补写尚未绑定的子任务
            const count = await syncExistingSubtasks(this.store, task);
            if (count) await this.store.flush();
            return count > 0;
        }
        const project = task.projectId ? this.store.projects.find(p => p.id === task.projectId) : null;
        const docId = project?.docId;
        if (!docId) return false;
        const blockId = await insertTaskBlock(docId, task.startDate, task.title, this.store.settings.dateHeadingLevel, task.status === "done" || !!task.completedAt);
        if (!blockId) return false;
        this.store.updateTask(task.id, { blockId, docId: docId });
        await bindTaskToBlock(task.id, blockId, task.startDate, task.status);
        const parent = this.store.getTask(task.id) || task;
        await syncExistingSubtasks(this.store, parent);
        // 新建块里的 @姓名 也要转成联系人链接
        await contactMentions.linkifyBlock(blockId);
        return true;
    }

    togglePrivacy(): void {
        this.store.updateSettings({ privacyMode: !this.store.settings.privacyMode });
        void this.store.flush();
    }

    /** 为指定事项启动一个番茄钟 */
    startPomodoro(taskId: string): void {
        this.pomodoro?.start(taskId);
    }

    openSettings(): void {
        new SettingsDialog(this).open();
    }

    /** 集市插件卡片上的齿轮设置入口 */
    openSetting(): void {
        this.openSettings();
    }

    openTaskDialog(options: TaskDialogOptions = {}): void {
        if (options.date === undefined && !options.task) options.date = this.today();
        new TaskDialog(this, options).open();
    }

    openProjectDialog(project?: import("./types").Project | null, category = ""): void {
        new ProjectDialog(this, project || null, category).open();
    }

    openStatistics(): void {
        new StatisticsDialog(this).open();
    }

    openCheckinDialog(checkin: import("./types").Checkin | null = null): void {
        new CheckinDialog(this, checkin).open();
    }

    /**
     * 外部插件（极简主页）打卡 API。
     * checked=true 增加一轮打卡；checked=false 撤销当天打卡。
     * 同时写入/删除绑定文档中的打卡日志块。
     */
    async setCheckinChecked(checkinId: string, date: string, checked: boolean): Promise<void> {
        if (!checked) {
            await clearCheckinRecord(this, checkinId, date);
        } else {
            const updated = this.store.toggleCheckin(checkinId, date);
            if (updated?.records?.[date]) await syncCheckinLog(this, updated, date);
        }
        await this.store.flush();
    }

    openQuickAdd(projectId: string | null = null): void {
        new QuickAddDialog(this, projectId).open();
    }

    openProjectManager(): void {
        new ProjectManagerDialog(this).open();
    }

    private openMobileView(kind: "kanban" | "calendar" | "gantt"): void {
        this.mobileViewDialog?.destroy();
        const t = this.t;
        const title = kind === "kanban" ? t("kanbanTitle") : kind === "calendar" ? t("calendarTitle") : t("ganttTitle");
        let view: KanbanView | CalendarView | GanttView | null = null;
        const dialog = new Dialog({
            title,
            width: dialogWidth(window.innerWidth),
            content: `<div class="stm-mobile-view"></div>`,
            destroyCallback: () => {
                view?.destroy();
                if (this.mobileViewDialog === dialog) this.mobileViewDialog = null;
            },
        });
        this.mobileViewDialog = dialog;
        dialog.element.classList.add("stm-mobile-view-dialog");
        const host = dialog.element.querySelector(".stm-mobile-view") as HTMLElement;
        view = kind === "kanban" ? new KanbanView(host, this) : kind === "calendar" ? new CalendarView(host, this) : new GanttView(host, this);
        view.mount();
    }

    openKanban(): void {
        if (isMobileUi()) {
            this.openMobileView("kanban");
            return;
        }
        void openTab({
            app: this.app,
            custom: {
                id: this.name + KANBAN_TYPE,
                icon: "iconSTM",
                title: this.t("kanbanTitle"),
                data: {},
            },
        });
    }

    openCalendar(): void {
        if (isMobileUi()) {
            this.openMobileView("calendar");
            return;
        }
        void openTab({
            app: this.app,
            custom: {
                id: this.name + CALENDAR_TYPE,
                icon: "iconSTM",
                title: this.t("calendarTitle"),
                data: {},
            },
        });
    }

    openGantt(): void {
        if (isMobileUi()) {
            this.openMobileView("gantt");
            return;
        }
        void openTab({
            app: this.app,
            custom: {
                id: this.name + GANTT_TYPE,
                icon: "iconSTM",
                title: this.t("ganttTitle"),
                data: {},
            },
        });
    }

    openCheckinCalendar(): void {
        void openTab({
            app: this.app,
            custom: {
                id: this.name + CHECKIN_CALENDAR_TYPE,
                icon: "iconSTM",
                title: this.t("checkinCalendarTitle"),
                data: {},
            },
        });
    }

    openTable(): void {
        void openTab({
            app: this.app,
            custom: {
                id: this.name + TABLE_TYPE,
                icon: "iconSTM",
                title: this.t("tableTitle"),
                data: {},
            },
        });
    }

    /** 对外导入接口：可传 JSON 字符串或对象；merge 按 id 合并，replace 整体替换 */
    async importData(raw: string | any, mode: "merge" | "replace" = "merge"): Promise<{ tasks: number; projects: number; checkins: number } | null> {
        try {
            const data = typeof raw === "string" ? JSON.parse(raw) : raw;
            const counts = this.store.importSnapshot(data, mode);
            await this.store.flush();
            showMessage(this.t("imported", counts.tasks, counts.projects), 3500, "info");
            return counts;
        } catch (err) {
            console.error("[stm] import failed", err);
            showMessage(this.t("importInvalid"), 3500, "error");
            return null;
        }
    }

    private async readLegacyFiles(): Promise<{ reminder: any; project: any; categories: any } | null> {
        const base = "data/storage/petal/siyuan-plugin-task-note-management";
        const read = async (name: string): Promise<any> => {
            try {
                const res = await fetch("/api/file/getFile", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ path: `${base}/${name}` }),
                });
                if (!res.ok) return null;
                const text = await res.text();
                if (!text || text.startsWith("{")) {
                    try {
                        const parsed = JSON.parse(text);
                        if (parsed && parsed.code && parsed.code !== 0) return null;
                    } catch {
                        /* 继续按普通文本解析 */
                    }
                }
                return JSON.parse(text);
            } catch {
                return null;
            }
        };
        const [reminder, project, categories] = await Promise.all([
            read("reminder.json"),
            read("project.json"),
            read("categories.json"),
        ]);
        if (!reminder && !project) return null;
        return { reminder: reminder || {}, project: project || {}, categories: categories || [] };
    }

    /** 启用旧插件数据导入；files 传旧插件三个文件的对象，不传则读取默认数据目录 */
    async importLegacy(files?: { reminder?: any; project?: any; categories?: any }): Promise<number | null> {
        try {
            const data = files || (await this.readLegacyFiles());
            if (!data) {
                showMessage(this.t("legacyImportEmpty"), 3500, "error");
                return null;
            }
            const count = await this.store.importLegacy({
                reminder: data.reminder || {},
                project: data.project || {},
                categories: data.categories || [],
            });
            await this.store.flush();
            showMessage(this.t("legacyImported", count), 3500, "info");
            return count;
        } catch (err) {
            console.error("[stm] legacy import failed", err);
            showMessage(this.t("legacyImportFailed"), 3500, "error");
            return null;
        }
    }

    async openLegacyImport(): Promise<void> {
        const data = await this.readLegacyFiles();
        if (!data) {
            showMessage(this.t("legacyImportEmpty"), 3500, "error");
            return;
        }
        const taskCount = data.reminder && typeof data.reminder === "object" ? Object.keys(data.reminder).length : 0;
        const projectCount = data.project && typeof data.project === "object" ? Object.keys(data.project).length : 0;
        if (!taskCount && !projectCount) {
            showMessage(this.t("legacyImportEmpty"), 3500, "error");
            return;
        }
        confirm(this.t("legacyImportTitle"), this.t("legacyImportSummary", taskCount, projectCount), () => {
            void this.importLegacy(data);
        });
    }

    openImportDialog(): void {
        const t = this.t;
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.style.display = "none";
        document.body.append(input);
        input.addEventListener("change", () => {
            const file = input.files?.[0];
            input.remove();
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                let data: any;
                try {
                    data = JSON.parse(String(reader.result || ""));
                } catch {
                    showMessage(t("importInvalid"), 3500, "error");
                    return;
                }
                const taskCount = Array.isArray(data) ? data.length : Array.isArray(data?.tasks) ? data.tasks.length : 0;
                const projectCount = Array.isArray(data?.projects) ? data.projects.length : 0;
                if (!taskCount && !projectCount) {
                    showMessage(t("importEmpty"), 3500, "error");
                    return;
                }
                const dialog = new Dialog({
                    title: t("importTitle"),
                    width: dialogWidth(460),
                    content: `<div class="b3-dialog__content stm-dialog">
  <p>${t("importSummary", taskCount, projectCount)}</p>
  <p class="stm-import-hint">${t("importHint")}</p>
</div>
<div class="b3-dialog__action">
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <div class="fn__flex-1"></div>
  <button class="b3-button b3-button--outline" data-act="replace">${t("importReplace")}</button>
  <button class="b3-button b3-button--text" data-act="merge">${t("importMerge")}</button>
</div>`,
                });
                const run = async (mode: "merge" | "replace") => {
                    dialog.destroy();
                    await this.importData(data, mode);
                };
                const el = dialog.element;
                el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
                el.querySelector('[data-act="merge"]')?.addEventListener("click", () => void run("merge"));
                el.querySelector('[data-act="replace"]')?.addEventListener("click", () => {
                    confirm(t("importReplaceConfirm"), t("importReplaceHint"), () => {
                        void run("replace");
                    });
                });
            };
            reader.readAsText(file);
        });
        input.click();
    }

    exportData(): void {
        try {
            const blob = new Blob([this.store.exportSnapshot()], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `事项管理-${this.today()}.json`;
            a.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            showMessage(this.t("exported"), 2500, "info");
        } catch (err) {
            console.error("[stm] export failed", err);
            showMessage(this.t("exportFailed"), 3000, "error");
        }
    }

    /** 从自动备份文件恢复；只替换确实存在且可读的备份对应类别 */
    async restoreAutoBackup(): Promise<boolean> {
        const [tasks, projects, checkins, settings] = await Promise.all([
            readPluginFile(this.name, "tasks.backup.json"),
            readPluginFile(this.name, "projects.backup.json"),
            readPluginFile(this.name, "checkins.backup.json"),
            readPluginFile(this.name, "settings.backup.json"),
        ]);
        const snapshot: any = {};
        let count = 0;
        const unpack = (res: any, key: "tasks" | "projects" | "checkins") => {
            if (res.status !== "ok") return;
            const raw = res.data;
            if (Array.isArray(raw)) {
                snapshot[key] = raw;
                count++;
            } else if (raw && typeof raw === "object" && Array.isArray(raw[key])) {
                snapshot[key] = raw[key];
                count++;
            }
        };
        unpack(tasks, "tasks");
        unpack(projects, "projects");
        unpack(checkins, "checkins");
        if (settings.status === "ok" && settings.data && typeof settings.data === "object" && !Array.isArray(settings.data)) {
            const raw = settings.data;
            if (raw.__stmMeta) {
                const { __stmMeta, ...rest } = raw;
                void __stmMeta;
                snapshot.settings = rest;
                count++;
            } else if (raw.schema === 2 && raw.settings && typeof raw.settings === "object") {
                snapshot.settings = raw.settings;
                count++;
            } else {
                snapshot.settings = raw;
                count++;
            }
        }
        if (!count) {
            showMessage(this.t("restoreBackupEmpty"), 3200, "error");
            return false;
        }
        try {
            this.store.importSnapshot(snapshot, "replace");
            await this.store.flush();
            showMessage(this.t("restoreBackupDone"), 3200, "info");
            return true;
        } catch (err) {
            console.error("[stm] restore auto backup failed", err);
            showMessage(this.t("restoreBackupFailed"), 3500, "error");
            return false;
        }
    }

    private registerDock(): void {
        this.addDock({
            config: {
                position: "LeftTop",
                size: { width: 300, height: 0 },
                icon: "iconSTM",
                title: this.t("dockTitle"),
                hotkey: "",
            },
            data: { text: this.t("dockTitle") },
            type: DOCK_TYPE,
            init: dock => {
                this.panel = new TaskPanel(dock.element as HTMLElement, this);
                this.panel.mount();
            },
            destroy: () => {
                this.panel?.destroy();
                this.panel = null;
            },
        });
    }

    private registerCheckinDock(): void {
        this.addDock({
            config: {
                position: "LeftTop",
                size: { width: 300, height: 0 },
                icon: "iconCheck",
                title: this.t("checkins"),
                hotkey: "",
            },
            data: { text: this.t("checkins") },
            type: CHECKIN_DOCK_TYPE,
            init: dock => {
                this.checkinPanel = new CheckinPanel(dock.element as HTMLElement, this);
                this.checkinPanel.mount();
            },
            destroy: () => {
                this.checkinPanel?.destroy();
                this.checkinPanel = null;
            },
        });
    }

    private registerTabs(): void {
        const pluginRef = this;
        this.addTab({
            type: KANBAN_TYPE,
            init: tab => {
                const view = new KanbanView(tab.element as HTMLElement, this);
                view.mount();
                this.tabViews.set(tab, view);
            },
            destroy: function (this: any) {
                const view = pluginRef.tabViews.get(this);
                view?.destroy();
                pluginRef.tabViews.delete(this);
            } as any,
        });

        this.addTab({
            type: CHECKIN_CALENDAR_TYPE,
            init: tab => {
                const view = new CheckinCalendarView(tab.element as HTMLElement, this);
                view.mount();
                this.tabViews.set(tab, view);
            },
            destroy: function (this: any) {
                const view = pluginRef.tabViews.get(this);
                view?.destroy();
                pluginRef.tabViews.delete(this);
            } as any,
        });

        this.addTab({
            type: TABLE_TYPE,
            init: tab => {
                const view = new TableView(tab.element as HTMLElement, this);
                view.mount();
                this.tabViews.set(tab, view);
            },
            destroy: function (this: any) {
                const view = pluginRef.tabViews.get(this);
                view?.destroy();
                pluginRef.tabViews.delete(this);
            } as any,
        });

        this.addTab({
            type: GANTT_TYPE,
            init: tab => {
                const view = new GanttView(tab.element as HTMLElement, this);
                view.mount();
                this.tabViews.set(tab, view);
            },
            resize: function (this: any) {
                pluginRef.tabViews.get(this)?.resize?.();
            } as any,
            destroy: function (this: any) {
                const view = pluginRef.tabViews.get(this);
                view?.destroy();
                pluginRef.tabViews.delete(this);
            } as any,
        });

        this.addTab({
            type: CALENDAR_TYPE,
            init: tab => {
                const view = new CalendarView(tab.element as HTMLElement, this);
                view.mount();
                this.tabViews.set(tab, view);
            },
            resize: function (this: any) {
                pluginRef.tabViews.get(this)?.resize?.();
            } as any,
            destroy: function (this: any) {
                const view = pluginRef.tabViews.get(this);
                view?.destroy();
                pluginRef.tabViews.delete(this);
            } as any,
        });
    }

    private registerCommands(): void {
        this.addCommand({
            langKey: "cmdNewTask",
            hotkey: "",
            callback: () => this.openTaskDialog({ date: this.today() }),
        });
        this.addCommand({
            langKey: "cmdQuickAdd",
            hotkey: "⌥⌘N",
            callback: () => this.openQuickAdd(),
        });
        this.addCommand({
            langKey: "cmdSetDocAsTask",
            hotkey: "",
            editorCallback: protyle => {
                const rootId = protyle?.block?.rootID;
                if (!rootId) {
                    showMessage(this.t("selectDocFirst"), 3000, "info");
                    return;
                }
                const title = (protyle as any)?.title?.editElement?.textContent?.trim() || "";
                void this.resolveTaskProject(rootId).then(projectId => {
                    this.openTaskDialog({
                        blockId: rootId,
                        docId: rootId,
                        title,
                        date: parseDateFromText(title) || this.today(),
                        projectId,
                    });
                });
            },
        });
        this.addCommand({
            langKey: "cmdOpenKanban",
            hotkey: "",
            callback: () => this.openKanban(),
        });
        this.addCommand({
            langKey: "cmdOpenCalendar",
            hotkey: "",
            callback: () => this.openCalendar(),
        });
        this.addCommand({
            langKey: "cmdOpenTable",
            hotkey: "",
            callback: () => this.openTable(),
        });
        this.addCommand({
            langKey: "cmdImportData",
            hotkey: "",
            callback: () => this.openImportDialog(),
        });
        this.addCommand({
            langKey: "cmdImportLegacy",
            hotkey: "",
            callback: () => void this.openLegacyImport(),
        });
        this.addCommand({
            langKey: "cmdExportData",
            hotkey: "",
            callback: () => this.exportData(),
        });
    }
}
