import { Dialog, confirm, getAllEditor, showMessage } from "siyuan";
import type STMPlugin from "../index";
import type { Priority, Task, TaskStatus } from "../types";
import { dialogWidth, escapeHtml, h } from "../ui/dom";
import { bindTaskToBlock, deleteTaskWithCleanup, syncBlockTitle, unbindBlock } from "../integration/blockBinding";
import { enqueueBlockWrite } from "../integration/blockWriteQueue";
import { syncCompletionToBlock, verifyBlockSnapshot } from "../integration/blockSync";
import { api, getBlockRow, openBoundBlock } from "../api";
import { moveBlockOutOfDate, moveBlockUnderDate } from "../integration/dateHeadings";
import { contactMentions } from "../integration/contactMentions";
import { attachSubtaskBlock, convertParentToHeading, convertParentToTaskList, pruneSubtaskList, syncExistingSubtasks, syncSubtaskCheckbox } from "../integration/subtasks";
import { BindBlockDialog } from "./BindBlockDialog";
import { todayStr } from "../domain/date";
import { loadContacts } from "../integration/contacts";
import { groupProjects } from "../domain/projects";
import { isDoneOn, occurrenceTask } from "../domain/repeat";
import { attachProjectPicker } from "../ui/projectPicker";
import { attachMention } from "../ui/mention";
import { attachTimePicker } from "../ui/timePicker";
import { markTaskDialogClosed } from "../ui/dialogCloseGuard";
import { showMenu, menuItem } from "../ui/menu";
import { icon } from "../ui/icons";

export interface TaskDialogOptions {
    task?: Task;
    blockId?: string;
    docId?: string;
    title?: string;
    date?: string | null;
    /** 编辑某个周期任务的单次 occurrence */
    occurrenceDate?: string;
    someday?: boolean;
    anytime?: boolean;
    endDate?: string | null;
    time?: string | null;
    status?: TaskStatus;
    projectId?: string | null;
    /** 从日历/看板直接新建时，保存后自动插入项目关联文档 */
    source?: "calendar" | "kanban";
    /** 保存或新建完成后通知调用方刷新（例如日历） */
    onSaved?: (task: Task) => void;
}

const PRIORITIES: Priority[] = ["none", "low", "medium", "high"];
const REMINDER_OFFSETS = [0, 5, 10, 15, 30, 60, 120] as const;

function reminderLabel(t: (key: string, ...args: Array<string | number>) => string, minutes: number): string {
    if (minutes === 0) return t("reminderOnTime");
    if (minutes === 60) return t("reminder1h");
    if (minutes === 120) return t("reminder2h");
    return t("reminderBeforeMinutes", minutes);
}

export class TaskDialog {
    private dialog: Dialog | null = null;
    private el: HTMLElement | null = null;
    private task: Task | null;
    private mentionCleanups: Array<() => void> = [];
    private timePickerCleanups: Array<() => void> = [];
    private projectPickerCleanups: Array<() => void> = [];
    private pendingSubtasks: string[] = [];
    private saved = false;
    private openedAt = 0;
    private initialStatus: Task["status"] | null = null;
    private initialCompletedAt: number | null = null;
    private closeGuardPointer: ((ev: PointerEvent) => void) | null = null;
    private editScope: "occurrence" | "series" = "series";
    private pendingParentHeading: 5 | 6 | "list" | null = null;

    constructor(private plugin: STMPlugin, private options: TaskDialogOptions = {}) {
        this.task = options.task || null;
    }

    open(): void {
        const t = this.plugin.t;
        // 同一个块只允许绑定一个事项，重复从菜单进入时直接编辑已有事项
        if (!this.task && this.options.blockId) {
            const existing = this.plugin.store.tasks.find(x => x.blockId === this.options.blockId);
            if (existing) this.task = existing;
        }
        const task = this.task;
        this.openedAt = Date.now();
        this.initialStatus = task?.status ?? null;
        this.initialCompletedAt = task?.completedAt ?? null;
        const occurrenceDate = this.options.occurrenceDate || null;
        this.editScope = occurrenceDate ? "occurrence" : "series";
        const occurrenceView = task && occurrenceDate ? occurrenceTask(task, occurrenceDate) : task;
        const defaults = {
            title: this.options.title || occurrenceView?.title || "",
            date: occurrenceDate || (task ? task.startDate || "" : this.options.date === undefined ? todayStr() : this.options.date || ""),
            endDate: task?.endDate || this.options.endDate || "",
            time: occurrenceView?.startTime || this.options.time || "",
            endTime: occurrenceView?.endTime || "",
            reminderOffset: task?.reminderOffset ?? 0,
            projectId: task?.projectId || this.options.projectId || "",
            priority: task?.priority || "none",
            status: task && occurrenceDate ? (isDoneOn(task, occurrenceDate) ? "done" : task.status) : task?.status || this.options.status || "todo",
            pinned: !!task?.pinned,
            note: occurrenceView?.note || "",
            freq: task?.repeat?.freq || "none",
            interval: task?.repeat?.interval || 1,
            until: task?.repeat?.until || "",
            someday: task ? !!task.someday : !!this.options.someday,
            anytime: task ? !!task.anytime : !!this.options.anytime,
        };
        const projectCategories = [...new Set([
            ...this.plugin.store.getCategories().map(c => c.name),
            ...this.plugin.store.projects.map(p => (p.category || "").trim()).filter(Boolean),
        ])];
        const defaultCategory = defaults.projectId ? (this.plugin.store.getProject(defaults.projectId)?.category || "") : "";
        const content = `
<div class="b3-dialog__content stm-dialog">
  <input class="b3-text-field stm-dialog-title" placeholder="${t("taskTitlePlaceholder")}" value="${escapeHtml(defaults.title)}" spellcheck="false">
  ${!task?.parentId ? `<label class="stm-pin-toggle" title="${t("pinTaskHint")}">
    <input type="checkbox" data-field="pinned" ${defaults.pinned ? "checked" : ""}>
    <span>${t("pinTask")}</span>
  </label>` : ""}
  ${occurrenceDate ? `<div class="stm-occurrence-banner">
    <div class="stm-occurrence-scope">
      <button type="button" class="stm-scope-btn" data-scope="occurrence">${t("editOccurrenceShort")}</button>
      <button type="button" class="stm-scope-btn" data-scope="series">${t("editSeries")}</button>
    </div>
    <span data-occurrence-hint>${t("occurrenceEditHint", occurrenceDate)}</span>
    <button type="button" class="stm-clear-occurrence" data-act="clear-occurrence">${t("clearOccurrence")}</button>
  </div>` : ""}
  <div class="stm-form-section">
    <div class="stm-form-section-title">${t("timeAndReminder")}</div>
    <div class="stm-form-grid">
      <label class="stm-field">
        <span>${t("startDate")}</span>
        <input class="b3-text-field" type="date" data-field="date" value="${defaults.date || ""}">
      </label>
      <label class="stm-field">
        <span>${t("startTime")}</span>
        <input class="b3-text-field" type="text" inputmode="numeric" maxlength="5" placeholder="--:--" data-field="time" data-time-picker value="${defaults.time}">
      </label>
      <label class="stm-field">
        <span>${t("endDate")}</span>
        <input class="b3-text-field" type="date" data-field="endDate" value="${defaults.endDate || ""}">
      </label>
      <label class="stm-field">
        <span>${t("endTime")}</span>
        <input class="b3-text-field" type="text" inputmode="numeric" maxlength="5" placeholder="--:--" data-field="endTime" data-time-picker value="${defaults.endTime}">
      </label>
      <div class="stm-field stm-field-full">
        <span>${t("reminder")}</span>
        <div class="stm-reminder-picker">
          <input type="hidden" data-field="reminderOffset" value="${Number(defaults.reminderOffset) || 0}">
          ${[0, 5, 10, 15].map(minutes => `<button type="button" class="stm-reminder-quick${Number(defaults.reminderOffset) === minutes ? " is-active" : ""}" data-reminder-offset="${minutes}">${reminderLabel(t, minutes)}</button>`).join("")}
          <select class="b3-select stm-reminder-more" data-reminder-more>
            <option value="">${t("reminderMore")}</option>
            ${[30, 60, 120].map(minutes => `<option value="${minutes}" ${Number(defaults.reminderOffset) === minutes ? "selected" : ""}>${reminderLabel(t, minutes)}</option>`).join("")}
          </select>
        </div>
      </div>
    </div>
  </div>
  <div class="stm-form-section">
    <div class="stm-form-section-title">${t("detailsSection")}</div>
    <div class="stm-form-grid">
      <label class="stm-field">
        <span>${t("projectCategory")}</span>
        <select class="b3-select stm-task-category" data-field="category">
          <option value="" ${!defaultCategory ? "selected" : ""}>${t("allCategories")}</option>
          ${projectCategories.map(c => `<option value="${escapeHtml(c)}" ${c === defaultCategory ? "selected" : ""}>${escapeHtml(c)}</option>`).join("")}
        </select>
      </label>
      <label class="stm-field">
        <span>${t("project")}</span>
        <div class="stm-project-combo">
          <input class="b3-text-field stm-project-display" readonly value="${escapeHtml(defaults.projectId ? (this.plugin.store.getProject(defaults.projectId)?.name || "") : t("noProject"))}" placeholder="${t("noProject")}">
          <input type="hidden" data-field="project" value="${escapeHtml(defaults.projectId)}">
        </div>
      </label>
      <label class="stm-field">
        <span>${t("priority")}</span>
        <select class="b3-select" data-field="priority">
          ${PRIORITIES.map(p => `<option value="${p}" ${p === defaults.priority ? "selected" : ""}>${t("priority_" + p)}</option>`).join("")}
        </select>
      </label>
      <label class="stm-field">
        <span>${t("status")}</span>
        <select class="b3-select" data-field="status">
          <option value="todo" ${defaults.status === "todo" ? "selected" : ""}>${t("status_todo")}</option>
          <option value="doing" ${defaults.status === "doing" ? "selected" : ""}>${t("status_doing")}</option>
          <option value="done" ${defaults.status === "done" ? "selected" : ""}>${t("status_done")}</option>
          <option value="abandoned" ${defaults.status === "abandoned" ? "selected" : ""}>${t("status_abandoned")}</option>
        </select>
      </label>
      <label class="stm-field">
        <span>${t("repeat")}</span>
        <select class="b3-select" data-field="freq">
          <option value="none" ${defaults.freq === "none" ? "selected" : ""}>${t("repeatNone")}</option>
          <option value="daily" ${defaults.freq === "daily" ? "selected" : ""}>${t("repeatDaily")}</option>
          <option value="weekly" ${defaults.freq === "weekly" ? "selected" : ""}>${t("repeatWeekly")}</option>
          <option value="monthly" ${defaults.freq === "monthly" ? "selected" : ""}>${t("repeatMonthly")}</option>
          <option value="yearly" ${defaults.freq === "yearly" ? "selected" : ""}>${t("repeatYearly")}</option>
        </select>
      </label>
    </div>
    <div class="stm-form-grid stm-repeat-extra" ${defaults.freq === "none" ? "hidden" : ""}>
      <label class="stm-field">
        <span>${t("repeatInterval")}</span>
        <input class="b3-text-field" type="number" min="1" max="99" data-field="interval" value="${defaults.interval}">
      </label>
      <label class="stm-field">
        <span>${t("repeatUntil")}</span>
        <input class="b3-text-field" type="date" data-field="until" value="${defaults.until}">
      </label>
    </div>
    ${
      !task
        ? `<div class="stm-form-section stm-bind-section">
    <div class="stm-form-section-title">${t("bindToBlock")}</div>
    <div class="stm-bind-picker">
      <input class="b3-text-field stm-bind-input" data-field="bindBlock" placeholder="${t("bindBlockPlaceholder")}" spellcheck="false">
      <button type="button" class="b3-button b3-button--outline stm-bind-action" data-act="paste-block-ref" title="${t("bindPasteClipboard")}">${icon("link", 14)}</button>
      <button type="button" class="b3-button b3-button--outline stm-bind-action" data-act="create-bind-doc" title="${t("bindCreateDoc")}">${icon("plus", 14)}</button>
    </div>
    <div class="stm-bind-preview" data-bind-preview hidden></div>
  </div>`
        : ""
  }
  ${
      !task || !task.parentId
        ? `<div class="stm-form-section stm-subtask-section">
    <div class="stm-form-section-title stm-subtask-title-row"><span>${t("subtasks")}</span></div>
    <div class="stm-subtask-list" data-subtask-list></div>
    <div class="stm-subtask-actions" data-subtask-actions></div>
    <div class="stm-subtask-add">
      <input class="b3-text-field" data-subtask-input placeholder="${t("subtaskPlaceholder")}" spellcheck="false">
      <button type="button" class="b3-button b3-button--outline stm-subtask-add-btn" data-act="add-subtask">${t("addSubtask")}</button>
    </div>
  </div>`
        : ""
  }
    <label class="stm-field stm-field-full">
      <span>${t("note")}</span>
      <textarea class="b3-text-field fn__block" rows="1" data-field="note" placeholder="${t("notePlaceholder")}">${escapeHtml(defaults.note)}</textarea>
      <span class="stm-mention-hint">${t("mentionHint")}</span>
    </label>
  </div>
  ${
      task?.blockId
          ? `<div class="stm-bind-row"><span class="stm-bind-label">${t("boundBlock")}</span><code>${task.blockId}</code>
             <button class="b3-button b3-button--outline b3-button--small" data-act="open-block">${t("open")}</button>
             <button class="b3-button b3-button--outline b3-button--small" data-act="unbind">${t("unbind")}</button></div>`
          : this.options.blockId
            ? `<div class="stm-bind-row"><span class="stm-bind-label">${t("willBindBlock")}</span><code>${this.options.blockId}</code></div>`
            : ""
  }
</div>
<div class="b3-dialog__action">
  ${task ? `<button class="b3-button b3-button--cancel" data-act="pomodoro">🍅 ${t("pomodoro")}</button>` : ""}
  ${task ? `<button class="b3-button b3-button--cancel" data-act="delete">${t("delete")}</button>` : ""}
  <div class="fn__flex-1"></div>
  <button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button>
  <button class="b3-button b3-button--text" data-act="save">${t("save")}</button>
</div>`;

        this.dialog = new Dialog({
            title: task ? (occurrenceDate ? t("editOccurrence") : t("editTask")) : t("newTask"),
            content,
            width: dialogWidth(520),
            destroyCallback: () => {
                if (this.closeGuardPointer) {
                    document.removeEventListener("pointerdown", this.closeGuardPointer, true);
                    this.closeGuardPointer = null;
                }
                this.markCloseGuard();
                const closingTask = this.task;
                const initialStatus = this.initialStatus;
                const initialCompletedAt = this.initialCompletedAt;
                this.destroyMentions();
                for (const cleanup of this.timePickerCleanups.splice(0)) cleanup();
                for (const cleanup of this.projectPickerCleanups.splice(0)) cleanup();
                this.el = null;
                this.dialog = null;
                if (closingTask && !this.saved) {
                    const id = closingTask.id;
                    window.setTimeout(() => {
                        const current = this.plugin.store.getTask(id);
                        if (!current || initialStatus === null || initialStatus === "done") return;
                        const hasSubtasks = this.plugin.store.getChildren(id).length > 0;
                        const completedAt = current.completedAt;
                        if (hasSubtasks && current.status === "done" && completedAt && completedAt >= this.openedAt) {
                            // 未保存就关闭时，不把误触的“完成”状态留下
                            this.plugin.store.updateTask(id, { status: initialStatus, completedAt: initialCompletedAt });
                        }
                    }, 80);
                }
            },
        });
        this.el = this.dialog.element;
        this.closeGuardPointer = ev => {
            if (!this.el) return;
            if (this.el.contains(ev.target as Node)) return;
            this.markCloseGuard();
        };
        document.addEventListener("pointerdown", this.closeGuardPointer, true);
        this.bind();
        this.renderSubtasks();
        this.setupMentions();
        this.syncScopeUi();
        void this.refreshConvertActions();
        for (const input of Array.from(this.el.querySelectorAll<HTMLInputElement>("[data-time-picker]"))) {
            this.timePickerCleanups.push(attachTimePicker(input));
        }
        const projectDisplay = this.q<HTMLInputElement>(".stm-project-display");
        const projectHidden = this.q<HTMLInputElement>('[data-field="project"]');
        const categorySelect = this.q<HTMLSelectElement>('[data-field="category"]');
        if (projectDisplay && projectHidden) {
            const filteredGroups = () => {
                const groups = groupProjects(this.plugin.store.projects);
                const category = categorySelect?.value || "";
                return category ? groups.filter(group => (group.category || "") === category) : groups;
            };
            this.projectPickerCleanups.push(attachProjectPicker(projectDisplay, projectHidden, filteredGroups, t));
            if (categorySelect) {
                const syncProjectForCategory = () => {
                    const category = categorySelect.value;
                    if (!category) return;
                    const current = projectHidden.value ? this.plugin.store.getProject(projectHidden.value) : null;
                    if (current && (current.category || "") === category) return;
                    const candidates = groupProjects(this.plugin.store.projects)
                        .filter(group => (group.category || "") === category)
                        .flatMap(group => group.projects);
                    projectHidden.value = candidates.length === 1 ? candidates[0].id : "";
                    projectHidden.dispatchEvent(new Event("change", { bubbles: true }));
                    if (candidates.length > 1) projectDisplay.click();
                };
                categorySelect.addEventListener("change", syncProjectForCategory);
                const syncCategoryFromProject = () => {
                    const project = projectHidden.value ? this.plugin.store.getProject(projectHidden.value) : null;
                    if (!project) return;
                    const category = project.category || "";
                    if (categorySelect.value !== category && [...categorySelect.options].some(option => option.value === category)) {
                        categorySelect.value = category;
                    }
                };
                projectHidden.addEventListener("change", syncCategoryFromProject);
            }
        }
        const titleInput = this.el.querySelector<HTMLInputElement>(".stm-dialog-title");
        if (titleInput) {
            titleInput.focus();
            titleInput.select();
            this.dialog.bindInput(titleInput, () => this.save());
        }
    }

    private q<T extends HTMLElement>(sel: string): T | null {
        return this.el?.querySelector<T>(sel) || null;
    }

    private bind(): void {
        const el = this.el;
        if (!el) return;
        const freq = this.q<HTMLSelectElement>('[data-field="freq"]');
        const extra = this.q<HTMLElement>(".stm-repeat-extra");
        freq?.addEventListener("change", () => {
            const show = freq.value !== "none";
            if (extra) extra.hidden = !show;
            if (show) {
                const date = this.q<HTMLInputElement>('[data-field="date"]');
                if (date && !date.value) date.value = todayStr();
            }
        });

        const reminderHidden = this.q<HTMLInputElement>('[data-field="reminderOffset"]');
        const reminderButtons = Array.from(el.querySelectorAll<HTMLButtonElement>("[data-reminder-offset]"));
        const reminderMore = this.q<HTMLSelectElement>("[data-reminder-more]");
        const setReminder = (value: number) => {
            if (reminderHidden) reminderHidden.value = String(value);
            for (const button of reminderButtons) {
                button.classList.toggle("is-active", Number(button.dataset.reminderOffset) === value);
            }
            if (reminderMore) {
                const moreValues = [30, 60, 120];
                reminderMore.value = moreValues.includes(value) ? String(value) : "";
            }
        };
        for (const button of reminderButtons) {
            button.addEventListener("click", () => setReminder(Number(button.dataset.reminderOffset) || 0));
        }
        reminderMore?.addEventListener("change", () => {
            setReminder(Number(reminderMore.value) || 0);
        });

        el.querySelectorAll<HTMLElement>("[data-scope]").forEach(btn => {
            btn.addEventListener("click", () => this.setEditScope(btn.dataset.scope as "occurrence" | "series"));
        });
        el.querySelector('[data-act="clear-occurrence"]')?.addEventListener("click", () => this.clearOccurrence());
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => this.close());
        el.querySelector('[data-act="save"]')?.addEventListener("click", () => this.save());
        el.querySelector('[data-act="add-subtask"]')?.addEventListener("click", () => this.addSubtask());
        el.querySelector('[data-act="sync-subtasks"]')?.addEventListener("click", () => void this.syncSubtasks());
        el.querySelector('[data-act="paste-block-ref"]')?.addEventListener("click", () => void this.pasteBlockReference());
        el.querySelector('[data-act="create-bind-doc"]')?.addEventListener("click", () => this.openBindDialog());
        const bindInput = el.querySelector<HTMLInputElement>('[data-field="bindBlock"]');
        bindInput?.addEventListener("input", () => void this.previewBindBlock());
        bindInput?.addEventListener("blur", () => void this.previewBindBlock());
        el.querySelector('[data-act="convert-parent-list"]')?.addEventListener("click", () => void this.convertParent("list"));
        el.querySelector('[data-act="convert-parent-h5"]')?.addEventListener("click", () => void this.convertParent(5));
        el.querySelector('[data-act="convert-parent-h6"]')?.addEventListener("click", () => void this.convertParent(6));
        const subtaskInput = el.querySelector<HTMLInputElement>("[data-subtask-input]");
        subtaskInput?.addEventListener("keydown", ev => {
            if (ev.key === "Enter" && !ev.isComposing) {
                ev.preventDefault();
                this.addSubtask();
            }
        });
        el.querySelector('[data-act="delete"]')?.addEventListener("click", () => this.deleteTask());
        el.querySelector('[data-act="open-block"]')?.addEventListener("click", () => {
            if (this.task?.blockId) openBoundBlock(this.plugin.app, this.task.blockId);
        });
        el.querySelector('[data-act="unbind"]')?.addEventListener("click", () => this.unbind());
        el.querySelector('[data-act="pomodoro"]')?.addEventListener("click", () => {
            if (!this.task) return;
            this.plugin.startPomodoro(this.task.id);
            this.close();
        });
    }

    private async convertParent(level: 5 | 6 | "list"): Promise<void> {
        if (!this.task) {
            const bindId = this.options.blockId || this.extractBlockId(this.q<HTMLInputElement>('[data-field="bindBlock"]')?.value || "");
            if (!bindId) {
                showMessage(this.plugin.t("subtaskNeedBind"), 3000, "info");
                return;
            }
            this.pendingParentHeading = level;
            for (const btn of Array.from(this.el?.querySelectorAll<HTMLElement>("[data-act^=\"convert-parent-\"]") || [])) {
                btn.classList.toggle("is-active", btn.dataset.act === `convert-parent-${level}`);
            }
            showMessage(this.plugin.t(level === "list" ? "listConvertOnSave" : "headingConvertOnSave", level === "list" ? "" : level), 2600, "info");
            return;
        }
        if (!this.task.blockId) {
            showMessage(this.plugin.t("subtaskNeedBind"), 3000, "info");
            return;
        }
        const ok = level === "list"
            ? await convertParentToTaskList(this.plugin.store, this.task)
            : await convertParentToHeading(this.plugin.store, this.task, level);
        showMessage(this.plugin.t(ok ? (level === "list" ? "convertedParentList" : "convertedParentHeading") : "convertParentHeadingFailed"), 3000, ok ? "info" : "error");
        void this.refreshConvertActions();
    }

    private extractBlockId(value: string): string | null {
        const text = value.trim();
        if (!text) return null;
        const ref = /\(\(\s*([A-Za-z0-9-]+)\s+["'][^"']*["']\s*\)\)/.exec(text)
            || /\(\s*([A-Za-z0-9-]{10,})\s*\)/.exec(text)
            || /siyuan:\/\/blocks\/([A-Za-z0-9-]+)/.exec(text);
        if (ref) return ref[1];
        return /^[A-Za-z0-9-]{10,}$/.test(text) ? text : null;
    }

    private async previewBindBlock(): Promise<void> {
        if (!this.el) return;
        const input = this.q<HTMLInputElement>('[data-field="bindBlock"]');
        const preview = this.q<HTMLElement>("[data-bind-preview]");
        if (!input || !preview) return;
        const id = this.extractBlockId(input.value);
        if (!id) {
            preview.hidden = true;
            preview.innerHTML = "";
            return;
        }
        try {
            const row = await getBlockRow(id);
            if (!row) {
                preview.hidden = false;
                preview.textContent = this.plugin.t("bindBlockNotFound");
                return;
            }
            const root = row.root_id && row.root_id !== id ? await getBlockRow(row.root_id) : null;
            const docTitle = (root?.content || "").replace(/\s+/g, " ").trim();
            const blockText = (row.content || "").replace(/\s+/g, " ").trim();
            const parts = [];
            if (docTitle) parts.push(`${this.plugin.t("bindPreviewDocLabel")}${docTitle.slice(0, 60)}`);
            if (blockText && blockText !== docTitle) parts.push(`${this.plugin.t("bindPreviewBlockLabel")}${blockText.slice(0, 60)}`);
            preview.hidden = false;
            preview.textContent = `${this.plugin.t("bindBlockPreview")}${parts.join(" · ")}`;
        } catch {
            preview.hidden = false;
            preview.textContent = this.plugin.t("bindBlockNotFound");
        }
    }

    private async pasteBlockReference(): Promise<void> {
        if (!this.el) return;
        const input = this.q<HTMLInputElement>('[data-field="bindBlock"]');
        if (!input) return;
        try {
            const text = await navigator.clipboard.readText();
            const id = this.extractBlockId(text);
            if (!id) {
                showMessage(this.plugin.t("bindClipboardEmpty"), 3000, "info");
                return;
            }
            input.value = id;
            await this.previewBindBlock();
            showMessage(this.plugin.t("bindPasted"), 2500, "info");
        } catch (err) {
            console.warn("[stm] read clipboard failed", err);
            showMessage(this.plugin.t("bindClipboardFailed"), 3000, "error");
        }
    }

    private openBindDialog(): void {
        new BindBlockDialog(this.plugin, id => {
            const input = this.q<HTMLInputElement>('[data-field="bindBlock"]');
            if (input) input.value = id;
            void this.previewBindBlock();
        }).open();
    }

    private pendingSubtaskRow(title: string, index: number): HTMLElement {
        const row = h("div", { class: "stm-subtask-row" });
        row.append(h("span", { class: "stm-subtask-pending-dot" }), h("span", { class: "stm-subtask-title", text: title }));
        const remove = h("button", { class: "stm-subtask-more", html: icon("close", 12), title: this.plugin.t("delete") });
        remove.addEventListener("click", () => {
            this.pendingSubtasks.splice(index, 1);
            this.renderSubtasks();
        });
        row.append(remove);
        return row;
    }

    private async refreshConvertActions(): Promise<void> {
        const actions = this.el?.querySelector<HTMLElement>("[data-convert-actions]");
        if (!actions) return;
        const task = this.task;
        if (!task || !task.blockId || task.parentId || this.plugin.store.getChildren(task.id).length > 0) {
            actions.hidden = true;
            return;
        }
        const row = await getBlockRow(task.blockId);
        if (!this.el || this.task?.id !== task.id) return;
        // 已是任务列表项（或文档）时不需要转换；只有普通段落/标题才显示转换入口
        actions.hidden = !row || row.type === "i" || row.type === "d";
    }

    private renderSubtasks(): void {
        if (!this.el) return;
        const list = this.el.querySelector<HTMLElement>("[data-subtask-list]");
        if (!list) return;
        void this.refreshConvertActions();
        if (!this.task) {
            list.innerHTML = "";
            this.pendingSubtasks.forEach((title, index) => list.append(this.pendingSubtaskRow(title, index)));
            return;
        }
        const children = this.task ? this.plugin.store.getChildren(this.task.id) : [];
        const t = this.plugin.t;
        list.innerHTML = "";
        const actions = this.el.querySelector<HTMLElement>("[data-subtask-actions]");
        if (actions) {
            actions.innerHTML = "";
            if (this.task.blockId && children.some(x => !x.blockId)) {
                const sync = h("button", { class: "b3-button b3-button--outline stm-subtask-sync", attrs: { "data-act": "sync-subtasks" }, text: t("syncSubtasks") });
                sync.addEventListener("click", () => void this.syncSubtasks());
                actions.append(sync);
            }
        }
        if (!children.length) return;
        for (const child of children) {
            const row = h("div", { class: "stm-subtask-row" });
            const check = h("button", {
                class: `stm-check${child.completedAt ? " is-checked" : ""}`,
                attrs: { "aria-label": t("toggleDone") },
                html: icon("check", 11),
            });
            check.addEventListener("click", () => {
                this.plugin.store.setDone(child.id, null);
                const updated = this.plugin.store.getTask(child.id);
                if (updated) syncCompletionToBlock(this.plugin, updated);
                this.renderSubtasks();
            });
            const title = h("span", { class: `stm-subtask-title${child.completedAt ? " is-done" : ""}`, text: child.title });
            title.addEventListener("click", () => this.plugin.openTaskDialog({ task: child }));
            const more = h("button", { class: "stm-subtask-more", html: icon("more", 14), title: t("more") });
            more.addEventListener("click", ev => {
                ev.stopPropagation();
                const rect = more.getBoundingClientRect();
                showMenu([
                    menuItem(t("edit"), "iconEdit", () => {
                        this.close();
                        this.plugin.openTaskDialog({ task: child });
                    }),
                    menuItem(t("delete"), "iconTrashcan", () => {
                        const remove = () => {
                            void deleteTaskWithCleanup(this.plugin.store, child.id).then(async () => {
                                await pruneSubtaskList(this.plugin.store, this.task!.id);
                                this.renderSubtasks();
                            });
                        };
                        if (this.plugin.store.settings.confirmDelete) {
                            confirm(t("deleteSubtaskTitle"), t("confirmDelete"), remove);
                        } else {
                            remove();
                        }
                    }),
                ], { x: rect.right, y: rect.bottom });
            });
            row.append(check, title, more);
            list.append(row);
        }
    }

    private async addSubtask(): Promise<void> {
        if (!this.el) return;
        const input = this.el.querySelector<HTMLInputElement>("[data-subtask-input]");
        const title = input?.value.trim();
        if (!title) return;
        if (!this.task) {
            this.pendingSubtasks.push(title);
            if (input) input.value = "";
            const list = this.el.querySelector<HTMLElement>("[data-subtask-list]");
            if (list) {
                const empty = list.querySelector(".stm-subtask-empty");
                if (empty) empty.remove();
                // 只追加新行，不重建已有子任务 DOM，连续添加不会反复触发整块重绘
                list.append(this.pendingSubtaskRow(title, this.pendingSubtasks.length - 1));
            }
            input?.focus();
            return;
        }
        const parent = this.task;
        const child = this.plugin.store.createTask({
            title,
            parentId: parent.id,
            projectId: parent.projectId,
            startDate: parent.startDate,
        });
        // 先显示子任务，文档附加和落盘在后台完成，避免等待接口时输入框像卡死一样
        if (input) input.value = "";
        this.renderSubtasks();
        input?.focus();
        if (parent.blockId) {
            try {
                const blockId = await attachSubtaskBlock(this.plugin.store, parent, child, title);
                if (!blockId) showMessage(this.plugin.t("subtaskLocalOnly"), 3500, "info");
            } catch (err) {
                console.warn("[stm] add subtask block failed", err);
                showMessage(this.plugin.t("subtaskLocalOnly"), 3500, "info");
            }
        } else {
            showMessage(this.plugin.t("subtaskNeedBind"), 3500, "info");
        }
        await this.plugin.store.flush();
        this.renderSubtasks();
    }

    private async syncSubtasks(): Promise<void> {
        if (!this.task) return;
        const count = await syncExistingSubtasks(this.plugin.store, this.task);
        await this.plugin.store.flush();
        showMessage(this.plugin.t("subtasksSynced", count), 3000, "info");
        this.renderSubtasks();
    }

    private setupMentions(): void {
        const title = this.q<HTMLInputElement>(".stm-dialog-title");
        const note = this.q<HTMLTextAreaElement>('[data-field="note"]');
        void loadContacts(true).then(contacts => {
            if (!this.el || !contacts.length) return;
            const options = { noMatchText: this.plugin.t("mentionNoMatch") };
            if (title) this.mentionCleanups.push(attachMention(title, contacts, options));
            if (note) this.mentionCleanups.push(attachMention(note, contacts, options));
        });
    }

    private destroyMentions(): void {
        for (const cleanup of this.mentionCleanups.splice(0)) {
            try {
                cleanup();
            } catch (err) {
                console.warn("[stm] cleanup mention failed", err);
            }
        }
    }

    private async unbind(): Promise<void> {
        if (!this.task) return;
        const task = this.task;
        if (task.blockId) await unbindBlock(task.blockId);
        this.plugin.store.updateTask(task.id, { blockId: null, docId: null });
        const row = this.q<HTMLElement>(".stm-bind-row");
        if (row) row.remove();
        this.task = this.plugin.store.getTask(task.id) || task;
    }

    private deleteTask(): void {
        const task = this.task;
        if (!task) return;
        const doDelete = () => {
            void (async () => {
                await deleteTaskWithCleanup(this.plugin.store, task.id);
                this.close();
            })();
        };
        if (this.plugin.store.settings.confirmDelete) {
            confirm(this.plugin.t("deleteTaskTitle"), this.plugin.t("confirmDelete"), doDelete);
        } else {
            doDelete();
        }
    }

    private syncScopeUi(): void {
        if (!this.el || !this.options.occurrenceDate) return;
        const occurrence = this.editScope === "occurrence";
        this.el.querySelectorAll<HTMLElement>("[data-scope]").forEach(btn => {
            btn.classList.toggle("is-active", btn.dataset.scope === this.editScope);
        });
        const hint = this.el.querySelector<HTMLElement>("[data-occurrence-hint]");
        if (hint) hint.textContent = this.plugin.t(occurrence ? "occurrenceEditHint" : "seriesEditHint", this.options.occurrenceDate);
        const clear = this.el.querySelector<HTMLElement>('[data-act="clear-occurrence"]');
        if (clear) clear.style.visibility = occurrence ? "visible" : "hidden";
        const header = this.el.closest(".b3-dialog--open")?.querySelector<HTMLElement>(".b3-dialog__header");
        if (header) header.textContent = this.plugin.t(occurrence ? "editOccurrence" : "editTask");
    }

    private setEditScope(scope: "occurrence" | "series"): void {
        if (!this.task || !this.options.occurrenceDate || scope === this.editScope) return;
        this.editScope = scope;
        const task = this.task;
        const date = this.options.occurrenceDate;
        const view = scope === "occurrence" ? occurrenceTask(task, date) : task;
        const set = (selector: string, value: string) => {
            const el = this.q<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector);
            if (el) el.value = value;
        };
        set(".stm-dialog-title", view.title || "");
        set('[data-field="note"]', view.note || "");
        set('[data-field="time"]', view.startTime || "");
        set('[data-field="endTime"]', view.endTime || "");
        set('[data-field="date"]', scope === "occurrence" ? date : task.startDate || "");
        set('[data-field="endDate"]', task.endDate || "");
        set('[data-field="status"]', scope === "occurrence" && isDoneOn(task, date) ? "done" : task.status);
        this.syncScopeUi();
    }

    private clearOccurrence(): void {
        const task = this.task;
        const date = this.options.occurrenceDate;
        if (!task || !date) return;
        const updated = this.plugin.store.clearOccurrenceOverride(task.id, date);
        if (updated) this.task = updated;
        this.saved = true;
        if (this.editScope === "occurrence") this.setEditScope("occurrence");
        this.options.onSaved?.(updated || task);
        showMessage(this.plugin.t("occurrenceCleared"), 2400, "info");
    }

    private save(): void {
        const t = this.plugin.t;
        const title = (this.q<HTMLInputElement>(".stm-dialog-title")?.value || "").trim();
        if (!title) {
            showMessage(t("titleRequired"), 3000, "error");
            this.q<HTMLInputElement>(".stm-dialog-title")?.focus();
            return;
        }
        let date = this.q<HTMLInputElement>('[data-field="date"]')?.value || null;
        let endDate = this.q<HTMLInputElement>('[data-field="endDate"]')?.value || null;
        let time = this.q<HTMLInputElement>('[data-field="time"]')?.value || null;
        let endTime = this.q<HTMLInputElement>('[data-field="endTime"]')?.value || null;
        const reminderOffset = Math.max(0, Number(this.q<HTMLInputElement>('[data-field="reminderOffset"]')?.value || 0));
        time = time && /^\d{2}:\d{2}$/.test(time) ? time : null;
        endTime = endTime && /^\d{2}:\d{2}$/.test(endTime) ? endTime : null;
        if (!date) {
            time = null;
            endTime = null;
        }
        if (endDate && !date) date = endDate;
        if (endDate && date && endDate < date) {
            showMessage(t("endDateBeforeStart"), 3000, "error");
            return;
        }
        if (endDate && date && endDate === date) endDate = null;
        const projectId = this.q<HTMLSelectElement>('[data-field="project"]')?.value || null;
        const priority = (this.q<HTMLSelectElement>('[data-field="priority"]')?.value || "none") as Priority;
        const status = (this.q<HTMLSelectElement>('[data-field="status"]')?.value || "todo") as TaskStatus;
        const somedaySelect = this.q<HTMLSelectElement>('[data-field="someday"]');
        const anytimeSelect = this.q<HTMLSelectElement>('[data-field="anytime"]');
        // 编辑表单不再显示列表归类开关；保留已有状态，新任务从空列表入口新建时沿用入口默认值
        const someday = somedaySelect ? somedaySelect.value === "true" : (this.task ? !!this.task.someday : !!this.options.someday);
        const anytime = !someday && (anytimeSelect ? anytimeSelect.value === "true" : (this.task ? !!this.task.anytime : !!this.options.anytime));
        const note = this.q<HTMLTextAreaElement>('[data-field="note"]')?.value || "";
        const pinnedEl = this.q<HTMLInputElement>('[data-field="pinned"]');
        const pinned = pinnedEl ? pinnedEl.checked : !!this.task?.pinned;
        const freq = this.q<HTMLSelectElement>('[data-field="freq"]')?.value || "none";
        const interval = Math.max(1, Number(this.q<HTMLInputElement>('[data-field="interval"]')?.value || 1));
        const until = this.q<HTMLInputElement>('[data-field="until"]')?.value || null;
        const repeat =
            freq === "none"
                ? null
                : {
                      freq: freq as "daily" | "weekly" | "monthly" | "yearly",
                      interval,
                      until,
                      count: null,
                  };
        if (this.task && this.options.occurrenceDate && this.editScope === "occurrence") {
            const occurrenceDate = this.options.occurrenceDate;
            const original = this.task;
            const wasDone = isDoneOn(original, occurrenceDate);
            let updated = this.plugin.store.updateOccurrence(original.id, occurrenceDate, {
                title,
                note,
                startTime: time,
                endTime,
            });
            if ((status === "done") !== wasDone) updated = this.plugin.store.setDone(original.id, occurrenceDate) || updated;
            updated = this.plugin.store.updateTask(original.id, { pinned }) || updated;
            this.saved = true;
            this.options.onSaved?.(updated || original);
            this.close();
            return;
        }

        if (repeat && !date) date = todayStr();
        // 重复事项用 occurrence 勾选完成，系列本身始终保持待办/进行中
        const effectiveStatus: TaskStatus = repeat && status === "done" ? "todo" : status;

        if (this.task) {
            const previousTitle = this.task.title;
            const previousDate = this.task.startDate;
            const boundBlockId = this.task.blockId;
            const patch: Partial<Task> = {
                title,
                note,
                projectId,
                priority,
                pinned,
                status: effectiveStatus,
                startDate: date,
                endDate,
                startTime: time,
                endTime,
                reminderOffset,
                repeat,
                someday,
                anytime,
            };
            if (effectiveStatus === "done" && !this.task.completedAt && !this.task.repeat) {
                patch.completedAt = Date.now();
            } else if (effectiveStatus !== "done" && this.task.completedAt) {
                patch.completedAt = null;
            }
            if (effectiveStatus === "abandoned") patch.completedAt = null;
            const updated = this.plugin.store.updateTask(this.task.id, patch);
            if (updated) this.saved = true;
            if (boundBlockId) {
                const checkTitle = previousTitle !== title;
                const checkDate = !this.task.parentId && previousDate !== date;
                const checkChecked = !!updated;
                // 同一绑定块的写入串行执行，避免连续编辑时旧请求覆盖新修改
                void enqueueBlockWrite(boundBlockId, async () => {
                    const titleSync = previousTitle !== title
                        ? syncBlockTitle(boundBlockId, previousTitle, title)
                        : Promise.resolve(false);
                    const dateMove = !this.task?.parentId && previousDate !== date
                        ? (date
                            ? moveBlockUnderDate(boundBlockId, date, this.plugin.store.settings.dateHeadingLevel)
                            : moveBlockOutOfDate(boundBlockId))
                        : Promise.resolve(false);
                    const childSync = updated ? syncSubtaskCheckbox(updated) : Promise.resolve();
                    await Promise.all([titleSync, dateMove]);
                    await childSync;
                    // 只有标题里可能包含联系人时才做联系人链接，避免普通改标题被 Mankeep 联系人读取拖慢
                    if (/@/.test(title) || /@/.test(previousTitle)) {
                        await contactMentions.linkifyBlock(boundBlockId);
                    }
                }, {
                    verify: () => verifyBlockSnapshot(boundBlockId, {
                        ...(checkTitle ? { title } : {}),
                        ...(checkDate ? { date: date || null } : {}),
                        ...(checkChecked ? { checked: !!updated?.completedAt } : {}),
                    }),
                }).catch(err => {
                    console.warn("[stm] sync edited task to document failed", err);
                    showMessage(t("docSyncFailed"), 3200, "error");
                });
            }
            if (updated) this.options.onSaved?.(updated);
            // 旧版本创建过但未写入文档的项目任务：再次保存时补写，避免永久缺失
            if (updated && !boundBlockId && !updated.parentId && updated.projectId && updated.startDate) {
                void this.plugin.insertCreatedTask(updated.id).then(ok => {
                    if (ok) this.plugin.store.flush();
                });
            }
        } else {
            const bindValue = this.q<HTMLInputElement>('[data-field="bindBlock"]')?.value.trim() || "";
            const chosenBlock = this.options.blockId || this.extractBlockId(bindValue) || null;
            if (bindValue && !chosenBlock) {
                showMessage(t("bindBlockInvalid"), 3500, "error");
                return;
            }
            if (chosenBlock) {
                const existing = this.plugin.store.tasks.find(x => x.blockId === chosenBlock);
                if (existing) {
                    showMessage(t("blockAlreadyBound", existing.title), 4000, "error");
                    return;
                }
            }
            const task = this.plugin.store.createTask({
                title,
                note,
                startDate: date,
                endDate,
                startTime: time,
                endTime,
                reminderOffset,
                projectId,
                priority,
                pinned,
                status: effectiveStatus,
                blockId: chosenBlock,
                docId: this.options.docId || null,
                repeat,
                someday,
                anytime,
            });
            this.options.onSaved?.(task);
            const pending = [...this.pendingSubtasks];
            const pendingHeading = this.pendingParentHeading;
            const setupParent = async () => {
                if (task.blockId) {
                    await bindTaskToBlock(task.id, task.blockId, task.startDate);
                    await contactMentions.linkifyBlock(task.blockId);
                } else {
                    // 新建时只要选了项目和日期，就写入项目关联文档，不再局限于日历/看板入口
                    await this.plugin.insertCreatedTask(task.id);
                }
                let parent = this.plugin.store.getTask(task.id);
                if (pendingHeading && parent?.blockId) {
                    const ok = pendingHeading === "list"
                        ? await convertParentToTaskList(this.plugin.store, parent)
                        : await convertParentToHeading(this.plugin.store, parent, pendingHeading);
                    if (!ok) showMessage(this.plugin.t("convertParentHeadingFailed"), 3000, "error");
                    parent = this.plugin.store.getTask(task.id) || parent;
                }
                for (const subtitle of pending) {
                    const child = this.plugin.store.createTask({
                        title: subtitle,
                        parentId: task.id,
                        projectId: task.projectId,
                        startDate: task.startDate,
                    });
                    if (parent?.blockId) await attachSubtaskBlock(this.plugin.store, parent, child, subtitle);
                }
                await this.plugin.store.flush();
            };
            void setupParent();
        }
        this.close();
    }

    private markCloseGuard(): void {
        const task = this.task;
        if (!task) return;
        markTaskDialogClosed(task.id);
        for (const child of this.plugin.store.getChildren(task.id)) markTaskDialogClosed(child.id);
    }

    private close(): void {
        this.markCloseGuard();
        this.dialog?.destroy();
        this.dialog = null;
        this.el = null;
    }
}
