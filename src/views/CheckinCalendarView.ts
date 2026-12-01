import type STMPlugin from "../index";
import type { Checkin } from "../types";
import { logicalToday, toDateStr } from "../domain/date";
import { h } from "../ui/dom";
import { icon } from "../ui/icons";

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
        const prev = h("button", { class: "b3-button b3-button--outline stm-btn", html: icon("chevronLeft", 14) });
        const next = h("button", { class: "b3-button b3-button--outline stm-btn", html: icon("chevronRight", 14) });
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
                    h("span", { class: "stm-checkin-calendar-icon", html: icon(record?.success ? "check" : "clock", 9) }),
                    h("span", { text: checkin.title }),
                ]);
                chip.addEventListener("click", () => this.plugin.openCheckinDialog(checkin));
                items.append(chip);
            }
            cell.append(items);
            grid.append(cell);
        }
        this.body.innerHTML = "";
        this.body.append(grid);
    }
}
