import { Dialog, confirm } from "siyuan";
import type STMPlugin from "../index";
import type { CategoryMeta } from "../types";
import { dialogWidth, escapeHtml, h } from "../ui/dom";
import { icon } from "../ui/icons";

const CATEGORY_COLORS = ["#ef4444", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b"];
const CATEGORY_EMOJIS = ["🏷️", "🎯", "📚", "🏃", "🛒", "💼", "🌱", "💰", "🎨", "🎵", "🏠", "❤️"];

export class CategoryManagerDialog {
    private dialog: Dialog | null = null;
    private listEl: HTMLElement | null = null;

    constructor(private plugin: STMPlugin) {}

    open(): void {
        const t = this.plugin.t;
        this.dialog = new Dialog({
            title: t("manageCategories"),
            width: dialogWidth(560),
            content: `<div class="b3-dialog__content stm-dialog stm-category-manager">
  <div class="stm-category-manager-actions">
    <button class="b3-button b3-button--text" data-act="add">${icon("plus", 12)} ${t("addCategory")}</button>
    <button class="b3-button b3-button--outline" data-act="reset">${t("resetCategories")}</button>
  </div>
  <div class="stm-category-manager-hint">${t("categoryOrderHint")}</div>
  <div class="stm-category-manager-list"></div>
</div>
<div class="b3-dialog__action">
  <div class="fn__flex-1"></div>
  <button class="b3-button b3-button--cancel" data-act="close">${t("close")}</button>
</div>`,
            destroyCallback: () => {
                this.dialog = null;
                this.listEl = null;
            },
        });
        const el = this.dialog.element;
        this.listEl = el.querySelector(".stm-category-manager-list");
        el.querySelector('[data-act="close"]')?.addEventListener("click", () => this.dialog?.destroy());
        el.querySelector('[data-act="add"]')?.addEventListener("click", () => this.openEditor());
        el.querySelector('[data-act="reset"]')?.addEventListener("click", () => {
            confirm(t("resetCategories"), t("resetCategoriesConfirm"), () => {
                this.plugin.store.resetCategories();
                void this.plugin.store.flush();
                this.render();
            });
        });
        this.render();
    }

    private render(): void {
        if (!this.listEl) return;
        const t = this.plugin.t;
        const categories = this.plugin.store.getCategories();
        this.listEl.innerHTML = "";
        if (!categories.length) {
            this.listEl.append(h("div", { class: "stm-empty-inline", text: t("noCategories") }));
            return;
        }
        categories.forEach((category, index) => {
            const row = h("div", { class: "stm-category-row" });
            row.style.setProperty("--category-color", category.color);
            const tile = h("span", { class: "stm-category-row-icon", text: category.emoji || "🏷️" });
            const dot = h("span", { class: "stm-category-row-dot" });
            const name = h("span", { class: "stm-category-row-name", text: category.name });
            const edit = h("button", { class: "stm-category-row-btn", title: t("edit"), html: icon("edit", 13) });
            edit.addEventListener("click", () => this.openEditor(category));
            const del = h("button", { class: "stm-category-row-btn", title: t("delete"), html: icon("trash", 13) });
            del.addEventListener("click", () => {
                const used = this.plugin.store.projects.filter(p => (p.category || "") === category.name).length;
                if (!used) {
                    this.plugin.store.deleteCategory(category.name);
                    void this.plugin.store.flush();
                    this.render();
                    return;
                }
                confirm(t("deleteCategory"), t("deleteCategoryConfirm", used), () => {
                    this.plugin.store.deleteCategory(category.name);
                    void this.plugin.store.flush();
                    this.render();
                });
            });
            const up = h("button", { class: "stm-category-row-move", title: t("moveUp"), text: "↑" });
            up.disabled = index === 0;
            up.addEventListener("click", () => {
                this.plugin.store.moveCategory(category.name, -1);
                void this.plugin.store.flush();
                this.render();
            });
            const down = h("button", { class: "stm-category-row-move", title: t("moveDown"), text: "↓" });
            down.disabled = index === categories.length - 1;
            down.addEventListener("click", () => {
                this.plugin.store.moveCategory(category.name, 1);
                void this.plugin.store.flush();
                this.render();
            });
            row.append(
                h("span", { class: "stm-category-row-grip", text: "⋮⋮" }),
                tile,
                dot,
                name,
                h("div", { class: "fn__flex-1" }),
                edit,
                del,
                up,
                down
            );
            this.listEl?.append(row);
        });
    }

    private openEditor(category?: CategoryMeta): void {
        const t = this.plugin.t;
        const current = category || { name: "", color: CATEGORY_COLORS[0], emoji: CATEGORY_EMOJIS[0], sort: 999 };
        const editor = new Dialog({
            title: category ? t("editCategory") : t("addCategory"),
            width: dialogWidth(420),
            content: `<div class="b3-dialog__content stm-dialog">
  <label class="stm-field"><span>${t("categoryName")}</span><input class="b3-text-field" data-cat-name value="${escapeHtml(current.name)}" placeholder="${t("categoryNamePlaceholder")}"></label>
  <div class="stm-field"><span>${t("categoryEmoji")}</span><div class="stm-category-emojis">${CATEGORY_EMOJIS.map(e => `<button type="button" class="stm-category-emoji${e === current.emoji ? " is-active" : ""}" data-emoji="${e}">${e}</button>`).join("")}</div></div>
  <div class="stm-field"><span>${t("categoryColor")}</span><div class="stm-category-colors">${CATEGORY_COLORS.map(c => `<button type="button" class="stm-category-color${c === current.color ? " is-active" : ""}" data-color="${c}" style="--category-color:${c}"></button>`).join("")}</div></div>
</div>
<div class="b3-dialog__action"><div class="fn__flex-1"></div><button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button><button class="b3-button b3-button--text" data-act="save">${t("save")}</button></div>`,
        });
        const el = editor.element;
        let emoji = current.emoji;
        let color = current.color;
        el.querySelectorAll<HTMLElement>("[data-emoji]").forEach(btn => btn.addEventListener("click", () => {
            emoji = btn.dataset.emoji || emoji;
            el.querySelectorAll("[data-emoji]").forEach(b => b.classList.toggle("is-active", b === btn));
        }));
        el.querySelectorAll<HTMLElement>("[data-color]").forEach(btn => btn.addEventListener("click", () => {
            color = btn.dataset.color || color;
            el.querySelectorAll("[data-color]").forEach(b => b.classList.toggle("is-active", b === btn));
        }));
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => editor.destroy());
        el.querySelector('[data-act="save"]')?.addEventListener("click", () => {
            const name = (el.querySelector<HTMLInputElement>("[data-cat-name]")?.value || "").trim();
            if (!name) return;
            const duplicate = this.plugin.store.getCategories().some(c => c.name === name && c.name !== category?.name);
            if (duplicate) return;
            this.plugin.store.saveCategory(name, { color, emoji }, category?.name);
            void this.plugin.store.flush();
            editor.destroy();
            this.render();
        });
        el.querySelector<HTMLInputElement>("[data-cat-name]")?.focus();
    }
}
