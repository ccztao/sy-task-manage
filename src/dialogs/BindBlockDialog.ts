import { Dialog, getAllEditor, showMessage } from "siyuan";
import type STMPlugin from "../index";
import { api, getBlockRow, getChildBlocks, insertBlock } from "../api";
import { dialogWidth, escapeHtml } from "../ui/dom";

type BindMode = "block" | "heading" | "doc";

interface SearchRow {
    id: string;
    type: string;
    content: string;
    root_id: string;
    root_content: string;
}

export class BindBlockDialog {
    private dialog: Dialog | null = null;
    private mode: BindMode = "block";
    private selectedId = "";
    private query = "";
    private includeTitle = false;
    private searchTimer: number | null = null;

    constructor(private plugin: STMPlugin, private onSelect: (id: string) => void) {}

    open(): void {
        const t = this.plugin.t;
        this.dialog = new Dialog({
            title: t("bindBlockTitle"),
            width: dialogWidth(620),
            content: `<div class="b3-dialog__content stm-dialog stm-bind-block-dialog">
  <div class="stm-bind-tabs">
    <button type="button" class="stm-bind-tab is-active" data-bind-mode="block">${t("bindTabBlock")}</button>
    <button type="button" class="stm-bind-tab" data-bind-mode="heading">${t("bindTabHeading")}</button>
    <button type="button" class="stm-bind-tab" data-bind-mode="doc">${t("bindTabDoc")}</button>
  </div>
  <div class="stm-bind-body" data-bind-body></div>
</div>
<div class="b3-dialog__action">
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <button class="b3-button b3-button--text" data-act="confirm">${t("confirm")}</button>
</div>`,
        });
        const el = this.dialog.element;
        el.querySelectorAll<HTMLElement>("[data-bind-mode]").forEach(btn => {
            btn.addEventListener("click", () => {
                this.mode = btn.dataset.bindMode as BindMode;
                this.selectedId = "";
                el.querySelectorAll<HTMLElement>("[data-bind-mode]").forEach(x => x.classList.toggle("is-active", x === btn));
                this.renderBody();
            });
        });
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.dialog?.destroy());
        el.querySelector('[data-act="confirm"]')?.addEventListener("click", () => void this.confirm());
        this.renderBody();
    }

    private renderBody(): void {
        if (!this.dialog) return;
        const body = this.dialog.element.querySelector<HTMLElement>("[data-bind-body]");
        const confirm = this.dialog.element.querySelector<HTMLButtonElement>('[data-act="confirm"]');
        if (!body) return;
        const t = this.plugin.t;
        if (this.mode === "block") {
            if (confirm) confirm.textContent = t("confirm");
            body.innerHTML = `<div class="stm-bind-search-row">
  <input class="b3-text-field stm-bind-search" data-bind-query placeholder="${t("bindSearchPlaceholder")}" value="${escapeHtml(this.query)}" spellcheck="false">
  <label class="stm-bind-title-toggle"><input type="checkbox" class="b3-switch" data-bind-title-toggle ${this.includeTitle ? "checked" : ""}><span>${t("bindSearchTitle")}</span></label>
</div>
<div class="stm-bind-results" data-bind-results></div>
<div class="stm-bind-selected" data-bind-selected></div>`;
            const input = body.querySelector<HTMLInputElement>("[data-bind-query]");
            input?.addEventListener("input", () => {
                this.query = input.value;
                this.selectedId = "";
                if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
                this.searchTimer = window.setTimeout(() => void this.searchBlocks(), 220);
            });
            body.querySelector<HTMLInputElement>("[data-bind-title-toggle]")?.addEventListener("change", ev => {
                this.includeTitle = (ev.target as HTMLInputElement).checked;
                void this.searchBlocks();
            });
            if (this.query) void this.searchBlocks();
            this.renderSelected();
        } else if (this.mode === "heading") {
            if (confirm) confirm.textContent = t("bindCreateHeading");
            body.innerHTML = `<label class="stm-field"><span>${t("bindHeadingTitle")}</span><input class="b3-text-field" data-bind-heading-title placeholder="${t("bindHeadingTitle")}" spellcheck="false"></label>
<label class="stm-field"><span>${t("bindHeadingLevel")}</span><select class="b3-select" data-bind-heading-level><option value="5">H5</option><option value="6">H6</option></select></label>
<div class="stm-bind-hint">${t("bindHeadingHint")}</div>`;
            body.querySelector<HTMLInputElement>("[data-bind-heading-title]")?.focus();
        } else {
            if (confirm) confirm.textContent = t("bindCreateDocAction");
            body.innerHTML = `<label class="stm-field"><span>${t("bindNotebook")}</span><select class="b3-select" data-bind-notebook><option value="">${t("loading")}</option></select></label>
<label class="stm-field"><span>${t("bindDocTitle")}</span><input class="b3-text-field" data-bind-doc-title placeholder="${t("bindDocTitle")}" spellcheck="false"></label>
<label class="stm-field"><span>${t("bindDocContent")}</span><textarea class="b3-text-field" rows="4" data-bind-doc-content placeholder="${t("bindDocContentOptional")}"></textarea></label>`;
            void this.loadNotebooks();
        }
    }

    private extractId(value: string): string | null {
        const text = value.trim();
        if (!text) return null;
        const ref = /\(\(\s*([A-Za-z0-9-]+)\s+["'][^"']*["']\s*\)\)/.exec(text) || /siyuan:\/\/blocks\/([A-Za-z0-9-]+)/.exec(text);
        if (ref) return ref[1];
        return /^[A-Za-z0-9-]{10,}$/.test(text) ? text : null;
    }

    private async searchBlocks(): Promise<void> {
        if (!this.dialog || this.mode !== "block") return;
        const results = this.dialog.element.querySelector<HTMLElement>("[data-bind-results]");
        if (!results) return;
        const t = this.plugin.t;
        const q = this.query.trim();
        if (!q) {
            results.innerHTML = `<div class="stm-bind-hint">${t("bindSearchHint")}</div>`;
            this.selectedId = "";
            this.renderSelected();
            return;
        }
        const maybeId = this.extractId(q);
        if (maybeId) {
            try {
                const row = await getBlockRow(maybeId);
                this.selectedId = row ? maybeId : "";
                if (!row) {
                    results.innerHTML = `<div class="stm-bind-hint">${t("bindBlockNotFound")}</div>`;
                } else {
                    const root = row.root_id && row.root_id !== maybeId ? await getBlockRow(row.root_id) : null;
                    results.innerHTML = `<div class="stm-bind-result is-selected"><span class="stm-bind-result-text">${escapeHtml((root?.content || row.content || maybeId).slice(0, 100))}</span><span class="stm-bind-result-meta">${escapeHtml(maybeId)}</span></div>`;
                }
            } catch {
                results.innerHTML = `<div class="stm-bind-hint">${t("bindBlockNotFound")}</div>`;
            }
            this.renderSelected();
            return;
        }
        try {
            const like = `%${q.replace(/'/g, "''")}%`;
            const where = this.includeTitle
                ? `(b.content like '${like}' or d.content like '${like}')`
                : `b.content like '${like}'`;
            const rows = await api<SearchRow[]>("/api/query/sql", {
                stmt: `select b.id,b.type,b.content,b.root_id,coalesce(d.content,'') as root_content from blocks b left join blocks d on d.id=b.root_id where b.type != 'd' and ${where} limit 20`,
            });
            if (!rows || !rows.length) {
                results.innerHTML = `<div class="stm-bind-hint">${t("bindSearchEmpty")}</div>`;
                this.renderSelected();
                return;
            }
            results.innerHTML = "";
            for (const row of rows) {
                const item = document.createElement("button");
                item.type = "button";
                item.className = `stm-bind-result${row.id === this.selectedId ? " is-selected" : ""}`;
                const txt = document.createElement("span");
                txt.className = "stm-bind-result-text";
                txt.textContent = (row.content || row.root_content || row.id).slice(0, 100);
                const meta = document.createElement("span");
                meta.className = "stm-bind-result-meta";
                meta.textContent = row.root_content ? row.root_content.slice(0, 40) : row.type;
                item.append(txt, meta);
                item.addEventListener("click", () => {
                    this.selectedId = row.id;
                    const input = this.dialog?.element.querySelector<HTMLInputElement>("[data-bind-query]");
                    if (input) input.value = row.id;
                    results.querySelectorAll(".stm-bind-result").forEach(x => x.classList.toggle("is-selected", x === item));
                    this.renderSelected();
                });
                results.append(item);
            }
            this.renderSelected();
        } catch (err) {
            console.warn("[stm] bind search failed", err);
            results.innerHTML = `<div class="stm-bind-hint">${t("bindSearchFailed")}</div>`;
        }
    }

    private renderSelected(): void {
        const el = this.dialog?.element.querySelector<HTMLElement>("[data-bind-selected]");
        if (!el) return;
        el.hidden = !this.selectedId;
        el.textContent = this.selectedId ? `${this.plugin.t("bindSelected")}${this.selectedId}` : "";
    }

    private async loadNotebooks(): Promise<void> {
        if (!this.dialog) return;
        const select = this.dialog.element.querySelector<HTMLSelectElement>("[data-bind-notebook]");
        if (!select) return;
        try {
            const data = await api<{ notebooks?: Array<{ id: string; name: string; closed?: boolean }> }>("/api/notebook/lsNotebooks");
            const list = (data?.notebooks || []).filter(x => !x.closed);
            select.innerHTML = list.map(x => `<option value="${x.id}">${escapeHtml(x.name)}</option>`).join("");
        } catch (err) {
            console.warn("[stm] load notebooks failed", err);
        }
    }

    private async confirm(): Promise<void> {
        const t = this.plugin.t;
        const el = this.dialog?.element;
        if (!el) return;
        if (this.mode === "block") {
            const input = el.querySelector<HTMLInputElement>("[data-bind-query]");
            const id = this.selectedId || this.extractId(input?.value || "");
            if (!id) {
                showMessage(t("bindBlockInvalid"), 3500, "error");
                return;
            }
            this.onSelect(id);
            this.dialog?.destroy();
            return;
        }
        if (this.mode === "heading") {
            const title = el.querySelector<HTMLInputElement>("[data-bind-heading-title]")?.value.trim();
            const level = Number(el.querySelector<HTMLSelectElement>("[data-bind-heading-level]")?.value || 5);
            if (!title) {
                showMessage(t("bindHeadingTitleRequired"), 3000, "error");
                return;
            }
            const editors = getAllEditor();
            const editor = editors.find(e => e?.protyle?.element?.offsetParent !== null) || editors[0];
            const docId = editor?.protyle?.block?.rootID;
            if (!docId) {
                showMessage(t("bindNoActiveBlock"), 3000, "info");
                return;
            }
            try {
                const before = new Set((await getChildBlocks(docId)).map(x => x.id));
                const last = (await getChildBlocks(docId)).slice(-1)[0];
                await insertBlock(last?.id || docId, docId, `${"#".repeat(Math.max(1, Math.min(6, level)))} ${title}`);
                const after = await getChildBlocks(docId);
                const created = after.find(x => !before.has(x.id));
                if (!created) throw new Error("no heading block");
                this.onSelect(created.id);
                this.dialog?.destroy();
            } catch (err) {
                console.warn("[stm] create heading failed", err);
                showMessage(t("bindHeadingCreateFailed"), 3500, "error");
            }
            return;
        }
        const notebook = el.querySelector<HTMLSelectElement>("[data-bind-notebook]")?.value;
        const title = el.querySelector<HTMLInputElement>("[data-bind-doc-title]")?.value.trim();
        const content = el.querySelector<HTMLTextAreaElement>("[data-bind-doc-content]")?.value || "";
        if (!notebook || !title) {
            showMessage(t("bindDocTitleRequired"), 3000, "error");
            return;
        }
        try {
            const docId = await api<string>("/api/filetree/createDocWithMd", { notebook, path: `/${title}`, markdown: content });
            if (!docId) throw new Error("no doc id");
            this.onSelect(docId);
            this.dialog?.destroy();
        } catch (err) {
            console.warn("[stm] create bind doc failed", err);
            showMessage(t("bindDocCreateFailed"), 3500, "error");
        }
    }
}
