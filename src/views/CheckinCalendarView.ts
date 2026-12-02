import type STMPlugin from "../index";
import type { Checkin } from "../types";
import { logicalToday, toDateStr } from "../domain/date";
import { Dialog } from "siyuan";
import { h } from "../ui/dom";
import { icon } from "../ui/icons";
import { showMenu, menuItem } from "../ui/menu";
import { setCheckinRecord } from "../integration/checkinLog";
import { moodOf } from "../domain/mood";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

function startOfMonth(year: number, month: number): Date {
    return new Date(year, month, 1, 12);
}

function sameMonth(a: Date, b: Date): boolean {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

function dueOn(checkin: Checkin, date: Date): boolean {
    const startStr = checkin.startDate || toDateStr(new Date(checkin.createdAt));
    const start = new Date(`${startStr}T12:00:00`);
    if (Number.isNaN(start.getTime()) || date < start) return false;
    if (checkin.endDate && toDateStr(date) > checkin.endDate) return false;
    const interval = Math.max(1, checkin.interval || 1);
    const days = Math.round((date.getTime() - start.getTime()) / 86400_000);
    if (checkin.frequency === "weekly") {
        return date.getDay() === start.getDay() && Math.floor(days / 7) % interval === 0;
    }
    if (checkin.frequency === "monthly") {
        return date.getDate() === start.getDate()
            && (((date.getFullYear() - start.getFullYear()) * 12 + date.getMonth() - start.getMonth()) % interval === 0);
    }
    return days % interval === 0;
}

export class CheckinCalendarView {
    private root: HTMLElement;
    private body: HTMLElement | null = null;
    private monthLabel: HTMLElement | null = null;
    private cursor = startOfMonth(new Date().getFullYear(), new Date().getMonth());
    private unsub: (() => void) | null = null;

    constructor(el: HTMLElement, private plugin: STMPlugin) {
        this.root = el;
    }

    mount(): void {
        const t = this.plugin.t;
        this.root.classList.add("stm-checkin-calendar-root");
        this.root.innerHTML = "";
        const prev = h("button", { class: "b3-button b3-button--outline stm-btn", text: "‹" });
        const next = h("button", { class: "b3-button b3-button--outline stm-btn", text: "›" });
        const today = h("button", { class: "b3-button b3-button--outline stm-btn", text: t("today") });
        this.monthLabel = h("div", { class: "stm-checkin-calendar-month" });
        prev.addEventListener("click", () => this.shiftMonth(-1));
        next.addEventListener("click", () => this.shiftMonth(1));
        today.addEventListener("click", () => {
            const now = new Date();
            this.cursor = startOfMonth(now.getFullYear(), now.getMonth());
            this.render();
        });
        const header = h("div", { class: "stm-checkin-calendar-header" }, [
            h("div", { class: "stm-kanban-title", text: t("checkinCalendarTitle") }),
            h("div", { class: "fn__flex-1" }),
            prev, next, today,
        ]);
        this.body = h("div", { class: "stm-checkin-calendar-body" });
        this.root.append(header, this.monthLabel, this.body);
        this.unsub = this.plugin.store.onChange(() => this.render());
        this.render();
    }

    destroy(): void {
        this.unsub?.();
        this.unsub = null;
        this.root.innerHTML = "";
    }

    private shiftMonth(delta: number): void {
        this.cursor = startOfMonth(this.cursor.getFullYear(), this.cursor.getMonth() + delta);
        this.render();
    }

    private render(): void {
        if (!this.body || !this.monthLabel) return;
        const t = this.plugin.t;
        const today = logicalToday(this.plugin.store.settings.dayStartTime);
        const year = this.cursor.getFullYear();
        const month = this.cursor.getMonth();
        this.monthLabel.textContent = t("checkinMonthLabel", year, month + 1);
        const first = startOfMonth(year, month);
        const offset = (first.getDay() + 6) % 7;
        const start = new Date(first);
        start.setDate(start.getDate() - offset);
        const active = this.plugin.store.checkins.filter(c => !c.archived);
        const grid = h("div", { class: "stm-checkin-grid" });
        for (const label of WEEKDAYS) grid.append(h("div", { class: "stm-checkin-weekday", text: label }));
        for (let i = 0; i < 42; i++) {
            const date = new Date(start);
            date.setDate(date.getDate() + i);
            const key = toDateStr(date);
            const cell = h("div", {
                class: `stm-checkin-day${sameMonth(date, first) ? "" : " is-outside"}${key === today ? " is-today" : ""}`,
            });
            cell.append(h("div", { class: "stm-checkin-daynum", text: String(date.getDate()) }));
            const items = h("div", { class: "stm-checkin-day-items" });
            for (const checkin of active) {
                const record = checkin.records[key];
                if (!record && !dueOn(checkin, date)) continue;
                const state = record?.success ? "success" : record ? "partial" : (key < today ? "missed" : "pending");
                const chip = h("button", {
                    class: `stm-checkin-calendar-chip is-${state}`,
                    title: `${checkin.title}${record ? ` · ${record.count}/${record.target}` : ""}`,
                }, [
                    h("span", { class: "stm-checkin-calendar-dot" }),
                    h("span", { class: "stm-checkin-calendar-icon", html: icon(record?.success ? "check" : "clock", 9) }),
                    h("span", { class: "stm-checkin-calendar-title", text: checkin.title }),
                ]);
                chip.style.setProperty("--checkin-color", checkin.color || "#20b084");
                const events = record?.events?.length ? record.events : record ? [{ at: record.at, mood: record.mood }] : [];
                if (events.length) {
                    const badges = h("span", { class: "stm-checkin-calendar-moods" });
                    for (const event of events) {
                        const mood = moodOf(event.mood);
                        badges.append(h("span", { class: "stm-checkin-calendar-mood", text: mood?.emoji || "✓" }));
                    }
                    chip.append(badges);
                }
                chip.addEventListener("click", () => this.plugin.openCheckinDialog(checkin));
                chip.addEventListener("contextmenu", ev => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    this.showCheckinMenu(checkin, key, { x: ev.clientX, y: ev.clientY });
                });
                items.append(chip);
            }
            cell.append(items);
            grid.append(cell);
        }
        this.body.innerHTML = "";
        this.body.append(grid);
    }

    private showCheckinMenu(checkin: Checkin, date: string, pos: { x: number; y: number }): void {
        const t = this.plugin.t;
        const target = Math.max(1, checkin.target || 1);
        const partial = target > 1 ? target - 1 : 0;
        showMenu([
            menuItem(t("checkinSuccess"), "iconCheck", () => {
                void setCheckinRecord(this.plugin, checkin.id, date, target, true);
            }),
            menuItem(t("checkinFailed"), "iconClose", () => {
                void setCheckinRecord(this.plugin, checkin.id, date, 0, false);
            }),
            menuItem(t("checkinPartial"), "iconClock", () => {
                void setCheckinRecord(this.plugin, checkin.id, date, partial, false);
            }),
            { label: "-" } as any,
            menuItem(t("checkinEditData"), "iconEdit", () => this.openDataDialog(checkin, date)),
            menuItem(t("checkinEditHabit"), "iconEdit", () => this.plugin.openCheckinDialog(checkin)),
            menuItem(t("checkinStats"), "iconChart", () => this.showStats(checkin)),
        ], pos);
    }

    private openDataDialog(checkin: Checkin, date: string): void {
        const t = this.plugin.t;
        const current = checkin.records[date]?.count || 0;
        const dialog = new Dialog({
            title: `${t("checkinEditData")} · ${checkin.title}`,
            width: "360px",
            content: `<div class="b3-dialog__content stm-dialog">
  <div class="stm-checkin-data-date">${date}</div>
  <label class="stm-field"><span>${t("checkinCount")}</span><input class="b3-text-field" type="number" min="0" max="99" data-checkin-count value="${current}"></label>
  <div class="stm-bind-hint">${t("checkinDataHint", checkin.target || 1)}</div>
</div>
<div class="b3-dialog__action"><button class="b3-button b3-button--cancel" data-act="cancel">${t("cancel")}</button><button class="b3-button b3-button--text" data-act="save">${t("save")}</button></div>`,
        });
        const el = dialog.element;
        el.querySelector('[data-act="cancel"]')?.addEventListener("click", () => dialog.destroy());
        el.querySelector('[data-act="save"]')?.addEventListener("click", () => {
            const count = Number(el.querySelector<HTMLInputElement>("[data-checkin-count]")?.value || 0);
            void setCheckinRecord(this.plugin, checkin.id, date, count, count >= (checkin.target || 1));
            dialog.destroy();
        });
    }

    private showStats(checkin: Checkin): void {
        const t = this.plugin.t;
        const dates = Object.keys(checkin.records).sort();
        const success = dates.filter(d => checkin.records[d]?.success).length;
        let streak = 0;
        const cursor = new Date();
        cursor.setHours(12, 0, 0, 0);
        while (checkin.records[toDateStr(cursor)]?.success) {
            streak++;
            cursor.setDate(cursor.getDate() - 1);
        }
        const moods = dates.map(d => checkin.records[d]?.mood).filter((x): x is number => typeof x === "number");
        const average = moods.length ? moods.reduce((a, b) => a + b, 0) / moods.length : 0;
        const averageMood = moods.length ? moodOf(Math.round(average)) : null;
        new Dialog({
            title: `${t("checkinStats")} · ${checkin.title}`,
            width: "360px",
            content: `<div class="b3-dialog__content stm-dialog stm-checkin-stats">
  <div class="stm-stat-cards">
    <div class="stm-stat-card"><div class="stm-stat-label">${t("checkinTotalDays")}</div><div class="stm-stat-value">${dates.length}</div></div>
    <div class="stm-stat-card is-green"><div class="stm-stat-label">${t("checkinSuccessDays")}</div><div class="stm-stat-value">${success}</div></div>
  </div>
  <div class="stm-stat-sub">${t("checkinCurrentStreak", streak)}${averageMood ? ` · ${t("checkinAverageMood")} ${averageMood.emoji} ${average.toFixed(1)}` : ""}</div>
</div>`,
        });
    }
}
