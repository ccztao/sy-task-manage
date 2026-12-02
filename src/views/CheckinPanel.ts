import type STMPlugin from "../index";
import type { Checkin } from "../types";
import { logicalToday } from "../domain/date";
import { h } from "../ui/dom";
import { icon } from "../ui/icons";
import { showMenu, menuItem } from "../ui/menu";
import { openBoundBlock } from "../api";
import { syncCheckinLog, removeCheckinLog, setCheckinMood } from "../integration/checkinLog";
import { MOODS } from "../domain/mood";

export class CheckinPanel {
    private root: HTMLElement;
    private bodyEl!: HTMLElement;
    private today = "";
    private unsub: (() => void) | null = null;
    private timer: number | null = null;

    constructor(el: HTMLElement, private plugin: STMPlugin) {
        this.root = el;
    }

    mount(): void {
        const t = this.plugin.t;
        this.today = logicalToday(this.plugin.store.settings.dayStartTime);
        this.root.classList.add("stm-panel", "stm-checkin-panel");
        this.root.innerHTML = "";
        const calendarBtn = h("button", { class: "stm-icon-btn", title: t("checkinCalendarTitle"), html: icon("calendar", 17) });
        calendarBtn.addEventListener("click", () => this.plugin.openCheckinCalendar());
        const addBtn = h("button", { class: "stm-icon-btn", title: t("newCheckin"), html: icon("plus", 18) });
        addBtn.addEventListener("click", () => this.plugin.openCheckinDialog());
        const header = h("div", { class: "stm-header" }, [
            h("div", { class: "stm-heading", text: t("checkins") }),
            h("div", { class: "fn__flex-1" }),
            calendarBtn,
            addBtn,
        ]);
        this.bodyEl = h("div", { class: "stm-body" });
        this.root.append(header, this.bodyEl);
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

    private dateKey(date: Date): string {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    }

    private render(): void {
        const t = this.plugin.t;
        const list = this.plugin.store.checkins.filter(c => !c.archived).sort((a, b) => (a.sort || 0) - (b.sort || 0));
        this.bodyEl.innerHTML = "";
        if (!list.length) {
            this.bodyEl.append(h("div", { class: "stm-empty" }, [
                h("div", { class: "stm-empty-icon", html: icon("check", 28) }),
                h("div", { class: "stm-empty-text", text: t("checkinEmpty") }),
            ]));
            return;
        }
        const section = h("div", { class: "stm-group stm-checkin-group" });
        section.append(h("div", { class: "stm-group-head" }, [
            h("span", { class: "stm-group-label", text: t("checkins") }),
            h("span", { class: "stm-group-count", text: String(list.length) }),
        ]));
        const body = h("div", { class: "stm-group-items" });
        for (const item of list) body.append(this.renderRow(item));
        section.append(body);
        this.bodyEl.append(section);
    }

    private renderRow(item: Checkin): HTMLElement {
        const t = this.plugin.t;
        const row = h("div", { class: "stm-item stm-checkin-row", dataset: { id: item.id } });
        const record = item.records[this.today];
        const done = !!record?.success;
        const check = h("span", {
            class: `stm-check stm-check-status${done ? " is-checked" : ""}${record && !done ? " is-partial" : ""}`,
            attrs: { "aria-label": done ? t("checkinDone") : t("checkinMood") },
            html: icon("check", 12),
        });
        check.style.setProperty("--checkin-color", item.color || "#20b084");
        const checkinNow = () => {
            const before = this.plugin.store.getCheckin(item.id);
            const updated = this.plugin.store.toggleCheckin(item.id, this.today);
            void (async () => {
                if (updated && updated.records[this.today]) await syncCheckinLog(this.plugin, updated, this.today);
                else if (before) await removeCheckinLog(this.plugin, before, this.today);
                await this.plugin.store.flush();
            })();
        };
        const action = h("button", {
            class: `stm-checkin-action${done ? " is-done" : ""}`,
            text: done ? t("checkinDone") : t("checkinAction"),
        });
        action.disabled = done;
        action.addEventListener("click", ev => {
            ev.stopPropagation();
            checkinNow();
        });
        const main = h("div", { class: "stm-item-main" });
        const title = h("div", { class: "stm-item-title", text: item.title });
        title.addEventListener("click", () => this.plugin.openCheckinDialog(item));
        main.append(title);
        const meta = h("div", { class: "stm-item-meta" });
        let streak = 0;
        const cursor = new Date(`${this.today}T12:00:00`);
        while (item.records[this.dateKey(cursor)]?.success) {
            streak++;
            cursor.setDate(cursor.getDate() - 1);
        }
        if (record) {
            meta.append(h("span", {
                class: `stm-checkin-progress${done ? " is-done" : ""}`,
                text: `${record.count}/${record.target || item.target || 1}`,
            }));
        }
        if (streak > 0) meta.append(h("span", { class: "stm-checkin-streak", text: t("checkinStreak", streak) }));
        const moodRow = h("span", { class: "stm-checkin-moods" });
        for (const mood of MOODS) {
            const btn = h("button", {
                class: `stm-checkin-mood${record?.mood === mood.value ? " is-active" : ""}`,
                title: mood.label,
                text: mood.emoji,
            });
            btn.addEventListener("click", ev => {
                ev.stopPropagation();
                void setCheckinMood(this.plugin, item.id, this.today, mood.value).then(() => this.plugin.store.flush());
            });
            moodRow.append(btn);
        }
        meta.append(moodRow);
        const dots = h("span", { class: "stm-checkin-dots" });
        for (let i = 6; i >= 0; i--) {
            const d = new Date(`${this.today}T12:00:00`);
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
        const openMenu = (pos: { x: number; y: number }) => {
            const items = [];
            if (item.blockId) {
                items.push(menuItem(t("openAssociatedDoc"), "iconOpen", () => openBoundBlock(this.plugin.app, item.blockId!)));
            }
            items.push(
                menuItem(t("edit"), "iconEdit", () => this.plugin.openCheckinDialog(item)),
                menuItem(t("checkinCalendar"), "iconCalendar", () => this.plugin.openCheckinCalendar()),
                menuItem(t("delete"), "iconTrashcan", () => {
                    this.plugin.store.deleteCheckin(item.id);
                    void this.plugin.store.flush();
                })
            );
            if (record) {
                items.splice(1, 0, menuItem(t("checkinUndoToday"), "iconClose", () => {
                    const before = this.plugin.store.getCheckin(item.id);
                    const updated = this.plugin.store.toggleCheckin(item.id, this.today);
                    void (async () => {
                        if (updated && updated.records[this.today]) await syncCheckinLog(this.plugin, updated, this.today);
                        else if (before) await removeCheckinLog(this.plugin, before, this.today);
                        await this.plugin.store.flush();
                    })();
                }));
            }
            showMenu(items, pos);
        };
        const more = h("button", { class: "stm-icon-btn", html: icon("more", 16), title: t("more") });
        more.addEventListener("click", ev => {
            ev.stopPropagation();
            const rect = more.getBoundingClientRect();
            openMenu({ x: rect.right, y: rect.bottom });
        });
        row.addEventListener("contextmenu", ev => {
            ev.preventDefault();
            ev.stopPropagation();
            openMenu({ x: ev.clientX, y: ev.clientY });
        });
        row.append(check, main, action, more);
        return row;
    }
}
