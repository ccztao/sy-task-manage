import { confirm, showMessage } from "siyuan";
import type STMPlugin from "../index";
import type { Checkin, CustomFilter, Project, Task, TaskItem } from "../types";
import type { Filter } from "../domain/tasks";
import { collectAll, collectAnytime, collectCompleted, collectCustomFilter, collectInbox, collectSomeday, collectToday, collectUpcoming, countFor, groupItems } from "../domain/tasks";
import { occurrenceTask } from "../domain/repeat";
import { addDays, formatDateHuman, formatRelativeTime, logicalToday } from "../domain/date";
import { parseQuickAdd } from "../domain/quickAdd";
import { categoryColor, groupProjects, projectDateRange, projectStartedDays, projectStatus } from "../domain/projects";
import { h } from "../ui/dom";
import { icon } from "../ui/icons";
import { showMenu, menuItem } from "../ui/menu";
import { openBoundBlock } from "../api";
import { deleteTaskWithCleanup } from "../integration/blockBinding";
import { syncCompletionToBlock } from "../integration/blockSync";
import { convertParentToTaskList } from "../integration/subtasks";

import { syncCheckinLog, removeCheckinLog } from "../integration/checkinLog";
import { CategoryManagerDialog } from "../dialogs/CategoryManagerDialog";
import { CustomFilterDialog } from "../dialogs/CustomFilterDialog";
import { getPendingWriteCount, onPendingWritesChange, retryPendingWritesNow } from "../integration/blockWriteRecovery";

type PanelView = "tasks" | "projects" | "checkins";

export class TaskPanel {
    private root: HTMLElement;
    private listEl!: HTMLElement;
    private filtersEl!: HTMLElement;
    private filterHintEl!: HTMLElement;
    private smartListsEl!: HTMLElement;
    private inputStackEl!: HTMLElement;
    private searchWrap!: HTMLElement;
    private searchInput!: HTMLInputElement;
    private quickWrap!: HTMLElement;
    private quickInput!: HTMLInputElement;
    private addBtn!: HTMLButtonElement;
    private viewButtons = new Map<PanelView, HTMLElement>();
    private filter: Filter = "today";
    /** 选中的已保存筛选；与 filter 互斥 */
    private customFilterId: string | null = null;
    private customFiltersEl!: HTMLElement;
    private filterPopoverEl: HTMLElement | null = null;
    private filterPopoverCleanup: (() => void) | null = null;
    private categoryOf = (projectId: string | null): string => this.plugin.store.getProject(projectId)?.category || "";
    private view: PanelView = "tasks";
    private query = "";
    private renderLimit = 80;
    private today = "";
    private unsub: (() => void) | null = null;
    private unsubPendingWrites: (() => void) | null = null;
    private syncStatusBtn!: HTMLButtonElement;
    private retryingWrites = false;
    private timer: number | null = null;

    constructor(private el: HTMLElement, private plugin: STMPlugin) {
        this.root = el;
    }

    mount(): void {
        this.today = logicalToday(this.plugin.store.settings.dayStartTime);
        this.build();
        this.unsub = this.plugin.store.onChange(() => this.render());
        this.unsubPendingWrites = onPendingWritesChange(() => this.updateSyncStatus());
        this.timer = window.setInterval(() => {
            const next = logicalToday(this.plugin.store.settings.dayStartTime);
            if (next !== this.today) {
                this.today = next;
                this.render();
            }
        }, 60_000);
        this.render();
        this.updateSyncStatus();
    }

    destroy(): void {
        this.closeFilterPopover();
        this.unsub?.();
        this.unsub = null;
        this.unsubPendingWrites?.();
        this.unsubPendingWrites = null;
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
        this.syncStatusBtn = h("button", {
            class: "stm-sync-status",
            attrs: { title: t("pendingWritesHint") },
            html: `${icon("repeat", 12)}<span></span>`,
        }) as HTMLButtonElement;
        this.syncStatusBtn.hidden = true;
        this.syncStatusBtn.addEventListener("click", async () => {
            if (this.retryingWrites) return;
            this.retryingWrites = true;
            this.updateSyncStatus();
            try {
                const remaining = await retryPendingWritesNow(this.plugin);
                showMessage(remaining > 0 ? t("pendingWritesRemain", remaining) : t("pendingWritesDone"), 2600, "info");
            } finally {
                this.retryingWrites = false;
                this.updateSyncStatus();
            }
        });
        const header = h("div", { class: "stm-header" }, [
            switchEl,
            statsBtn,
            h("div", { class: "stm-header-actions" }, [this.syncStatusBtn, this.addBtn]),
        ]);

        this.filtersEl = h("div", { class: "stm-filters" });
        const filters: Array<{ key: Filter; label: string }> = [
            { key: "today", label: t("filterToday") },
            { key: "inbox", label: t("filterInbox") },
            { key: "upcoming", label: t("filterPlanned") },
            { key: "anytime", label: t("filterAnytime") },
            { key: "someday", label: t("filterSomeday") },
            { key: "logbook", label: t("filterLogbook") },
        ];
        const filterHints: Partial<Record<Filter, string>> = {
            inbox: "smartListHintInbox",
            anytime: "smartListHintAnytime",
            someday: "smartListHintSomeday",
        };
        for (const f of filters) {
            const hintKey = filterHints[f.key];
            const btn = h("button", { class: "stm-filter", dataset: { filter: f.key }, attrs: hintKey ? { title: t(hintKey) } : {} }, [
                h("span", { class: "stm-filter-label", text: f.label }),
                h("span", { class: "stm-filter-count" }),
            ]);
            btn.addEventListener("click", () => {
                this.filter = f.key;
                this.customFilterId = null;
                this.renderLimit = 80;
                this.render();
            });
            this.filtersEl.append(btn);
        }

        this.searchWrap = h("div", { class: "stm-search" }, [
            h("span", { class: "stm-search-icon", html: icon("search", 14) }),
            h("input", { class: "b3-text-field stm-search-input", attrs: { placeholder: t("searchPlaceholder") } }),
        ]);
        this.searchInput = this.searchWrap.querySelector("input") as HTMLInputElement;
        this.searchInput.addEventListener("input", () => {
            this.query = this.searchInput.value.trim().toLowerCase();
            this.renderLimit = 80;
            this.render();
        });

        const fullCreateBtn = h("button", {
            class: "stm-quick-icon stm-quick-full-create",
            title: t("newTaskFull"),
            html: icon("plus", 13),
        });
        fullCreateBtn.addEventListener("click", ev => {
            ev.stopPropagation();
            this.onAdd();
        });
        this.quickWrap = h("div", { class: "stm-quick-add" }, [
            fullCreateBtn,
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

        this.customFiltersEl = h("div", { class: "stm-custom-filters" });
        this.smartListsEl = h("div", { class: "stm-smart-lists" }, [this.filtersEl, this.customFiltersEl]);
        this.inputStackEl = h("div", { class: "stm-input-stack" }, [this.searchWrap, this.quickWrap]);
        this.filterHintEl = h("div", { class: "stm-smart-hint" });
        this.root.append(header, viewbar, this.smartListsEl, this.filterHintEl, this.inputStackEl, this.listEl);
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
        const isTasks = this.view === "tasks";
        this.smartListsEl.hidden = !isTasks;
        this.filterHintEl.hidden = !isTasks;
        this.inputStackEl.hidden = !isTasks;
        this.filtersEl.hidden = !isTasks;
        this.searchWrap.hidden = !isTasks;
        this.quickWrap.hidden = !isTasks;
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
        this.customFilterId = null;
        this.filter = parsed.date && parsed.date <= this.today ? "today" : parsed.date ? "upcoming" : "inbox";
        showMessage(this.plugin.t("quickAddCreated", task.title), 2500, "info");
        this.render();
    }

    private onAdd(): void {
        if (this.view === "projects") this.plugin.openProjectDialog();
        else if (this.view === "checkins") this.plugin.openCheckinDialog();
        else this.plugin.openTaskDialog({ date: this.today });
    }

    private updateSyncStatus(): void {
        const count = getPendingWriteCount();
        this.syncStatusBtn.hidden = count === 0 && !this.retryingWrites;
        if (this.retryingWrites) {
            this.syncStatusBtn.textContent = this.plugin.t("retryingWrites");
            this.syncStatusBtn.disabled = true;
            return;
        }
        this.syncStatusBtn.disabled = false;
        const label = this.syncStatusBtn.querySelector("span");
        if (label) label.textContent = count > 0 ? this.plugin.t("pendingWritesShort", count) : "";
        this.syncStatusBtn.title = this.plugin.t("pendingWritesHint");
    }

    private render(): void {
        if (!this.listEl) return;
        this.closeFilterPopover();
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

    private renderFilterEntry(all: Task[], current?: CustomFilter): void {
        const t = this.plugin.t;
        this.customFiltersEl.innerHTML = "";
        const count = current ? collectCustomFilter(all, current, this.today, this.categoryOf).length : 0;
        const btn = h("button", {
            class: `stm-filter-entry-btn${current ? " is-active" : ""}`,
            attrs: { "aria-haspopup": "menu" },
        });
        btn.append(
            h("span", { class: "stm-filter-entry-icon", html: icon("filter", 13) }),
            h("span", { class: "stm-filter-entry-label", text: current ? `${t("filterEntry")} · ${current.name}` : t("filterEntry") }),
        );
        if (current) btn.append(h("span", { class: "stm-filter-entry-count", text: String(count) }));
        btn.append(h("span", { class: "stm-filter-entry-chevron", text: "⌄" }));
        btn.addEventListener("click", ev => {
            ev.stopPropagation();
            if (this.filterPopoverEl) {
                this.closeFilterPopover();
                return;
            }
            this.openFilterPopover(btn, all, current);
        });
        this.customFiltersEl.append(btn);
    }

    private openFilterPopover(anchor: HTMLElement, all: Task[], current?: CustomFilter): void {
        const t = this.plugin.t;
        const defs = this.plugin.store.settings.customFilters || [];
        const pop = h("div", { class: "stm-filter-popover", attrs: { role: "menu" } });
        pop.append(h("div", { class: "stm-filter-popover-title", text: t("savedFilters") }));
        if (current) {
            const clear = h("button", { class: "stm-filter-popover-clear", text: t("clearFilter") });
            clear.addEventListener("click", () => {
                this.customFilterId = null;
                this.filter = "today";
                this.renderLimit = 80;
                this.closeFilterPopover();
                this.render();
            });
            pop.append(clear);
        }
        if (!defs.length) {
            pop.append(h("div", { class: "stm-filter-popover-empty", text: t("noSavedFilters") }));
        }
        for (const f of defs) {
            const count = collectCustomFilter(all, f, this.today, this.categoryOf).length;
            const row = h("div", { class: `stm-filter-popover-row${current?.id === f.id ? " is-active" : ""}` });
            const main = h("button", { class: "stm-filter-popover-main" });
            main.append(
                h("span", { class: "stm-filter-popover-check", text: current?.id === f.id ? "✓" : "" }),
                h("span", { class: "stm-filter-popover-name", text: f.name }),
                h("span", { class: "stm-filter-popover-count", text: String(count) }),
            );
            main.addEventListener("click", () => {
                this.customFilterId = f.id;
                this.filter = "all";
                this.renderLimit = 80;
                this.closeFilterPopover();
                this.render();
            });
            const edit = h("button", { class: "stm-filter-popover-action", title: t("editCustomFilter"), html: icon("edit", 13) });
            edit.addEventListener("click", ev => {
                ev.stopPropagation();
                this.closeFilterPopover();
                this.openCustomFilterDialog(f);
            });
            const del = h("button", { class: "stm-filter-popover-action is-danger", title: t("customFilterDelete"), html: icon("trashcan", 13) });
            del.addEventListener("click", ev => {
                ev.stopPropagation();
                this.closeFilterPopover();
                this.deleteCustomFilter(f);
            });
            row.append(main, edit, del);
            pop.append(row);
        }
        const add = h("button", { class: "stm-filter-popover-new", text: `＋ ${t("newCustomFilter")}` });
        add.addEventListener("click", () => {
            this.closeFilterPopover();
            this.openCustomFilterDialog(null);
        });
        pop.append(add);

        document.body.append(pop);
        this.filterPopoverEl = pop;
        const rect = anchor.getBoundingClientRect();
        const width = Math.max(238, Math.min(320, rect.width + 30));
        let left = rect.left;
        if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
        let top = rect.bottom + 4;
        if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - pop.offsetHeight - 4);
        pop.style.left = `${Math.max(8, left)}px`;
        pop.style.top = `${top}px`;
        pop.style.width = `${width}px`;

        const onDown = (ev: MouseEvent) => {
            if (!pop.contains(ev.target as Node) && ev.target !== anchor && !anchor.contains(ev.target as Node)) {
                this.closeFilterPopover();
            }
        };
        const onKey = (ev: KeyboardEvent) => {
            if (ev.key === "Escape") this.closeFilterPopover();
        };
        const onScroll = (ev: Event) => {
            if (ev.target instanceof Node && pop.contains(ev.target)) return;
            this.closeFilterPopover();
        };
        document.addEventListener("mousedown", onDown, true);
        document.addEventListener("keydown", onKey, true);
        window.addEventListener("scroll", onScroll, true);
        this.filterPopoverCleanup = () => {
            document.removeEventListener("mousedown", onDown, true);
            document.removeEventListener("keydown", onKey, true);
            window.removeEventListener("scroll", onScroll, true);
        };
    }

    private closeFilterPopover(): void {
        this.filterPopoverCleanup?.();
        this.filterPopoverCleanup = null;
        this.filterPopoverEl?.remove();
        this.filterPopoverEl = null;
    }

    private openCustomFilterDialog(existing: CustomFilter | null): void {
        new CustomFilterDialog(this.plugin, existing, id => {
            this.customFilterId = id;
            this.filter = "all";
            this.renderLimit = 80;
            this.render();
        }).open();
    }

    private deleteCustomFilter(filter: CustomFilter): void {
        const t = this.plugin.t;
        confirm(t("customFilterDelete"), t("customFilterDeleteConfirm"), () => {
            const next = (this.plugin.store.settings.customFilters || []).filter(f => f.id !== filter.id);
            this.plugin.store.updateSettings({ customFilters: next });
            void this.plugin.store.flush();
            if (this.customFilterId === filter.id) {
                this.customFilterId = null;
                this.filter = "today";
            }
            this.render();
        });
    }

    private renderTasks(): void {
        const t = this.plugin.t;
        const store = this.plugin.store;
        const all = store.tasks.filter(x => !x.parentId);

        let customFilter = this.customFilterId
            ? (store.settings.customFilters || []).find(f => f.id === this.customFilterId)
            : undefined;
        if (this.customFilterId && !customFilter) {
            this.customFilterId = null;
            this.filter = "today";
        }
        this.renderFilterEntry(all, customFilter);
        const usingCustom = !!customFilter;

        for (const btn of Array.from(this.filtersEl.querySelectorAll<HTMLElement>(".stm-filter[data-filter]"))) {
            const key = btn.dataset.filter as Filter;
            btn.classList.toggle("is-active", !usingCustom && key === this.filter);
            const countEl = btn.querySelector(".stm-filter-count");
            const count = countFor(all, key, this.today);
            if (countEl) countEl.textContent = count > 0 ? String(count) : "";
        }

        const hintKey = this.filter === "inbox" ? "smartListHintInbox"
            : this.filter === "anytime" ? "smartListHintAnytime"
            : this.filter === "someday" ? "smartListHintSomeday" : "";
        const hintText = !usingCustom && hintKey ? t(hintKey) : "";
        this.filterHintEl.textContent = hintText;
        this.filterHintEl.hidden = !hintText;

        this.listEl.innerHTML = "";
        const match = (item: TaskItem) => !this.query || item.task.title.toLowerCase().includes(this.query);

        if (!usingCustom && (this.filter === "logbook" || this.filter === "done")) {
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
            const shown = items.slice(0, this.renderLimit);
            for (const entry of shown) {
                list.append(this.renderCompletedRow(entry.task, entry.date, entry.completedAt));
            }
            section.append(list);
            this.listEl.append(section);
            this.appendLoadMore(this.listEl, items.length, shown.length);
            return;
        }

        let items: TaskItem[];
        if (usingCustom && customFilter) items = collectCustomFilter(all, customFilter, this.today, this.categoryOf);
        else if (this.filter === "inbox") items = collectInbox(all, this.today);
        else if (this.filter === "today") items = collectToday(all, this.today, store.settings.showCompleted);
        else if (this.filter === "upcoming") items = collectUpcoming(all, this.today, 30);
        else if (this.filter === "anytime") items = collectAnytime(all, this.today);
        else if (this.filter === "someday") items = collectSomeday(all, this.today);
        else items = collectAll(all, this.today);

        items = items.filter(match);
        if (!store.settings.showCompleted) {
            items = items.filter(i => !i.done);
        }

        const shown = items.slice(0, this.renderLimit);
        const groups = groupItems(shown, this.today);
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
        this.appendLoadMore(this.listEl, items.length, shown.length);
    }

    private appendLoadMore(container: HTMLElement, total: number, shown: number): void {
        if (total <= shown) return;
        const button = h("button", {
            class: "stm-load-more",
            text: this.plugin.t("showMoreTasks", total - shown),
        });
        button.addEventListener("click", () => {
            this.renderLimit += 80;
            this.render();
        });
        container.append(button);
    }

    private emptyForFilter(): string {
        const t = this.plugin.t;
        if (this.customFilterId) return t("emptyCustomFilter");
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
        const tasksByProject = new Map<string, Task[]>();
        for (const task of store.tasks) {
            if (!task.projectId || task.status === "abandoned") continue;
            const list = tasksByProject.get(task.projectId);
            if (list) list.push(task);
            else tasksByProject.set(task.projectId, [task]);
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
            for (const project of group.projects) body.append(this.renderProjectRow(project, tasksByProject.get(project.id) || []));
            section.append(body);
            this.listEl.append(section);
        }
    }

    private renderProjectRow(project: Project, tasks: Task[]): HTMLElement {
        const t = this.plugin.t;
        const store = this.plugin.store;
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
            case "pinned":
                return t("groupPinned");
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
        const baseTask = item.task;
        const occurrenceDate = item.isRepeat && item.date ? item.date : undefined;
        const task = occurrenceDate ? occurrenceTask(baseTask, occurrenceDate) : baseTask;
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
            const next = this.plugin.store.setDone(baseTask.id, item.date);
            if (next) syncCompletionToBlock(this.plugin, next);
        });

        const meta: HTMLElement[] = [];
        const children = this.plugin.store.getChildren(task.id);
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
        if (task.pinned) {
            meta.push(h("span", { class: "stm-meta-pinned", html: icon("pin", 12), title: t("pinned") }));
        }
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
            else this.plugin.openTaskDialog({ task: baseTask, occurrenceDate });
        });

        const main = h("div", { class: "stm-item-main" }, [
            title,
            meta.length ? h("div", { class: "stm-item-meta" }, meta) : null,
        ]);

        const more = h("button", { class: "stm-more", html: icon("more", 14), title: t("more") });
        more.addEventListener("click", ev => {
            ev.stopPropagation();
            const rect = more.getBoundingClientRect();
            this.showItemMenu(task, item, { x: rect.left, y: rect.bottom });
        });

        row.addEventListener("click", ev => {
            const target = ev.target as HTMLElement;
            if (target.closest(".stm-check") || target.closest(".stm-more") || target.closest(".stm-row-timer") || target.closest(".stm-row-quick") || target.closest(".stm-item-title")) return;
            this.plugin.openTaskDialog({ task: baseTask, occurrenceDate });
        });
        row.addEventListener("contextmenu", ev => {
            ev.preventDefault();
            this.showItemMenu(task, item, { x: ev.clientX, y: ev.clientY });
        });

        row.append(check, main, more);
        return row;
    }

    private renderCompletedRow(task: Task, date: string | null, completedAt: number): HTMLElement {
        const t = this.plugin.t;
        const occurrenceDate = task.repeat && date ? date : undefined;
        const row = h("div", { class: "stm-item is-done", dataset: { id: task.id, date: date || "" } });
        const check = h("button", { class: "stm-check is-checked", html: icon("check", 12) });
        check.addEventListener("click", ev => {
            ev.stopPropagation();
            const next = this.plugin.store.setDone(task.id, date);
            if (next) syncCompletionToBlock(this.plugin, next);
        });
        const title = h("div", { class: "stm-item-title", text: task.title });
        title.title = task.blockId ? t("openDocHint") : t("editTask");
        title.addEventListener("click", ev => {
            ev.stopPropagation();
            if (task.blockId) openBoundBlock(this.plugin.app, task.blockId);
            else this.plugin.openTaskDialog({ task, occurrenceDate });
        });
        const main = h("div", { class: "stm-item-main" }, [
            title,
            h("div", { class: "stm-item-meta" }, [
                h("span", { class: "stm-done-badge", text: t("completedBadge") }),
                h("span", { text: formatRelativeTime(completedAt) }),
            ]),
        ]);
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
        row.append(check, main, more);
        return row;
    }

    private showItemMenu(task: Task, item: TaskItem, pos: { x: number; y: number }): void {
        const t = this.plugin.t;
        const items = [
            menuItem(t("edit"), "iconEdit", () => this.plugin.openTaskDialog({ task, occurrenceDate: task.repeat && item.date ? item.date : undefined })),
            ...(task.repeat ? [menuItem(t("editSeries"), "iconEdit", () => this.plugin.openTaskDialog({ task }))] : []),
            menuItem(item.done ? t("markUndone") : t("markDone"), "iconCheck", () => {
                const next = this.plugin.store.setDone(task.id, item.date);
                if (next) syncCompletionToBlock(this.plugin, next);
            }),
        ];
        if (!task.parentId) {
            items.push(menuItem(task.pinned ? t("unpinTask") : t("pinTask"), "", () => {
                this.plugin.store.updateTask(task.id, { pinned: !task.pinned });
                void this.plugin.store.flush();
            }));
        }
        if (task.blockId && !task.parentId) {
            items.push(menuItem(t("convertTaskToChecklist"), "iconCheck", () => void this.convertTaskToChecklist(task)));
        }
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

    private async convertTaskToChecklist(task: Task): Promise<void> {
        if (!task.blockId) return;
        const ok = await convertParentToTaskList(this.plugin.store, task);
        if (ok) await this.plugin.store.flush();
        showMessage(this.plugin.t(ok ? "convertedParentList" : "convertTaskToChecklistFailed"), 3000, ok ? "info" : "error");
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

    private openNewFromFilter(): void {
        if (this.filter === "inbox") {
            this.plugin.openTaskDialog({ date: null });
        } else if (this.filter === "anytime") {
            this.plugin.openTaskDialog({ date: null, anytime: true });
        } else if (this.filter === "someday") {
            this.plugin.openTaskDialog({ date: null, someday: true });
        } else if (this.filter === "upcoming") {
            this.plugin.openTaskDialog({ date: addDays(this.today, 1) });
        } else {
            this.plugin.openTaskDialog({ date: this.today });
        }
    }

    private renderEmpty(text: string): void {
        const t = this.plugin.t;
        const wrap = h("div", { class: "stm-empty" }, [
            h("div", { class: "stm-empty-icon", html: icon("inbox", 28) }),
            h("div", { class: "stm-empty-text", text }),
            h("button", { class: "b3-button b3-button--outline b3-button--small", text: t("newTask") }),
        ]);
        wrap.querySelector("button")?.addEventListener("click", () => this.openNewFromFilter());
        this.listEl.append(wrap);
    }
}
