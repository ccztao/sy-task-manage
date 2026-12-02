import { Dialog, getAllEditor, showMessage } from "siyuan";
import type STMPlugin from "../index";
import type { Checkin } from "../types";
import { dialogWidth, escapeHtml } from "../ui/dom";
import { icon } from "../ui/icons";
import { getBlockRow } from "../api";

export class CheckinDialog {
    private dialog: Dialog | null = null;

    constructor(private plugin: STMPlugin, private checkin: Checkin | null = null) {}

    open(): void {
        const t = this.plugin.t;
        const c = this.checkin;
        this.dialog = new Dialog({
            title: c ? t("editCheckin") : t("newCheckin"),
            width: dialogWidth(460),
            content: `<div class="b3-dialog__content stm-dialog">
  <input class="b3-text-field stm-dialog-title" placeholder="${t("checkinTitlePlaceholder")}" value="${escapeHtml(c?.title || "")}" spellcheck="false">
  <div class="stm-form-grid">
    <label class="stm-field stm-field-full"><span>${t("checkinColor")}</span><div class="stm-checkin-color-row">${["#20b084", "#4C7EF3", "#E08A45", "#7C5CF3", "#E2604A", "#2AA198"].map(color => `<button type="button" class="stm-checkin-swatch${(c?.color || "#20b084").toLowerCase() === color.toLowerCase() ? " is-active" : ""}" data-color="${color}" style="--swatch:${color}" title="${color}"><span class="stm-checkin-swatch-check">✓</span></button>`).join("")}<label class="stm-checkin-custom"><input type="color" data-checkin-color value="${c?.color || "#20b084"}"><span>${t("checkinCustomColor")}</span></label></div></label>
    <label class="stm-field"><span>${t("checkinTarget")}</span><input class="b3-text-field" type="number" min="1" max="99" data-checkin-target value="${c?.target || 1}"></label>
    <label class="stm-field"><span>${t("checkinUnit")}</span><div class="stm-checkin-unit-control">
      <select class="b3-select" data-checkin-unit-select>${["次", "个", "公里", "分钟", "小时", "页", "杯"].map(u => `<option value="${u}" ${(c?.unit || "次") === u ? "selected" : ""}>${u}</option>`).join("")}<option value="__custom__" ${!(["次", "个", "公里", "分钟", "小时", "页", "杯"].includes(c?.unit || "次")) ? "selected" : ""}>${t("checkinUnitOther")}</option></select>
      <input class="b3-text-field" data-checkin-unit-custom value="${escapeHtml(c?.unit || "")}" placeholder="${t("checkinUnitPlaceholder")}">
    </div></label>
    <label class="stm-field"><span>${t("checkinFrequency")}</span><select class="b3-select" data-checkin-frequency>
      <option value="daily" ${(!c || c.frequency === "daily") ? "selected" : ""}>${t("checkinDaily")}</option>
      <option value="weekly" ${c?.frequency === "weekly" ? "selected" : ""}>${t("checkinWeekly")}</option>
      <option value="monthly" ${c?.frequency === "monthly" ? "selected" : ""}>${t("checkinMonthly")}</option>
    </select></label>
    <label class="stm-field"><span>${t("checkinInterval")}</span><input class="b3-text-field" type="number" min="1" max="99" data-checkin-interval value="${c?.interval || 1}"></label>
    <label class="stm-field"><span>${t("checkinStartDate")}</span><input class="b3-text-field" type="date" data-checkin-start value="${c?.startDate || this.plugin.today()}"></label>
    <label class="stm-field"><span>${t("checkinEndDate")}</span><input class="b3-text-field" type="date" data-checkin-end value="${c?.endDate || ""}"></label>
  </div>
  <label class="stm-field"><span>${t("note")}</span><textarea class="b3-text-field" rows="2" data-checkin-note placeholder="${t("notePlaceholder")}">${escapeHtml(c?.note || "")}</textarea></label>
  <label class="stm-checkin-archived"><input type="checkbox" class="b3-switch" data-checkin-archived ${c?.archived ? "checked" : ""}><span>${t("checkinArchived")}</span></label>
  <div class="stm-form-section stm-bind-section">
    <div class="stm-form-section-title">${t("checkinBindBlock")}</div>
    <div class="stm-bind-picker">
      <input class="b3-text-field stm-bind-input" data-checkin-block placeholder="${t("bindBlockPlaceholder")}" value="${escapeHtml(c?.blockId || "")}" spellcheck="false">
      <button type="button" class="b3-button b3-button--outline stm-bind-action" data-act="pick-block" title="${t("bindCurrentBlock")}">${icon("link", 14)}</button>
    </div>
  </div>
</div>
<div class="b3-dialog__action">
  ${c ? `<button class="b3-button b3-button--cancel" data-act="delete">${t("delete")}</button>` : ""}
  <div class="fn__flex-1"></div>
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <button class="b3-button b3-button--text" data-act="save">${t("save")}</button>
</div>`,
        });
        const el = this.dialog.element;
        const title = el.querySelector<HTMLInputElement>(".stm-dialog-title");
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.dialog?.destroy());
        el.querySelector('[data-act="delete"]')?.addEventListener("click", () => {
            if (!c) return;
            this.plugin.store.deleteCheckin(c.id);
            void this.plugin.store.flush();
            this.dialog?.destroy();
        });
        const colorInput = el.querySelector<HTMLInputElement>("[data-checkin-color]");
        const presetColors = ["#20b084", "#4c7ef3", "#e08a45", "#7c5cf3", "#e2604a", "#2aa198"];
        const syncColorActive = () => {
            el.querySelectorAll<HTMLElement>("[data-color]").forEach(btn => btn.classList.toggle("is-active", btn.dataset.color?.toLowerCase() === colorInput?.value.toLowerCase()));
            el.querySelector<HTMLElement>(".stm-checkin-custom")?.classList.toggle("is-active", !presetColors.includes((colorInput?.value || "").toLowerCase()));
        };
        el.querySelectorAll<HTMLElement>("[data-color]").forEach(btn => {
            btn.addEventListener("click", () => {
                if (colorInput) colorInput.value = btn.dataset.color || "#20b084";
                syncColorActive();
            });
        });
        colorInput?.addEventListener("input", syncColorActive);
        const unitSelect = el.querySelector<HTMLSelectElement>("[data-checkin-unit-select]");
        const unitCustom = el.querySelector<HTMLInputElement>("[data-checkin-unit-custom]");
        if (unitCustom) unitCustom.hidden = unitSelect?.value !== "__custom__";
        unitSelect?.addEventListener("change", () => {
            if (unitCustom) unitCustom.hidden = unitSelect.value !== "__custom__";
            if (unitCustom && unitSelect.value === "__custom__") unitCustom.focus();
        });
        el.querySelector('[data-act="pick-block"]')?.addEventListener("click", () => {
            const editors = getAllEditor();
            const editor = editors.find(e => e?.protyle?.element?.offsetParent !== null) || editors[0];
            const id = editor?.protyle?.block?.id;
            const input = el.querySelector<HTMLInputElement>("[data-checkin-block]");
            if (!id) {
                showMessage(t("bindNoActiveBlock"), 3000, "info");
                return;
            }
            if (input) input.value = id;
        });
        el.querySelector('[data-act="save"]')?.addEventListener("click", () => {
            void (async () => {
                const value = title?.value.trim();
                if (!value) {
                    showMessage(t("titleRequired"), 3000, "error");
                    return;
                }
                const note = el.querySelector<HTMLTextAreaElement>("[data-checkin-note]")?.value || "";
                const target = Math.max(1, Number(el.querySelector<HTMLInputElement>("[data-checkin-target]")?.value) || 1);
                const unitSelect = el.querySelector<HTMLSelectElement>("[data-checkin-unit-select]");
                const unit = unitSelect?.value === "__custom__"
                    ? (el.querySelector<HTMLInputElement>("[data-checkin-unit-custom]")?.value.trim() || "次")
                    : (unitSelect?.value || "次");
                const color = el.querySelector<HTMLInputElement>("[data-checkin-color]")?.value || "#20b084";
                const frequency = (el.querySelector<HTMLSelectElement>("[data-checkin-frequency]")?.value || "daily") as import("../types").CheckinFrequency;
                const interval = Math.max(1, Number(el.querySelector<HTMLInputElement>("[data-checkin-interval]")?.value) || 1);
                const startDate = el.querySelector<HTMLInputElement>("[data-checkin-start]")?.value || null;
                const endDate = el.querySelector<HTMLInputElement>("[data-checkin-end]")?.value || null;
                const archived = !!el.querySelector<HTMLInputElement>("[data-checkin-archived]")?.checked;
                const rawBlock = el.querySelector<HTMLInputElement>("[data-checkin-block]")?.value.trim() || "";
                const ref = /\(\(\s*([A-Za-z0-9-]+)\s+["'][^"']*["']\s*\)\)/.exec(rawBlock) || /siyuan:\/\/blocks\/([A-Za-z0-9-]+)/.exec(rawBlock);
                const blockId = ref ? ref[1] : /^[A-Za-z0-9-]{10,}$/.test(rawBlock) ? rawBlock : rawBlock ? null : null;
                if (rawBlock && !blockId) {
                    showMessage(t("bindBlockInvalid"), 3000, "error");
                    return;
                }
                if (blockId) {
                    const row = await getBlockRow(blockId);
                    if (!row) {
                        showMessage(t("bindBlockNotFound"), 3000, "error");
                        return;
                    }
                    const duplicate = this.plugin.store.checkins.find(x => x.blockId === blockId && x.id !== c?.id);
                    if (duplicate) {
                        showMessage(t("checkinBlockAlreadyBound", duplicate.title), 3500, "error");
                        return;
                    }
                }
                if (c) this.plugin.store.updateCheckin(c.id, { title: value, note, blockId, target, unit, frequency, interval, startDate, endDate, archived, color });
                else this.plugin.store.createCheckin({ title: value, note, blockId, target, unit, frequency, interval, startDate, endDate, color });
                await this.plugin.store.flush();
                this.dialog?.destroy();
            })();
        });
        title?.focus();
    }
}
