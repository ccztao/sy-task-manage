import type STMPlugin from "../index";
import type { Checkin } from "../types";
import { MOODS } from "../domain/mood";
import { api, deleteBlock, getBlockRow, getChildBlocks, insertBlock } from "../api";

function stripAttrs(markdown: string): string {
    return markdown.replace(/\r?\n\{:[^}]*\}\s*$/, "").trimEnd();
}

function logMarkdown(checkin: Checkin, date: string, record: Checkin["records"][string]): string {
    const time = new Date(record.at);
    const hh = String(time.getHours()).padStart(2, "0");
    const mm = String(time.getMinutes()).padStart(2, "0");
    const result = record.success ? "成功" : "未达标";
    const events = record.events?.length ? record.events : [{ at: record.at, mood: record.mood }];
    const times = events.map(e => {
        const d = new Date(e.at);
        return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }).join("、");
    const moods = events.map(e => e.mood).filter((x): x is number => typeof x === "number");
    const moodLabels = [...new Set(moods)].map(value => MOODS.find(m => m.value === value)).filter(Boolean).map(m => `${m!.emoji} ${m!.label}`).join("、");
    return `> **打卡 · ${checkin.title}**\n>\n> 日期：${date}　时间：${times}\n>\n> 成果：${result}（${record.count}/${record.target}${checkin.unit || "次"}）${moodLabels ? `\n>\n> 心情：${moodLabels}` : ""}${checkin.note ? `\n>\n> 备注：${checkin.note}` : ""}`;
}

/** 打卡后把结果写进绑定块所在文档；同一天更新同一条记录 */
export async function syncCheckinLog(plugin: STMPlugin, checkin: Checkin, date: string): Promise<void> {
    if (!checkin.blockId) return;
    const record = checkin.records[date];
    try {
        if (!record) {
            return;
        }
        const markdown = stripAttrs(logMarkdown(checkin, date, record));
        if (record.logBlockId) {
            const existing = await getBlockRow(record.logBlockId);
            if (existing) {
                await api("/api/block/updateBlock", { id: record.logBlockId, dataType: "markdown", data: markdown });
                return;
            }
        }
        const row = await getBlockRow(checkin.blockId);
        if (!row) return;
        let parentId = row.parent_id || row.root_id || "";
        let previousId = row.id;
        if (row.type === "d") {
            parentId = row.id;
            const children = await getChildBlocks(row.id);
            previousId = children[children.length - 1]?.id || row.id;
        }
        const before = new Set((await getChildBlocks(parentId)).map(x => x.id));
        await insertBlock(previousId, parentId, markdown);
        const after = await getChildBlocks(parentId);
        const created = after.find(x => !before.has(x.id));
        if (created) {
            const records = { ...checkin.records, [date]: { ...record, logBlockId: created.id } };
            plugin.store.updateCheckin(checkin.id, { records });
        }
    } catch (err) {
        console.warn("[stm] write checkin log failed", err);
    }
}

/** 直接设置某天的打卡结果（成功/失败/部分完成/自定义次数） */
export async function setCheckinRecord(
    plugin: STMPlugin,
    checkinId: string,
    date: string,
    count: number,
    successOverride?: boolean
): Promise<void> {
    const checkin = plugin.store.getCheckin(checkinId);
    if (!checkin) return;
    const target = Math.max(1, checkin.target || 1);
    const nextCount = Math.max(0, Math.min(target, Math.floor(count)));
    const previous = checkin.records[date];
    const now = Date.now();
    const events = (previous?.events || []).slice(0, nextCount);
    while (events.length < nextCount) events.push({ at: now, mood: null });
    const record = {
        at: now,
        count: nextCount,
        target,
        success: successOverride ?? nextCount >= target,
        mood: previous?.mood || null,
        events,
        logBlockId: previous?.logBlockId || null,
    };
    plugin.store.updateCheckin(checkin.id, { records: { ...checkin.records, [date]: record } });
    const updated = plugin.store.getCheckin(checkin.id);
    if (updated) await syncCheckinLog(plugin, updated, date);
}

/** 更新某天的心情，不改变打卡次数/成功状态 */
export async function setCheckinMood(plugin: STMPlugin, checkinId: string, date: string, mood: number): Promise<void> {
    const checkin = plugin.store.getCheckin(checkinId);
    if (!checkin || mood < 1 || mood > 5) return;
    const previous = checkin.records[date];
    const now = Date.now();
    let record;
    if (previous) {
        const events = previous.events?.length ? [...previous.events] : [{ at: previous.at, mood: null }];
        events[events.length - 1] = { ...events[events.length - 1], mood };
        record = { ...previous, mood, events };
    } else {
        record = { at: now, count: 0, target: Math.max(1, checkin.target || 1), success: false, mood, events: [], logBlockId: null };
    }
    plugin.store.updateCheckin(checkin.id, { records: { ...checkin.records, [date]: record } });
    const updated = plugin.store.getCheckin(checkin.id);
    if (updated) await syncCheckinLog(plugin, updated, date);
}

export async function clearCheckinRecord(plugin: STMPlugin, checkinId: string, date: string): Promise<void> {
    const checkin = plugin.store.getCheckin(checkinId);
    const record = checkin?.records[date];
    if (!checkin) return;
    plugin.store.clearCheckin(checkin.id, date);
    if (record?.logBlockId) {
        try {
            await deleteBlock(record.logBlockId);
        } catch {
            /* ignore */
        }
    }
}

export async function removeCheckinLog(plugin: STMPlugin, checkin: Checkin, date: string): Promise<void> {
    const record = checkin.records[date];
    if (!record?.logBlockId) return;
    try {
        await deleteBlock(record.logBlockId);
    } catch {
        /* ignore */
    }
    const records = { ...checkin.records };
    delete records[date];
    plugin.store.updateCheckin(checkin.id, { records });
}
