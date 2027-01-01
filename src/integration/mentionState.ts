import { deletedFromRecord, deletedToRecord, mergeVersionedRecords, type VersionedRecord } from "../domain/merge";

export interface MentionRecord extends VersionedRecord {
    id: string;
    blockId: string;
    contactId: string;
    name: string;
    updatedAt: number;
}

export interface MentionFileState {
    items: MentionRecord[];
    deleted: Map<string, number>;
    revision: number;
    writeId?: string;
}

export function mentionId(blockId: string, contactId: string): string {
    return `${blockId}:${contactId}`;
}

/** 兼容旧版纯数组；元数据放在数组末尾的特殊元素里，旧版会把它当作无效项过滤掉 */
export function parseMentionFile(raw: any): MentionFileState {
    if (!Array.isArray(raw)) throw new Error("invalid contact mentions data");
    const items: MentionRecord[] = [];
    let meta: any = null;
    for (const entry of raw) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.__stmMeta && typeof entry.__stmMeta === "object") {
            meta = entry.__stmMeta;
            continue;
        }
        if (typeof entry.blockId !== "string" || typeof entry.contactId !== "string" || typeof entry.name !== "string") continue;
        items.push({
            id: typeof entry.id === "string" && entry.id ? entry.id : mentionId(entry.blockId, entry.contactId),
            blockId: entry.blockId,
            contactId: entry.contactId,
            name: entry.name,
            updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        });
    }
    let deleted = new Map<string, number>();
    let revision = 0;
    let writeId: string | undefined;
    if (meta && meta.schema === 2) {
        deleted = deletedFromRecord(meta.deleted);
        revision = typeof meta.revision === "number" && Number.isFinite(meta.revision)
            ? Math.max(0, Math.floor(meta.revision))
            : 0;
        writeId = typeof meta.writeId === "string" ? meta.writeId : undefined;
    }
    return { items, deleted, revision, writeId };
}

export function serializeMentionFile(
    items: MentionRecord[],
    deleted: Map<string, number>,
    revision: number,
    writeId: string,
): any[] {
    return [
        ...items.map(r => ({
            id: r.id,
            blockId: r.blockId,
            contactId: r.contactId,
            name: r.name,
            updatedAt: r.updatedAt,
        })),
        { __stmMeta: { schema: 2, revision, writeId, deleted: deletedToRecord(deleted) } },
    ];
}

export function mergeMentionRecords(
    localItems: MentionRecord[],
    localDeleted: Map<string, number>,
    remoteItems: MentionRecord[],
    remoteDeleted: Map<string, number>,
) {
    return mergeVersionedRecords(localItems, localDeleted, remoteItems, deletedToRecord(remoteDeleted));
}
