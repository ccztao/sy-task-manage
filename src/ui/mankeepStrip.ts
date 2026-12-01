import type STMPlugin from "../index";
import { addDays, formatDateHuman, logicalToday } from "../domain/date";
import { h } from "./dom";
import { icon } from "./icons";
import { maskText } from "./privacy";
import { openBoundBlock } from "../api";
import { loadMankeepOccurrences, type MankeepOccurrence } from "../integration/mankeep";

export async function loadMankeepForStrip(plugin: STMPlugin, days = 180): Promise<MankeepOccurrence[]> {
    if (!plugin.store.settings.mankeepEnabled) return [];
    const today = logicalToday(plugin.store.settings.dayStartTime);
    return loadMankeepOccurrences(today, addDays(today, days));
}

export function renderMankeepStrip(plugin: STMPlugin, events: MankeepOccurrence[]): HTMLElement | null {
    if (!events.length) return null;
    const t = plugin.t;
    const privacy = !!plugin.store.settings.privacyMode;
    const today = logicalToday(plugin.store.settings.dayStartTime);
    const wrap = h("section", { class: "stm-mankeep-strip" });
    wrap.append(
        h("div", { class: "stm-mankeep-strip-title" }, [
            h("span", { class: "stm-mankeep-strip-icon", html: icon("calendar", 14) }),
            h("span", { text: t("mankeepStripTitle") }),
            h("span", { class: "stm-mankeep-strip-count", text: String(events.length) }),
        ])
    );
    const list = h("div", { class: "stm-mankeep-strip-list" });
    for (const event of events.slice(0, 12)) {
        const chip = h("button", {
            class: `stm-mankeep-chip is-${event.kind}`,
            title: `${event.date}${event.personName ? ` · ${event.personName}` : ""}`,
        }, [
            h("span", { class: "stm-mankeep-chip-date", text: formatDateHuman(event.date, today) }),
            h("span", { class: "stm-mankeep-chip-title", text: privacy ? maskText(event.title) : event.title }),
        ]);
        chip.addEventListener("click", () => {
            if (event.personDocId) void openBoundBlock(plugin.app, event.personDocId);
        });
        list.append(chip);
    }
    wrap.append(list);
    return wrap;
}
