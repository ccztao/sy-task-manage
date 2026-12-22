import { Dialog, showMessage } from "siyuan";
import type STMPlugin from "../index";
import type { CustomFilter, CustomFilterDate, Priority, TaskStatus } from "../types";
import { dialogWidth, escapeHtml } from "../ui/dom";

const PRIORITIES: Priority[] = ["high", "medium", "low", "none"];
const STATUSES: TaskStatus[] = ["todo", "doing", "done", "abandoned"];
const DATE_OPTIONS: Array<{ value: CustomFilterDate; key: string }> = [
    { value: "any", key: "customFilterDateAny" },
    { value: "today", key: "customFilterDateToday" },
    { value: "upcoming", key: "customFilterDateUpcoming" },
    { value: "overdue", key: "customFilterDateOverdue" },
    { value: "nodate", key: "customFilterDateNoDate" },
];

function newId(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return `cf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
}

export class CustomFilterDialog {
    private dialog: Dialog | null = null;

    constructor(
        private plugin: STMPlugin,
        private editing: CustomFilter | null = null,
        private onSaved?: (id: string) => void,
    ) {}

    open(): void {
        const t = this.plugin.t;
        const store = this.plugin.store;
        const categories = [...new Set([
            ...store.getCategories().map(c => c.name),
            ...store.projects.map(p => (p.category || "").trim()).filter(Boolean),
            ...(this.editing?.categories || []),
        ])];
        const projects = [...store.projects].sort((a, b) => (a.sort || 0) - (b.sort || 0));
        const projectIds = new Set([...projects.map(p => p.id), ...(this.editing?.projectIds || [])]);
        const existing = this.editing;
        const categoryOptions = categories.length
            ? categories.map(category => `<label class="stm-cf-option"><input type="checkbox" data-cf-category value="${escapeHtml(category)}" ${existing?.categories.includes(category) ? "checked" : ""}><span>${escapeHtml(category)}</span></label>`).join("")
            : `<div class="stm-cf-empty">${escapeHtml(t("customFilterNoCategories"))}</div>`;
        const projectOptions = projectIds.size
            ? [...projectIds].map(id => {
                const name = store.getProject(id)?.name || id;
                return `<label class="stm-cf-option"><input type="checkbox" data-cf-project value="${escapeHtml(id)}" ${existing?.projectIds.includes(id) ? "checked" : ""}><span>${escapeHtml(name)}</span></label>`;
            }).join("")
            : `<div class="stm-cf-empty">${escapeHtml(t("customFilterNoProjects"))}</div>`;
        const priorityOptions = PRIORITIES.map(p => `<label class="stm-cf-option"><input type="checkbox" data-cf-priority value="${p}" ${existing?.priorities.includes(p) ? "checked" : ""}><span>${t("priority_" + p)}</span></label>`).join("");
        const statusOptions = STATUSES.map(s => `<label class="stm-cf-option"><input type="checkbox" data-cf-status value="${s}" ${existing?.statuses?.includes(s) ? "checked" : ""}><span>${t("status_" + s)}</span></label>`).join("");
        const dateValue: CustomFilterDate = existing?.date || "any";
        const dateOptions = DATE_OPTIONS.map(o => `<option value="${o.value}" ${o.value === dateValue ? "selected" : ""}>${t(o.key)}</option>`).join("");

        this.dialog = new Dialog({
            title: t(existing ? "editCustomFilter" : "newCustomFilter"),
            width: dialogWidth(560),
            content: `<div class="b3-dialog__content stm-dialog stm-custom-filter-dialog">
  <label class="stm-field">
    <span>${t("customFilterName")}</span>
    <input class="b3-text-field" data-cf-name maxlength="40" value="${escapeHtml(existing?.name || "")}" placeholder="${t("customFilterNamePlaceholder")}" spellcheck="false">
  </label>
  <div class="stm-cf-section">
    <div class="stm-cf-section-title">${t("customFilterCategories")} <small>${t("customFilterMatchAny")}</small></div>
    <div class="stm-cf-options">${categoryOptions}</div>
  </div>
  <div class="stm-cf-section">
    <div class="stm-cf-section-title">${t("customFilterProjects")} <small>${t("customFilterMatchAny")}</small></div>
    <div class="stm-cf-options">${projectOptions}</div>
  </div>
  <div class="stm-cf-section">
    <div class="stm-cf-section-title">${t("customFilterPriorities")} <small>${t("customFilterMatchAny")}</small></div>
    <div class="stm-cf-options">${priorityOptions}</div>
  </div>
  <div class="stm-cf-section">
    <div class="stm-cf-section-title">${t("customFilterStatuses")} <small>${t("customFilterStatusesHint")}</small></div>
    <div class="stm-cf-options">${statusOptions}</div>
  </div>
  <label class="stm-field">
    <span>${t("customFilterDate")}</span>
    <select class="b3-select" data-cf-date>${dateOptions}</select>
  </label>
  <div class="stm-cf-hint">${t("customFilterHint")}</div>
</div>
<div class="b3-dialog__action">
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <button class="b3-button b3-button--text" data-act="save">${t("save")}</button>
</div>`,
            destroyCallback: () => {
                this.dialog = null;
            },
        });
        const el = this.dialog.element;
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.dialog?.destroy());
        el.querySelector('[data-act="save"]')?.addEventListener("click", () => this.save());
        el.querySelector<HTMLInputElement>("[data-cf-name]")?.focus();
    }

    private save(): void {
        if (!this.dialog) return;
        const t = this.plugin.t;
        const store = this.plugin.store;
        const el = this.dialog.element;
        const name = el.querySelector<HTMLInputElement>("[data-cf-name]")?.value.trim() || "";
        if (!name) {
            showMessage(t("customFilterNameRequired"), 2800, "error");
            return;
        }
        const duplicate = (store.settings.customFilters || []).some(f => f.id !== this.editing?.id && f.name.toLowerCase() === name.toLowerCase());
        if (duplicate) {
            showMessage(t("customFilterNameDuplicate"), 2800, "error");
            return;
        }
        const categories = Array.from(el.querySelectorAll<HTMLInputElement>("[data-cf-category]:checked")).map(x => x.value);
        const projectIds = Array.from(el.querySelectorAll<HTMLInputElement>("[data-cf-project]:checked")).map(x => x.value);
        const priorities = Array.from(el.querySelectorAll<HTMLInputElement>("[data-cf-priority]:checked")).map(x => x.value) as Priority[];
        const statuses = Array.from(el.querySelectorAll<HTMLInputElement>("[data-cf-status]:checked")).map(x => x.value) as TaskStatus[];
        const date = (el.querySelector<HTMLSelectElement>("[data-cf-date]")?.value || "any") as CustomFilterDate;
        if (!categories.length && !projectIds.length && !priorities.length && !statuses.length && date === "any") {
            showMessage(t("customFilterNeedCondition"), 2800, "error");
            return;
        }
        const record: CustomFilter = {
            id: this.editing?.id || newId(),
            name: name.slice(0, 40),
            categories: [...new Set(categories)],
            projectIds: [...new Set(projectIds)],
            priorities: [...new Set(priorities)],
            statuses: [...new Set(statuses)],
            date,
        };
        const current = store.settings.customFilters || [];
        const next = this.editing
            ? current.map(f => f.id === record.id ? record : f)
            : [...current, record];
        store.updateSettings({ customFilters: next });
        void store.flush();
        this.onSaved?.(record.id);
        this.dialog.destroy();
    }
}
