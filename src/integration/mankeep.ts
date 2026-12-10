import { Lunar } from "lunar-typescript";
import { api } from "../api";

const BASE = "/data/storage/petal/siyuan-mankeep";

export type MankeepKind = "birthday" | "anniversary";

export interface MankeepBaseEvent {
    id: string;
    title: string;
    kind: MankeepKind;
    personDocId: string;
    personName: string;
    /** 原始日期 YYYY-MM-DD */
    originalDate: string;
    lunar: boolean;
}

export interface MankeepOccurrence {
    id: string;
    title: string;
    kind: MankeepKind;
    personDocId: string;
    personName: string;
    date: string;
    years: number;
    /** 原始记录是否为农历 */
    lunar: boolean;
}

interface MankeepSettings {
    avId?: string;
    dbBlockId?: string;
    fieldMap?: Record<string, string>;
}

interface Anniversary {
    id?: string;
    personDocId?: string;
    title?: string;
    date?: string;
    /** 兼容 Mankeep 未来可能提供的农历标记 */
    isLunar?: boolean;
    lunar?: boolean;
    calendarType?: string;
}

interface AvRow {
    id: string;
    cells?: Array<{ value?: any }>;
}

interface AvDate {
    content?: number;
    isNotEmpty?: boolean;
}

let cache: { at: number; events: MankeepBaseEvent[] } | null = null;
const CACHE_MS = 60_000;

async function readJson<T>(name: string): Promise<T | null> {
    try {
        const res = await fetch("/api/file/getFile", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: `${BASE}/${name}` }),
        });
        if (!res.ok) return null;
        const text = await res.text();
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function ymd(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function loadBirthdays(settings: MankeepSettings): Promise<MankeepBaseEvent[]> {
    if (!settings.avId || !settings.dbBlockId) return [];
    try {
        const res = await api<{ view?: { columns?: any[]; rows?: AvRow[] } }>("/api/av/renderAttributeView", {
            id: settings.avId,
            blockID: settings.dbBlockId,
            page: 1,
            pageSize: 500,
        });
        const view = res?.view;
        if (!view?.columns?.length || !view.rows?.length) return [];
        const birthdayKey = settings.fieldMap?.birthday;
        const lunarKey = settings.fieldMap?.lunarBirthday;
        const primary = view.columns.find(c => c.type === "block");
        if (!birthdayKey || !primary) return [];
        const events: MankeepBaseEvent[] = [];
        for (const row of view.rows) {
            const cells = new Map<string, any>();
            for (const cell of row.cells || []) {
                const value = cell?.value;
                if (value?.keyID) cells.set(value.keyID, value);
            }
            const primaryValue = cells.get(primary.id)?.block;
            const birthday = cells.get(birthdayKey)?.date as AvDate | undefined;
            const ms = birthday?.isNotEmpty ? Number(birthday.content) : 0;
            if (!ms) continue;
            const date = new Date(ms);
            if (Number.isNaN(date.getTime())) continue;
            const lunar = lunarKey ? cells.get(lunarKey)?.checkbox?.checked === true : false;
            const personDocId = primaryValue?.id || "";
            const personName = (primaryValue?.content || "").replace(/\s+/g, " ").trim();
            if (!personDocId || !personName) continue;
            events.push({
                id: `birthday:${row.id}`,
                title: "生日",
                kind: "birthday",
                personDocId,
                personName,
                originalDate: ymd(date),
                lunar,
            });
        }
        return events;
    } catch (err) {
        console.warn("[stm] load Mankeep birthdays failed", err);
        return [];
    }
}

async function loadAnniversaries(people: Map<string, string>): Promise<MankeepBaseEvent[]> {
    const data = await readJson<{ anniversaries?: Anniversary[] }>("anniversaries.json");
    const list = Array.isArray(data?.anniversaries) ? data!.anniversaries : [];
    const events: MankeepBaseEvent[] = [];
    for (const item of list) {
        if (!item?.date || !item.personDocId) continue;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(item.date)) continue;
        const personName = people.get(item.personDocId) || item.personDocId;
        events.push({
            id: `anniversary:${item.id || `${item.personDocId}:${item.title || ""}:${item.date}`}`,
            title: item.title || "纪念日",
            kind: "anniversary",
            personDocId: item.personDocId,
            personName,
            originalDate: item.date,
            lunar: item.isLunar === true || item.lunar === true || item.calendarType === "lunar",
        });
    }
    return events;
}

/** 读取 Mankeep 的生日与纪念日基础数据（缓存 60 秒） */
export async function loadMankeepBaseEvents(force = false): Promise<MankeepBaseEvent[]> {
    if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.events;
    const settings = await readJson<MankeepSettings>("settings.json");
    if (!settings) return [];
    const birthdays = await loadBirthdays(settings);
    const people = new Map(birthdays.map(e => [e.personDocId, e.personName]));
    const anniversaries = await loadAnniversaries(people);
    const events = [...birthdays, ...anniversaries];
    cache = { at: Date.now(), events };
    return events;
}

function parseYmd(value: string): { y: number; m: number; d: number } | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return null;
    return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function occurrenceForYear(event: MankeepBaseEvent, year: number): { date: string; years: number } | null {
    const original = parseYmd(event.originalDate);
    if (!original || year < original.y) return null;
    if (event.lunar) {
        try {
            // Mankeep 的日期选择器存的是公历时间戳，但 isLunar 时月/日表示农历月/日，
            // 不能再把时间戳转成农历，否则会多转一次。
            const solar = Lunar.fromYmd(year, original.m, original.d).getSolar();
            return { date: `${solar.getYear()}-${String(solar.getMonth()).padStart(2, "0")}-${String(solar.getDay()).padStart(2, "0")}`, years: year - original.y };
        } catch {
            return null;
        }
    }
    return {
        date: `${year}-${String(original.m).padStart(2, "0")}-${String(original.d).padStart(2, "0")}`,
        years: year - original.y,
    };
}

/** 展开到某个日期范围内的生日/纪念日（按年重复） */
export async function loadMankeepOccurrences(from: string, to: string): Promise<MankeepOccurrence[]> {
    const base = await loadMankeepBaseEvents();
    const start = parseYmd(from);
    const end = parseYmd(to);
    if (!start || !end) return [];
    const out: MankeepOccurrence[] = [];
    for (const event of base) {
        for (let year = start.y; year <= end.y; year++) {
            const occ = occurrenceForYear(event, year);
            if (!occ || occ.date < from || occ.date > to) continue;
            const lunarLabel = event.lunar ? "（农历）" : "";
            let title = event.kind === "birthday" ? `生日 · ${event.personName}${lunarLabel}` : `${event.title} · ${event.personName}${lunarLabel}`;
            if (event.kind === "anniversary" && occ.years > 0) title += `（${occ.years} 周年）`;
            out.push({
                id: `${event.id}:${year}`,
                title,
                kind: event.kind,
                personDocId: event.personDocId,
                personName: event.personName,
                date: occ.date,
                years: occ.years,
                lunar: event.lunar,
            });
        }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
}
