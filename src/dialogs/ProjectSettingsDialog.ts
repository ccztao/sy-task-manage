import { Dialog } from "siyuan";
import type STMPlugin from "../index";
import type { Project, ProjectManualStatus } from "../types";
import { dialogWidth, escapeHtml, h } from "../ui/dom";
import { categoryColor } from "../domain/projects";

const STATUS_OPTIONS: Array<{ value: ProjectManualStatus; key: string }> = [
    { value: "auto", key: "projectStatusAuto" },
    { value: "active", key: "projectStatusActive" },
    { value: "paused", key: "projectStatusPaused" },
    { value: "done", key: "projectStatusDone" },
];

/** 分类组标题旁的项目设置：集中修改该分类下项目的分类和状态 */
export class ProjectSettingsDialog {
    private dialog: Dialog | null = null;
    private el: HTMLElement | null = null;

    constructor(private plugin: STMPlugin, private category: string) {}

    open(): void {
        const t = this.plugin.t;
        const projects = this.plugin.store.projects
            .filter(p => (p.category || "") === this.category && !p.archived)
            .sort((a, b) => (a.sort || 0) - (b.sort || 0));
        const categories = [...new Set(this.plugin.store.projects.map(p => (p.category || "").trim()).filter(Boolean))];
        const rows = projects.map(project => {
            const custom = !!project.category && !categories.includes(project.category);
            return `<div class="stm-project-settings-row" data-id="${escapeHtml(project.id)}">
  <div class="stm-project-settings-name">${escapeHtml(project.emoji || "📁")} ${escapeHtml(project.name)}</div>
  <label class="stm-field">
    <span>${t("projectCategory")}</span>
    <select class="b3-select" data-project-category>
      <option value="">${t("uncategorized")}</option>
      ${categories.map(c => `<option value="${escapeHtml(c)}" ${c === project.category ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
      <option value="__custom__" ${custom ? "selected" : ""}>${t("projectCustomCategory")}</option>
    </select>
    <input class="b3-text-field" data-project-category-custom value="${custom ? escapeHtml(project.category) : ""}" placeholder="${t("projectCategoryPlaceholder")}" ${custom ? "" : "hidden"}>
  </label>
  <label class="stm-field">
    <span>${t("projectStatus")}</span>
    <select class="b3-select" data-project-status>
      ${STATUS_OPTIONS.map(option => `<option value="${option.value}" ${(project.status || "auto") === option.value ? "selected" : ""}>${t(option.key)}</option>`).join("")}
    </select>
  </label>
</div>`;
        }).join("");
        this.dialog = new Dialog({
            title: `${t("projectSettings")} · ${escapeHtml(this.category || t("uncategorized"))}`,
            width: dialogWidth(560),
            content: `<div class="b3-dialog__content stm-dialog">
  <div class="stm-project-settings-hint">${t("projectSettingsHint")}</div>
  <div class="stm-project-settings-list">${rows || `<div class="stm-empty-inline">${t("emptyProjects")}</div>`}</div>
</div>
<div class="b3-dialog__action">
  <div class="fn__flex-1"></div>
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <button class="b3-button b3-button--text" data-act="save">${t("save")}</button>
</div>`,
            destroyCallback: () => {
                this.dialog = null;
                this.el = null;
            },
        });
        this.el = this.dialog.element;
        this.el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.dialog?.destroy());
        for (const select of Array.from(this.el.querySelectorAll<HTMLSelectElement>("[data-project-category]"))) {
            const customInput = select.parentElement?.querySelector<HTMLInputElement>("[data-project-category-custom]");
            const sync = () => {
                if (!customInput) return;
                customInput.hidden = select.value !== "__custom__";
            };
            select.addEventListener("change", sync);
            sync();
        }
        this.el.querySelector('[data-act="save"]')?.addEventListener("click", () => this.save());
    }

    private save(): void {
        if (!this.el) return;
        for (const row of Array.from(this.el.querySelectorAll<HTMLElement>(".stm-project-settings-row"))) {
            const id = row.dataset.id;
            const project = id ? this.plugin.store.getProject(id) : null;
            const categorySelect = row.querySelector<HTMLSelectElement>("[data-project-category]");
            const custom = row.querySelector<HTMLInputElement>("[data-project-category-custom]");
            const status = (row.querySelector<HTMLSelectElement>("[data-project-status]")?.value || "auto") as ProjectManualStatus;
            if (!project || !categorySelect) continue;
            const category = categorySelect.value === "__custom__" ? (custom?.value.trim() || "") : categorySelect.value;
            this.plugin.store.updateProject(project.id, { category, status });
        }
        void this.plugin.store.flush();
        this.dialog?.destroy();
    }
}
