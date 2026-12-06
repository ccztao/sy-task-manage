import { confirm, showMessage } from "siyuan";
import type STMPlugin from "../index";
import type { Checkin, Project, Task, TaskItem } from "../types";
import type { Filter } from "../domain/tasks";
import { collectAll, collectAnytime, collectCompleted, collectInbox, collectSomeday, collectToday, collectUpcoming, countFor, groupItems } from "../domain/tasks";
import { formatDateHuman, formatRelativeTime, logicalToday } from "../domain/date";
import { parseQuickAdd } from "../domain/quickAdd";
import { categoryColor, groupProjects, projectDateRange, projectStartedDays, projectStatus } from "../domain/projects";
import { escapeHtml, h } from "../ui/dom";
import { icon } from "../ui/icons";
import { showMenu, menuItem } from "../ui/menu";
import { openBoundBlock } from "../api";
import { deleteTaskWithCleanup } from "../integration/blockBinding";
import { moveBlockUnderDate } from "../integration/dateHeadings";
import { syncCheckinLog, removeCheckinLog } from "../integration/checkinLog";
import { CategoryManagerDialog } from "../dialogs/CategoryManagerDialog";

type PanelView = "tasks" | "projects" | "checkins";

export class TaskPanel {
    private root: HTMLElement;
    private listEl!: HTMLElement;
    private filtersEl!: HTMLElement;
    private moreFilter!: HTMLButtonElement;
    private searchWrap!: HTMLElement;
    private searchInput!: HTMLInputElement;
    private quickWrap!: HTMLElement;
    private quickInput!: HTMLInputElement;
    private addBtn!: HTMLButtonElement;
    private viewButtons = new Map<PanelView, HTMLElement>();
    private filter: Filter = "today";
    private view: PanelView = "tasks";
    private query = "";
    private today = "";
    private unsub: (() => void) | null = null;
    private timer: number | null = null;
    private quickEditor: HTMLElement | null = null;
    private quickEditorCleanup: (() => void) | null = null;

    constructor(private el: HTMLElement, private plugin: STMPlugin) {
        this.root = el;
    }

    mount(): void {
        this.today = logicalToday(this.plugin.store.settings.dayStartTime);
        this.build();
        this.unsub = this.plugin.store.onChange(() => this.render());
        this.timer = window.setInterval(() => {
            const next = logicalToday(this.plugin.store.settings.dayStartTime);
            if (next !== this.today) {
                this.today = next;
                this.render();
            }
        }, 60_000);
        this.render();
    }

    destroy(): void {
        this.unsub?.();
        this.unsub = null;
        if (this.timer !== null) window.clearInterval(this.timer);
        this.timer = null;
        this.root.innerHTML = "";
    }

    private build(): void {
        const t = this.plugin.t;
        this.root.innerHTML = "";
        this.root.classList.add("stm-panel");

        const switchEl = h("div", { class: "stm-view-switch" });
        const tasksBtn = h("button", {
            class: "stm-view-btn is-active",
            dataset: { view: "tasks" },
            text: t("viewTasks"),
        });
        const projectsBtn = h("button", {
            class: "stm-view-btn",
            dataset: { view: "projects" },
            text: t("viewProjects"),
        });
        tasksBtn.addEventListener("click", () => this.setView("tasks"));
        projectsBtn.addEventListener("click", () => this.setView("projects"));
        this.viewButtons.set("tasks", tasksBtn);
        this.viewButtons.set("projects", projectsBtn);
        switchEl.append(tasksBtn, projectsBtn);

        this.addBtn = h("button", { class: "stm-icon-btn", title: t("settings"), html: icon("settings", 17) });
        this.addBtn.addEventListener("click", () => this.plugin.openSettings());
        const statsBtn = h("button", {
            class: "stm-stats-entry",
            title: t("statistics"),
            html: `${icon("stats", 15)}<span>${t("statistics")}</span>`,
        });
        statsBtn.addEventListener("click", () => this.plugin.openStatistics());
        const header = h("div", { class: "stm-header" }, [
            switchEl,
            statsBtn,
            h("div", { class: "stm-header-actions" }, [this.addBtn]),
        ]);

        this.filtersEl = h("div", { class: "stm-filters" });
        const primaryFilters: Array<{ key: Filter; label: string }> = [
            { key: "today", label: t("filterToday") },
            { key: "inbox", label: t("filterInbox") },
            { key: "upcoming", label: t("filterPlanned") },
        ];
        for (const f of primaryFilters) {
            const btn = h("button", { class: "stm-filter", dataset: { filter: f.key } }, [
                h("span", { class: "stm-filter-label", text: f.label }),
                h("span", { class: "stm-filter-count" }),
            ]);
            btn.addEventListener("click", () => {
                this.filter = f.key;
                this.render();
            });
            this.filtersEl.append(btn);
        }
        this.moreFilter = h("button", { class: "stm-filter stm-filter-more", title: t("filterMore") }, [
            h("span", { class: "stm-filter-label", text: t("filterMore") }),
            h("span", { class: "stm-filter-count" }),
            h("span", { class: "stm-filter-chevron", text: "⌄" }),
        ]);
        this.moreFilter.addEventListener("click", () => this.openFilterMenu());
        this.filtersEl.append(this.moreFilter);

        this.searchWrap = h("div", { class: "stm-search" }, [
            h("span", { class: "stm-search-icon", html: icon("search", 14) }),
            h("input", { class: "b3-text-field stm-search-input", attrs: { placeholder: t("searchPlaceholder") } }),
        ]);
        this.searchInput = this.searchWrap.querySelector("input") as HTMLInputElement;
        this.searchInput.addEventListener("input", () => {
            this.query = this.searchInput.value.trim().toLowerCase();
            this.render();
        });

        this.quickWrap = h("div", { class: "stm-quick-add" }, [
            h("span", { class: "stm-quick-icon", html: icon("plus", 13) }),
            h("input", { class: "b3-text-field stm-quick-input", attrs: { placeholder: t("quickAddPlaceholderShort") } }),
        ]);
        this.quickInput = this.quickWrap.querySelector("input") as HTMLInputElement;
        this.quickInput.addEventListener("keydown", ev => {
            if (ev.key === "Enter" && !ev.isComposing) {
                ev.preventDefault();
                this.createQuickTask();
            }
        });

        this.listEl = h("div", { class: "stm-body" });

        const viewbar = h("div", { class: "stm-viewbar" }, [
            h("button", { class: "stm-viewbar-btn", html: `${icon("board", 15)}<span>${t("kanban")}</span>` }),
            h("button", { class: "stm-viewbar-btn", html: `${icon("calendar", 15)}<span>${t("calendar")}</span>` }),
            h("button", { class: "stm-viewbar-btn", html: `${icon("gantt", 15)}<span>${t("gantt")}</span>` }),
            h("button", { class: "stm-viewbar-btn", html: `${icon("table", 15)}<span>${t("table")}</span>` }),
        ]);
        viewbar.children[0].addEventListener("click", () => this.plugin.openKanban());
        viewbar.children[1].addEventListener("click", () => this.plugin.openCalendar());
        viewbar.children[2].addEventListener("click", () => this.plugin.openGantt());
        viewbar.children[3].addEventListener("click", () => this.plugin.openTable());

        this.root.append(header, viewbar, this.filtersEl, this.searchWrap, this.quickWrap, this.listEl);
        this.applyView();
    }

    private setView(view: PanelView): void {
        if (this.view === view) return;
        this.view = view;
        this.applyView();
        this.render();
    }

    private applyView(): void {
        const t = this.plugin.t;
        for (const [key, btn] of this.viewButtons) {
            btn.classList.toggle("is-active", key === this.view);
        }
        this.filtersEl.hidden = this.view !== "tasks";
        this.searchWrap.hidden = this.view !== "tasks";
        this.quickWrap.hidden = this.view !== "tasks";
        this.addBtn.title = t("settings");
    }

    private createQuickTask(): void {
        const value = this.quickInput.value.trim();
        if (!value) return;
        const parsed = parseQuickAdd(value, this.today);
        const task = this.plugin.store.createTask({
            title: parsed.title,
            startDate: parsed.date,
            startTime: parsed.time,
        });
        void this.plugin.store.flush();
        this.quickInput.value = "";
        this.filter = parsed.date && parsed.date <= this.today ? "today" : parsed.date ? "upcoming" : "inbox";
        showMessage(this.plugin.t("quickAddCreated", task.title), 2500, "info");
        this.render();
    }

    private onAdd(): void {
        if (this.view === "projects") this.plugin.openProjectDialog();
        else if (this.view === "checkins") this.plugin.openCheckinDialog();
        else this.plugin.openTaskDialog({ date: this.today });
    }

    private render(): void {
        if (!this.listEl) return;
        this.today = logicalToday(this.plugin.store.settings.dayStartTime);
        if (this.view === "projects") {
            this.renderProjects();
            return;
        }
        if (this.view === "checkins") {
            this.renderCheckins();
            return;
        }
        this.renderTasks();
    }

    private renderTasks(): void {
        const t = this.plugin.t;
        const store = this.plugin.store;
        const all = store.tasks.filter(x => !x.parentId);

        const primaryFilters: Filter[] = ["today", "inbox", "upcoming"];
        const moreFilters: Filter[] = ["anytime", "someday", "logbook"];
        for (const btn of Array.from(this.filtersEl.querySelectorAll<HTMLElement>(".stm-filter[data-filter]"))) {
            const key = btn.dataset.filter as Filter;
            btn.classList.toggle("is-active", key === this.filter);
            const countEl = btn.querySelector(".stm-filter-count");
            const count = countFor(all, key, this.today);
            if (countEl) countEl.textContent = count > 0 ? String(count) : "";
        }
        const secondary = moreFilters.includes(this.filter);
        const secondaryLabel: Record<string, string> = {
            anytime: t("filterAnytime"),
            someday: t("filterSomeday"),
            logbook: t("filterLogbook"),
        };
        this.moreFilter.classList.toggle("is-active", secondary);
        const moreLabel = this.moreFilter.querySelector<HTMLElement>(".stm-filter-label");
        const moreCount = this.moreFilter.querySelector<HTMLElement>(".stm-filter-count");
        if (moreLabel) moreLabel.textContent = secondary ? secondaryLabel[this.filter] || t("filterMore") : t("filterMore");
        if (moreCount) {
            const count = secondary ? countFor(all, this.filter, this.today) : 0;
            moreCount.textContent = count > 0 ? String(count) : "";
        }
        void primaryFilters;

        this.listEl.innerHTML = "";
        const match = (item: TaskItem) => !this.query || item.task.title.toLowerCase().includes(this.query);

        if (this.filter === "logbook" || this.filter === "done") {
            const items = collectCompleted(all, this.today, 3650).filter(i => match({ task: i.task } as TaskItem));
            if (!items.length) {
                this.renderEmpty(t("emptyLogbook"));
                return;
            }
            const section = h("div", { class: "stm-group stm-done-group" });
            section.append(
                h("div", { class: "stm-group-head" }, [
                    h("span", { class: "stm-group-label stm-done-label", text: t("filterLogbook") }),
                    h("span", { class: "stm-group-count", text: String(items.length) }),
                ])
            );
            const list = h("div", { class: "stm-group-items" });
            for (const entry of items) {
                list.append(this.renderCompletedRow(entry.task, entry.date, entry.completedAt));
            }
            section.append(list);
            this.listEl.append(section);
            return;
        }

        let items: TaskItem[];
        if (this.filter === "inbox") items = collectInbox(all, this.today);
        else if (this.filter === "today") items = collectToday(all, this.today, store.settings.showCompleted);
        else if (this.filter === "upcoming") items = collectUpcoming(all, this.today, 30);
        else if (this.filter === "anytime") items = collectAnytime(all, this.today);
        else if (this.filter === "someday") items = collectSomeday(all, this.today);
        else items = collectAll(all, this.today);

        items = items.filter(match);
        if (!store.settings.showCompleted) {
            items = items.filter(i => !i.done);
        }

        const groups = groupItems(items, this.today);
        if (!groups.length) {
            this.renderEmpty(this.query ? t("emptySearch") : this.emptyForFilter());
            return;
        }

        for (const group of groups) {
            const section = h("div", { class: "stm-group" });
            const head = h("div", { class: "stm-group-head" }, [
                h("span", { class: "stm-group-label", text: this.groupLabel(group.key, group.label) }),
                h("span", { class: "stm-group-count", text: String(group.items.length) }),
            ]);
            const body = h("div", { class: "stm-group-items" });
            for (const item of group.items) body.append(this.renderRow(item));
            section.append(head, body);
            this.listEl.append(section);
        }
    }

    private openFilterMenu(): void {
        const t = this.plugin.t;
        document.querySelector(".stm-filter-menu")?.remove();
        const all = this.plugin.store.tasks.filter(x => !x.parentId);
        const menu = h("div", { class: "stm-filter-menu" });
        const items: Array<{ key: Filter; label: string }> = [
            { key: "anytime", label: t("filterAnytime") },
            { key: "someday", label: t("filterSomeday") },
            { key: "logbook", label: t("filterLogbook") },
        ];
        for (const item of items) {
            const row = h("button", {
                class: `stm-filter-menu-item${this.filter === item.key ? " is-active" : ""}`,
            }, [
                h("span", { text: item.label }),
                h("span", { class: "stm-filter-menu-count", text: String(countFor(all, item.key, this.today)) }),
            ]);
            row.addEventListener("click", () => {
                this.filter = item.key;
                menu.remove();
                this.render();
            });
            menu.append(row);
        }
        document.body.append(menu);
        const rect = this.moreFilter.getBoundingClientRect();
        menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
        menu.style.top = `${rect.bottom + 4}px`;
        const close = (ev: MouseEvent) => {
            if (!menu.contains(ev.target as Node) && ev.target !== this.moreFilter) {
                menu.remove();
                document.removeEventListener("mousedown", close, true);
            }
        };
        const escape = (ev: KeyboardEvent) => {
            if (ev.key === "Escape") {
                menu.remove();
                document.removeEventListener("mousedown", close, true);
                document.removeEventListener("keydown", escape, true);
            }
        };
        document.addEventListener("mousedown", close, true);
        document.addEventListener("keydown", escape, true);
    }

    private emptyForFilter(): string {
        const t = this.plugin.t;
        switch (this.filter) {
            case "inbox": return t("emptyInbox");
            case "upcoming": return t("emptyPlanned");
            case "anytime": return t("emptyAnytime");
            case "someday": return t("emptySomeday");
            default: return t("emptyToday");
        }
    }

    private renderCheckins(): void {
        const t = this.plugin.t;
        const store = this.plugin.store;
        const today = this.today;
        this.listEl.innerHTML = "";
        const list = store.checkins.filter(c => !c.archived).sort((a, b) => (a.sort || 0) - (b.sort || 0));
        if (!list.length) {
            this.listEl.append(h("div", { class: "stm-empty" }, [
                h("div", { class: "stm-empty-icon", html: icon("check", 28) }),
                h("div", { class: "stm-empty-text", text: t("checkinEmpty") }),
            ]));
            return;
        }
        const section = h("div", { class: "stm-group stm-checkin-group" });
        const calendarBtn = h("button", { class: "stm-checkin-calendar-btn", html: `${icon("calendar", 13)}<span>${t("checkinCalendar")}</span>` });
        calendarBtn.addEventListener("click", () => this.plugin.openCheckinCalendar());
        section.append(h("div", { class: "stm-group-head" }, [
            h("span", { class: "stm-group-label", text: t("checkins") }),
            h("span", { class: "stm-group-count", text: String(list.length) }),
            h("div", { class: "fn__flex-1" }),
            calendarBtn,
        ]));
        const body = h("div", { class: "stm-group-items" });
        for (const item of list) body.append(this.renderCheckinRow(item, today));
        section.append(body);
        this.listEl.append(section);
    }

    private dateKey(date: Date): string {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    }

    private renderCheckinRow(item: Checkin, today: string): HTMLElement {
        const t = this.plugin.t;
        const row = h("div", { class: "stm-item stm-checkin-row", dataset: { id: item.id } });
        const record = item.records[today];
        const done = !!record?.success;
        const check = h("button", {
            class: `stm-check${done ? " is-checked" : ""}${record && !done ? " is-partial" : ""}`,
            attrs: { "aria-label": t("toggleCheckin") },
            html: icon("check", 12),
        });
        check.style.setProperty("--checkin-color", item.color || "#20b084");
        check.addEventListener("click", ev => {
            ev.stopPropagation();
            const before = this.plugin.store.getCheckin(item.id);
            const updated = this.plugin.store.toggleCheckin(item.id, today);
            void (async () => {
                if (updated && updated.records[today]) await syncCheckinLog(this.plugin, updated, today);
                else if (before) await removeCheckinLog(this.plugin, before, today);
                await this.plugin.store.flush();
            })();
        });
        const main = h("div", { class: "stm-item-main" });
        const title = h("div", { class: "stm-item-title", text: item.title });
        title.addEventListener("click", () => this.plugin.openCheckinDialog(item));
        main.append(title);
        const meta = h("div", { class: "stm-item-meta" });
        let streak = 0;
        const cursor = new Date(`${today}T12:00:00`);
        while (item.records[this.dateKey(cursor)]?.success) {
            streak++;
            cursor.setDate(cursor.getDate() - 1);
        }
        if (record) {
            meta.append(h("span", {
                class: `stm-checkin-progress${done ? " is-done" : ""}`,
                text: `${record.count} 轮 · 目标 ${item.target || 1}${item.unit || "次"}`,
            }));
        }
        if (streak > 0) meta.append(h("span", { class: "stm-checkin-streak", text: t("checkinStreak", streak) }));
        const dots = h("span", { class: "stm-checkin-dots" });
        for (let i = 6; i >= 0; i--) {
            const d = new Date(`${today}T12:00:00`);
            d.setDate(d.getDate() - i);
            const key = this.dateKey(d);
            const r = item.records[key];
            dots.append(h("span", { class: `stm-checkin-dot${r?.success ? " is-on" : r ? " is-partial" : ""}`, title: key }));
        }
        meta.append(dots);
        if (item.blockId) {
            const link = h("span", { class: "stm-meta-link", html: icon("link", 12), title: t("boundTask") });
            link.addEventListener("click", ev => {
                ev.stopPropagation();
                openBoundBlock(this.plugin.app, item.blockId!);
            });
            meta.append(link);
        }
        main.append(meta);
        const more = h("button", { class: "stm-icon-btn", html: icon("more", 16), title: t("more") });
        more.addEventListener("click", ev => {
            ev.stopPropagation();
            const rect = more.getBoundingClientRect();
            showMenu([
                menuItem(t("edit"), "iconEdit", () => this.plugin.openCheckinDialog(item)),
                menuItem(t("delete"), "iconTrashcan", () => {
                    this.plugin.store.deleteCheckin(item.id);
                    void this.plugin.store.flush();
                }),
            ], { x: rect.right, y: rect.bottom });
        });
        row.append(check, main, more);
        return row;
    }

    private renderProjects(): void {
        const t = this.plugin.t;
        const store = this.plugin.store;
        this.listEl.innerHTML = "";
        const groups = groupProjects(store.projects);
        const categoryOrder = new Map(store.getCategories().map((c, i) => [c.name, i]));
        groups.sort((a, b) => (categoryOrder.get(a.category) ?? 9999) - (categoryOrder.get(b.category) ?? 9999));
        if (!groups.length) {
            this.renderProjectsEmpty();
            return;
        }
        for (const group of groups) {
            const section = h("div", { class: "stm-group" });
            const addBtn = h("button", {
                class: "stm-group-add",
                title: t("projectActions"),
                html: icon("plus", 14),
            });
            addBtn.addEventListener("click", ev => {
                ev.stopPropagation();
                const rect = addBtn.getBoundingClientRect();
                showMenu([
                    menuItem(t("newProject"), "iconPlus", () => this.plugin.openProjectDialog(null, group.category)),
                    menuItem(t("manageProjects"), "iconFolder", () => this.plugin.openProjectManager()),
                    menuItem(t("manageCategories"), "iconSettings", () => new CategoryManagerDialog(this.plugin).open()),
                ], { x: rect.left, y: rect.bottom + 4 });
            });
            const head = h("div", { class: "stm-group-head" }, [
                h("span", { class: "stm-category-dot", style: { background: store.categoryColor(group.category) } }),
                h("span", { class: "stm-group-label", text: group.category || t("uncategorized") }),
                h("span", { class: "stm-group-count", text: String(group.projects.length) }),
                h("div", { class: "fn__flex-1" }),
                addBtn,
            ]);
            section.append(head);
            const body = h("div", { class: "stm-group-items" });
            for (const project of group.projects) body.append(this.renderProjectRow(project));
            section.append(body);
            this.listEl.append(section);
        }
    }

    private renderProjectRow(project: Project): HTMLElement {
        const t = this.plugin.t;
        const store = this.plugin.store;
        const tasks = store.tasks.filter(x => x.projectId === project.id && x.status !== "abandoned");
        const total = tasks.length;
        const done = tasks.filter(x => !!x.completedAt).length;
        const percent = total > 0 ? Math.round((done / total) * 100) : 0;
        const status = projectStatus(project, this.today);
        const statusKey =
            status === "upcoming"
                ? "projectStatusUpcoming"
                : status === "ended"
                  ? "projectStatusEnded"
                  : status === "paused"
                    ? "projectStatusPaused"
                    : status === "done"
                      ? "projectStatusDone"
                      : "projectStatusActive";
        const started = projectStartedDays(project, this.today);
        const range = projectDateRange(project);
        const emoji = (project.emoji || "📁").trim() || "📁";

        const card = h("div", {
            class: "stm-project-card",
            title: project.note || t("editProject"),
        });
        card.style.setProperty("--stm-project-color", project.color);

        const statusPill = statusKey
            ? h("span", { class: `stm-project-status stm-status-${status}`, text: t(statusKey) })
            : null;
        const top = h("div", { class: "stm-project-card-top" }, [
            h("span", { class: "stm-project-emoji", text: emoji }),
            h("span", { class: "stm-project-card-name", text: project.name }),
            statusPill,
        ]);

        const badges = h("div", { class: "stm-project-badges" });
        if (started !== null) {
            badges.append(h("span", { class: "stm-started-badge", text: t("projectStartedDays", started) }));
        } else if (project.startDate) {
            badges.append(h("span", { class: "stm-upcoming-badge", text: t("projectStatusUpcoming") }));
        }
        if (project.category) {
            const pill = h("span", { class: "stm-category-pill", text: project.category });
            pill.style.setProperty("--stm-category-color", store.categoryColor(project.category));
            badges.append(pill);
        }
        if (range) {
            badges.append(h("span", { class: "stm-project-date", text: `📅 ${range}` }));
        }

        const progress = h("div", { class: "stm-project-progress" }, [
            h("div", { class: "stm-project-progress-track" }, [
                h("div", { class: "stm-project-progress-fill", style: { width: `${percent}%` } }),
            ]),
            h("span", { class: "stm-project-progress-text", text: `${percent}%` }),
        ]);

        card.append(top, badges);
        if (total > 0) card.append(progress);
        card.addEventListener("click", () => this.plugin.openProjectDialog(project));
        return card;
    }

    private renderProjectsEmpty(): void {
        const t = this.plugin.t;
        const wrap = h("div", { class: "stm-empty" }, [
            h("div", { class: "stm-empty-icon", html: icon("folderPlus", 28) }),
            h("div", { class: "stm-empty-text", text: t("emptyProjects") }),
            h("button", { class: "b3-button b3-button--outline b3-button--small", text: t("newProject") }),
        ]);
        wrap.querySelector("button")?.addEventListener("click", () => this.plugin.openProjectDialog());
        this.listEl.append(wrap);
    }

    private groupLabel(key: string, fallback: string): string {
        const t = this.plugin.t;
        switch (key) {
            case "overdue":
                return t("groupOverdue");
            case "today":
                return t("groupToday");
            case "tomorrow":
                return t("groupTomorrow");
            case "week":
                return t("groupWeek");
            case "later":
                return t("groupLater");
            case "none":
                return t("groupNone");
            case "done":
                return t("completedBadge");
            default:
                return fallback;
        }
    }

    private renderRow(item: TaskItem): HTMLElement {
        const t = this.plugin.t;
        const task = item.task;
        const project = this.plugin.store.getProject(task.projectId);
        const row = h("div", {
            class: `stm-item${item.done ? " is-done" : ""}${item.overdue ? " is-overdue" : ""}`,
            dataset: { id: task.id, date: item.date || "" },
        });

        const check = h("button", {
            class: `stm-check${item.done ? " is-checked" : ""}`,
            attrs: { "aria-label": t("toggleDone") },
            html: icon("check", 12),
        });
        check.addEventListener("click", ev => {
            ev.stopPropagation();
            this.plugin.store.setDone(task.id, item.date);
        });

        const meta: HTMLElement[] = [];
        const children = this.plugin.store.tasks.filter(x => x.parentId === task.id);
        if (children.length) {
            const doneChildren = children.filter(x => !!x.completedAt).length;
            const percent = Math.round((doneChildren / children.length) * 100);
            const badge = h("span", {
                class: "stm-subtask-badge",
                title: `${t("subtasks")} ${doneChildren}/${children.length}`,
            }, [
                h("span", { class: "stm-subtask-ring" }),
                h("span", { text: `${doneChildren}/${children.length}` }),
            ]);
            badge.style.setProperty("--stm-subtask-progress", `${percent}%`);
            meta.push(badge);
        }
        if (item.done) meta.push(h("span", { class: "stm-done-badge", text: t("completedBadge") }));
        if (project) {
            meta.push(
                h("span", { class: "stm-meta-project" }, [
                    h("span", { class: "stm-dot", style: { background: project.color } }),
                    h("span", { text: project.name }),
                ])
            );
        }
        if (item.date) {
            meta.push(
                h("span", {
                    class: "stm-meta-time",
                    text: `${formatDateHuman(item.date, this.today)}${task.startTime ? ` ${task.startTime}` : ""}`,
                })
            );
        }
        if (task.blockId) {
            const link = h("span", { class: "stm-meta-link", html: icon("link", 12), title: t("boundTask") });
            link.addEventListener("click", ev => {
                ev.stopPropagation();
                openBoundBlock(this.plugin.app, task.blockId!);
            });
            meta.push(link);
        }
        if (task.repeat) meta.push(h("span", { class: "stm-meta-repeat", html: icon("repeat", 12) }));
        if (task.priority !== "none") {
            meta.push(h("span", { class: `stm-priority stm-priority-${task.priority}`, title: t("priority_" + task.priority) }));
        }
        if (task.pomodoroCount > 0) {
            meta.push(h("span", { class: "stm-meta-pomodoro", text: `🍅 ${task.pomodoroCount}`, title: t("pomodoroSessions", task.pomodoroCount) }));
        }

        const title = h("div", { class: "stm-item-title", text: task.title });
        title.title = task.blockId ? t("openDocHint") : t("editTask");
        title.addEventListener("click", ev => {
            ev.stopPropagation();
            if (task.blockId) openBoundBlock(this.plugin.app, task.blockId);
            else this.plugin.openTaskDialog({ task });
        });

        const main = h("div", { class: "stm-item-main" }, [
            title,
            meta.length ? h("div", { class: "stm-item-meta" }, meta) : null,
        ]);

        const quickBtn = h("button", { class: "stm-icon-btn stm-row-quick", html: icon("edit", 13), title: t("quickEdit") });
        quickBtn.addEventListener("click", ev => {
            ev.stopPropagation();
            this.openQuickEditor(task, item, quickBtn);
        });

        const timerBtn = h("button", { class: "stm-icon-btn stm-row-timer", html: icon("clock", 14), title: t("pomodoroStart") });
        timerBtn.addEventListener("click", ev => {
            ev.stopPropagation();
            this.plugin.startPomodoro(task.id);
        });

        const more = h("button", { class: "stm-more", html: icon("more", 14), title: t("more") });
        more.addEventListener("click", ev => {
            ev.stopPropagation();
            const rect = more.getBoundingClientRect();
            this.showItemMenu(task, item, { x: rect.left, y: rect.bottom });
        });

        row.addEventListener("click", ev => {
            const target = ev.target as HTMLElement;
            if (target.closest(".stm-check") || target.closest(".stm-more") || target.closest(".stm-row-timer") || target.closest(".stm-row-quick") || target.closest(".stm-item-title")) return;
            this.plugin.openTaskDialog({ task });
        });
        row.addEventListener("contextmenu", ev => {
            ev.preventDefault();
            this.showItemMenu(task, item, { x: ev.clientX, y: ev.clientY });
        });

        row.append(check, main, quickBtn, timerBtn, more);
        return row;
    }

    private closeQuickEditor(): void {
        this.quickEditor?.remove();
        this.quickEditor = null;
        this.quickEditorCleanup?.();
        this.quickEditorCleanup = null;
    }

    private openQuickEditor(task: Task, item: TaskItem, anchor: HTMLElement): void {
        const t = this.plugin.t;
        this.closeQuickEditor();
        const groups = groupProjects(this.plugin.store.projects);
        const projectOptions = groups.map(group => `<optgroup label="${escapeHtml(group.category || t("uncategorized"))}">${group.projects.map(project =>
            `<option value="${escapeHtml(project.id)}" ${project.id === task.projectId ? "selected" : ""}>${escapeHtml(`${project.emoji ? project.emoji + " " : ""}${project.name}`)}</option>`
        ).join("")}</optgroup>`).join("");
        const popover = h("div", { class: "stm-quickbar" });
        popover.innerHTML = `<div class="stm-quickbar-head"><span>${t("quickEdit")}</span><button class="stm-quickbar-close" data-act="close">×</button></div>
  <input class="b3-text-field stm-quickbar-title" data-quick="title" value="${escapeHtml(task.title)}">
  <div class="stm-quickbar-grid">
    <label><span>${t("status")}</span><select class="b3-select" data-quick="status">${["todo", "doing", "done", "abandoned"].map(status => `<option value="${status}" ${task.status === status ? "selected" : ""}>${t("status_" + status)}</option>`).join("")}</select></label>
    <label><span>${t("priority")}</span><select class="b3-select" data-quick="priority">${["none", "low", "medium", "high"].map(priority => `<option value="${priority}" ${task.priority === priority ? "selected" : ""}>${t("priority_" + priority)}</option>`).join("")}</select></label>
    <label><span>${t("startDate")}</span><input class="b3-text-field" type="date" data-quick="date" value="${task.startDate || ""}"></label>
    <label><span>${t("project")}</span><select class="b3-select" data-quick="project"><option value="">${t("noProject")}</option>${projectOptions}</select></label>
    <label><span>${t("someday")}</span><select class="b3-select" data-quick="someday"><option value="false" ${!task.someday ? "selected" : ""}>${t("somedayNo")}</option><option value="true" ${task.someday ? "selected" : ""}>${t("somedayYes")}</option></select></label>
  </div>
  <div class="stm-quickbar-actions"><button class="b3-button b3-button--cancel" data-act="detail">${t("editTask")}</button><div class="fn__flex-1"></div><button class="b3-button b3-button--text" data-act="save">${t("save")}</button></div>`;
        document.body.append(popover);
        this.quickEditor = popover;
        const rect = anchor.getBoundingClientRect();
        const width = popover.offsetWidth || 300;
        let left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        let top = rect.bottom + 6;
        if (top + popover.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - popover.offsetHeight - 6);
        popover.style.left = `${left}px`;
        popover.style.top = `${top}px`;
        const close = () => this.closeQuickEditor();
        popover.querySelector('[data-act="close"]')?.addEventListener("click", close);
        popover.querySelector('[data-act="detail"]')?.addEventListener("click", () => {
            close();
            this.plugin.openTaskDialog({ task });
        });
        popover.querySelector('[data-act="save"]')?.addEventListener("click", () => {
            const title = popover.querySelector<HTMLInputElement>('[data-quick="title"]')?.value.trim() || task.title;
            const status = (popover.querySelector<HTMLSelectElement>('[data-quick="status"]')?.value || task.status) as Task["status"];
            const priority = (popover.querySelector<HTMLSelectElement>('[data-quick="priority"]')?.value || task.priority) as Task["priority"];
            const projectId = popover.querySelector<HTMLSelectElement>('[data-quick="project"]')?.value || null;
            const date = popover.querySelector<HTMLInputElement>('[data-quick="date"]')?.value || null;
            const someday = popover.querySelector<HTMLSelectElement>('[data-quick="someday"]')?.value === "true";
            const patch: Partial<Task> = { title, status, priority, projectId, startDate: date, someday };
            if (status === "done" && !task.completedAt) patch.completedAt = Date.now();
            else if (status !== "done" && task.completedAt) patch.completedAt = null;
            if (status === "abandoned") patch.completedAt = null;
            this.plugin.store.updateTask(task.id, patch);
            if (task.blockId && date && date !== task.startDate) {
                void moveBlockUnderDate(task.blockId, date, this.plugin.store.settings.dateHeadingLevel);
            }
            void this.plugin.store.flush();
            close();
        });
        const onDown = (ev: MouseEvent) => {
            if (this.quickEditor && !this.quickEditor.contains(ev.target as Node) && !anchor.contains(ev.target as Node)) close();
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key === "Escape") close();
        };
        document.addEventListener("mousedown", onDown, true);
        document.addEventListener("keydown", onKey, true);
        this.quickEditorCleanup = () => {
            document.removeEventListener("mousedown", onDown, true);
            document.removeEventListener("keydown", onKey, true);
        };
    }

    private renderCompletedRow(task: Task, date: string | null, completedAt: number): HTMLElement {
        const t = this.plugin.t;
        const row = h("div", { class: "stm-item is-done", dataset: { id: task.id, date: date || "" } });
        const check = h("button", { class: "stm-check is-checked", html: icon("check", 12) });
        check.addEventListener("click", ev => {
            ev.stopPropagation();
            this.plugin.store.setDone(task.id, date);
        });
        const title = h("div", { class: "stm-item-title", text: task.title });
        title.title = task.blockId ? t("openDocHint") : t("editTask");
        title.addEventListener("click", ev => {
            ev.stopPropagation();
            if (task.blockId) openBoundBlock(this.plugin.app, task.blockId);
            else this.plugin.openTaskDialog({ task });
        });
        const main = h("div", { class: "stm-item-main" }, [
            title,
            h("div", { class: "stm-item-meta" }, [
                h("span", { class: "stm-done-badge", text: t("completedBadge") }),
                h("span", { text: formatRelativeTime(completedAt) }),
            ]),
        ]);
        const timerBtn = h("button", { class: "stm-icon-btn stm-row-timer", html: icon("clock", 14), title: t("pomodoroStart") });
        timerBtn.addEventListener("click", ev => {
            ev.stopPropagation();
            this.plugin.startPomodoro(task.id);
        });
        const more = h("button", { class: "stm-more", html: icon("more", 14) });
        more.addEventListener("click", ev => {
            ev.stopPropagation();
            const rect = more.getBoundingClientRect();
            this.showItemMenu(task, { task, date, key: task.id, done: true, overdue: false, isRepeat: !!task.repeat }, {
                x: rect.left,
                y: rect.bottom,
            });
        });
        row.addEventListener("click", ev => {
            const target = ev.target as HTMLElement;
            if (target.closest(".stm-check") || target.closest(".stm-more") || target.closest(".stm-row-timer") || target.closest(".stm-item-title")) return;
            this.plugin.openTaskDialog({ task });
        });
        row.append(check, main, timerBtn, more);
        return row;
    }

    private showItemMenu(task: Task, item: TaskItem, pos: { x: number; y: number }): void {
        const t = this.plugin.t;
        const items = [
            menuItem(t("edit"), "iconEdit", () => this.plugin.openTaskDialog({ task })),
            menuItem(item.done ? t("markUndone") : t("markDone"), "iconCheck", () =>
                this.plugin.store.setDone(task.id, item.date)
            ),
        ];
        items.push(menuItem(task.someday ? t("moveOutSomeday") : t("moveToSomeday"), "iconClock", () => {
            this.plugin.store.updateTask(task.id, { someday: !task.someday });
            void this.plugin.store.flush();
        }));
        if (task.blockId) {
            items.push(menuItem(t("openNote"), "iconOpen", () => openBoundBlock(this.plugin.app, task.blockId!)));
        }
        items.push(menuItem(t("pomodoroStart"), "iconClock", () => this.plugin.startPomodoro(task.id)));
        items.push({
            label: "-",
            icon: "",
            click: () => undefined,
        } as any);
        items.push(
            menuItem(t("delete"), "iconTrashcan", () => {
                void this.removeTask(task);
            })
        );
        showMenu(items, pos);
    }

    private removeTask(task: Task): void {
        const doDelete = () => {
            void deleteTaskWithCleanup(this.plugin.store, task.id).then(() => {
                showMessage(this.plugin.t("deleted"), 2000, "info");
            });
        };
        if (this.plugin.store.settings.confirmDelete) {
            confirm(this.plugin.t("deleteTaskTitle"), this.plugin.t("confirmDelete"), doDelete);
        } else {
            doDelete();
        }
    }

    private renderEmpty(text: string): void {
        const t = this.plugin.t;
        const wrap = h("div", { class: "stm-empty" }, [
            h("div", { class: "stm-empty-icon", html: icon("inbox", 28) }),
            h("div", { class: "stm-empty-text", text }),
            h("button", { class: "b3-button b3-button--outline b3-button--small", text: t("newTask") }),
        ]);
        wrap.querySelector("button")?.addEventListener("click", () => this.plugin.openTaskDialog({ date: this.today }));
        this.listEl.append(wrap);
    }
}
