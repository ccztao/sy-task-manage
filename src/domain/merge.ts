export interface VersionedRecord {
    id: string;
    updatedAt?: number;
}

/**
 * 按记录做确定性合并：比较 updatedAt，时间相同时用序列化内容打破平局；
 * 删除标记与记录冲突时删除优先（时间相同也视为删除生效）。
 */
export function mergeVersionedRecords<T extends VersionedRecord>(
    localItems: T[],
    localDeleted: Map<string, number>,
    remoteItems: T[],
    remoteDeleted: Record<string, number>,
): { items: T[]; deleted: Map<string, number> } {
    const deleted = new Map(localDeleted);
    for (const [id, ts] of Object.entries(remoteDeleted)) {
        if (ts > (deleted.get(id) || 0)) deleted.set(id, ts);
    }
    const items = new Map<string, T>();
    const consider = (item: T) => {
        const updated = item.updatedAt || 0;
        const tombstone = deleted.get(item.id);
        if (tombstone !== undefined && tombstone >= updated) return;
        const existing = items.get(item.id);
        if (!existing) {
            items.set(item.id, item);
            return;
        }
        const existingUpdated = existing.updatedAt || 0;
        if (updated > existingUpdated) {
            items.set(item.id, item);
        } else if (updated === existingUpdated && JSON.stringify(item) > JSON.stringify(existing)) {
            items.set(item.id, item);
        }
    };
    for (const item of remoteItems) consider(item);
    for (const item of localItems) consider(item);
    for (const [id, ts] of [...deleted]) {
        const item = items.get(id);
        if (item && (item.updatedAt || 0) > ts) deleted.delete(id);
    }
    return { items: [...items.values()], deleted };
}

export function deletedToRecord(deleted: Map<string, number>): Record<string, number> {
    return Object.fromEntries([...deleted.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export function deletedFromRecord(raw: any): Map<string, number> {
    const out = new Map<string, number>();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [id, ts] of Object.entries(raw)) {
        if (typeof ts === "number" && Number.isFinite(ts)) out.set(id, ts);
    }
    return out;
}
