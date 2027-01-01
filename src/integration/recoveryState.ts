import { deletedFromRecord, deletedToRecord, mergeVersionedRecords, type VersionedRecord } from "../domain/merge";

export interface PendingRecord extends VersionedRecord {
    id: string;
    blockId: string;
    attempts: number;
    failedAt: number;
    updatedAt: number;
    lastError?: string;
}

export interface RecoveryFileState {
    records: PendingRecord[];
    deleted: Map<string, number>;
    revision: number;
    writeId?: string;
}

/** 兼容旧版 { version:1, records:[...] }；新增字段对旧版读取逻辑透明 */
export function parseRecoveryFile(raw: any): RecoveryFileState {
    const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray(raw.records) ? raw.records : [];
    const records: PendingRecord[] = [];
    for (const item of list) {
        if (!item || typeof item !== "object" || typeof item.blockId !== "string" || !item.blockId) continue;
        const failedAt = Number(item.failedAt) || Date.now();
        records.push({
            id: typeof item.id === "string" && item.id ? item.id : item.blockId,
            blockId: item.blockId,
            attempts: Math.max(1, Number(item.attempts) || 1),
            failedAt,
            updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : failedAt,
            lastError: typeof item.lastError === "string" ? item.lastError : undefined,
        });
    }
    const deleted = deletedFromRecord(raw && typeof raw === "object" ? raw.deleted : undefined);
    const revision = raw && typeof raw === "object" && typeof raw.revision === "number" && Number.isFinite(raw.revision)
        ? Math.max(0, Math.floor(raw.revision))
        : 0;
    const writeId = raw && typeof raw === "object" && typeof raw.writeId === "string" ? raw.writeId : undefined;
    return { records, deleted, revision, writeId };
}

export function serializeRecoveryFile(
    records: PendingRecord[],
    deleted: Map<string, number>,
    revision: number,
    writeId: string,
): any {
    return {
        version: 2,
        schema: 2,
        revision,
        writeId,
        records: records.map(r => ({
            id: r.id,
            blockId: r.blockId,
            attempts: r.attempts,
            failedAt: r.failedAt,
            updatedAt: r.updatedAt,
            ...(r.lastError ? { lastError: r.lastError } : {}),
        })),
        deleted: deletedToRecord(deleted),
    };
}

export function mergeRecoveryRecords(
    local: PendingRecord[],
    localDeleted: Map<string, number>,
    remote: PendingRecord[],
    remoteDeleted: Map<string, number>,
) {
    return mergeVersionedRecords(local, localDeleted, remote, deletedToRecord(remoteDeleted));
}
