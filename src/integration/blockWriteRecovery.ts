import type STMPlugin from "../index";
import { enqueueBlockWrite, isBlockWritePending, setBlockWriteOutcomeHandler, type BlockWriteOutcome } from "./blockWriteQueue";
import { reconcileTaskBlock, verifyTaskBlockMatches } from "./blockSync";
import { readPluginFile } from "../storage";
import { mergeVersionedRecords } from "../domain/merge";
import { parseRecoveryFile, serializeRecoveryFile, type PendingRecord } from "./recoveryState";

const FILE = "pending-writes.json";
const RETRY_INTERVAL = 30_000;

interface RecoveryState {
    records: Map<string, PendingRecord>;
    tombstones: Map<string, number>;
    revision: number;
    version: number;
    saveChain: Promise<void>;
}

let currentState: RecoveryState | null = null;
let currentPlugin: STMPlugin | null = null;
let retrying = false;
const countListeners = new Set<() => void>();

function notifyCount(): void {
    for (const listener of countListeners) {
        try {
            listener();
        } catch (err) {
            console.warn("[stm] pending write listener failed", err);
        }
    }
}

export function getPendingWriteCount(): number {
    return currentState?.records.size || 0;
}

export function onPendingWritesChange(listener: () => void): () => void {
    countListeners.add(listener);
    return () => countListeners.delete(listener);
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error || "unknown");
}

function newWriteId(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }
}

function persist(plugin: STMPlugin, state: RecoveryState): Promise<void> {
    state.saveChain = state.saveChain.catch(() => undefined).then(async () => {
        for (let attempt = 0; attempt < 5; attempt++) {
            const version = state.version;
            const localRecords = [...state.records.values()];
            const localDeleted = new Map(state.tombstones);
            const remoteRes = await readPluginFile(plugin.name, FILE);
            if (remoteRes.status === "error") {
                console.warn("[stm] save pending writes failed: read", remoteRes.error);
                return;
            }
            let remoteRecords: PendingRecord[] = [];
            let remoteDeleted: Record<string, number> = {};
            let remoteRevision = 0;
            if (remoteRes.status === "ok") {
                try {
                    const remote = parseRecoveryFile(remoteRes.data);
                    remoteRecords = remote.records;
                    remoteDeleted = Object.fromEntries(remote.deleted);
                    remoteRevision = remote.revision;
                } catch (err) {
                    console.warn("[stm] save pending writes failed: parse", err);
                    return;
                }
            }
            const merged = mergeVersionedRecords(localRecords, localDeleted, remoteRecords, remoteDeleted);
            const revision = Math.max(remoteRevision, state.revision) + 1;
            const writeId = newWriteId();
            const payload = serializeRecoveryFile(merged.items, merged.deleted, revision, writeId);
            let res: any;
            try {
                res = await plugin.saveData(FILE, payload);
            } catch (err) {
                console.warn("[stm] save pending writes failed", err);
                return;
            }
            if (res && typeof res === "object" && typeof res.code === "number" && res.code !== 0) {
                console.warn("[stm] save pending writes failed:", res.msg || res.code);
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 15));
            const checkRes = await readPluginFile(plugin.name, FILE);
            if (checkRes.status === "error") {
                console.warn("[stm] verify pending writes failed:", checkRes.error);
                return;
            }
            if (checkRes.status !== "ok") continue;
            let check;
            try {
                check = parseRecoveryFile(checkRes.data);
            } catch {
                continue;
            }
            if (check.writeId !== writeId) {
                state.revision = Math.max(state.revision, check.revision);
                continue;
            }
            state.revision = check.revision;
            // 保存期间若本窗口又产生新的失败/成功记录，不覆盖最新内存状态，交给排队中的下一次保存
            if (state.version === version) {
                state.records = new Map(merged.items.map(record => [record.blockId, record]));
                state.tombstones = merged.deleted;
            }
            notifyCount();
            return;
        }
        console.warn("[stm] save pending writes failed: too many conflicts");
    });
    return state.saveChain;
}

function noteOutcome(plugin: STMPlugin, state: RecoveryState, outcome: BlockWriteOutcome): void {
    if (outcome.ok) {
        if (state.records.delete(outcome.blockId)) {
            state.tombstones.set(outcome.blockId, outcome.at);
            state.version++;
            void persist(plugin, state);
            notifyCount();
        }
        return;
    }
    const previous = state.records.get(outcome.blockId);
    const record: PendingRecord = {
        id: outcome.blockId,
        blockId: outcome.blockId,
        attempts: (previous?.attempts || 0) + 1,
        failedAt: outcome.at,
        updatedAt: outcome.at,
        lastError: errorText(outcome.error),
    };
    const changed = !previous || previous.attempts !== record.attempts || previous.lastError !== record.lastError;
    state.tombstones.delete(outcome.blockId);
    state.records.set(outcome.blockId, record);
    state.version++;
    void persist(plugin, state);
    if (changed) notifyCount();
}

async function retryRecord(plugin: STMPlugin, blockId: string): Promise<void> {
    if (isBlockWritePending(blockId)) return;
    const task = plugin.store.tasks.find(t => t.blockId === blockId);
    if (!task) return;
    try {
        await enqueueBlockWrite(blockId, async () => {
            const ok = await reconcileTaskBlock(plugin, blockId);
            if (!ok) throw new Error("reconcile task block failed");
        }, {
            verify: () => verifyTaskBlockMatches(plugin, blockId),
        });
    } catch (err) {
        console.warn("[stm] retry pending block write failed", blockId, err);
    }
}

/** 用户手动触发一次重试，返回仍未同步的数量 */
export async function retryPendingWritesNow(plugin: STMPlugin = currentPlugin as STMPlugin): Promise<number> {
    if (!plugin || !currentState || retrying) return getPendingWriteCount();
    retrying = true;
    try {
        for (const blockId of [...currentState.records.keys()]) {
            if (!plugin.store.tasks.some(t => t.blockId === blockId)) {
                currentState.records.delete(blockId);
                currentState.tombstones.set(blockId, Date.now());
                currentState.version++;
                await persist(plugin, currentState);
                continue;
            }
            await retryRecord(plugin, blockId);
        }
        notifyCount();
    } finally {
        retrying = false;
    }
    return getPendingWriteCount();
}

/**
 * 启动文档写入失败重试：只持久化失败 blockId，具体目标状态始终从 Store 读取。
 * 成功写入会清除记录；失败会保留并每 30 秒重试。
 */
export async function startBlockWriteRecovery(plugin: STMPlugin): Promise<() => void> {
    const state: RecoveryState = {
        records: new Map(),
        tombstones: new Map(),
        revision: 0,
        version: 0,
        saveChain: Promise.resolve(),
    };
    try {
        const res = await readPluginFile(plugin.name, FILE);
        if (res.status === "ok") {
            const parsed = parseRecoveryFile(res.data);
            state.records = new Map(parsed.records.map(record => [record.blockId, record]));
            state.tombstones = parsed.deleted;
            state.revision = parsed.revision;
        } else if (res.status === "error") {
            console.warn("[stm] load pending writes failed:", res.error);
        }
    } catch (err) {
        console.warn("[stm] load pending writes failed", err);
    }
    currentState = state;
    currentPlugin = plugin;
    setBlockWriteOutcomeHandler(outcome => noteOutcome(plugin, state, outcome));
    notifyCount();

    const health = async () => {
        for (const blockId of [...state.records.keys()]) {
            if (!plugin.store.tasks.some(t => t.blockId === blockId)) {
                state.records.delete(blockId);
                state.tombstones.set(blockId, Date.now());
                state.version++;
                void persist(plugin, state);
                notifyCount();
                continue;
            }
            await retryRecord(plugin, blockId);
        }
    };

    void health();
    const timer = setInterval(() => void health(), RETRY_INTERVAL);
    return () => {
        clearInterval(timer);
        if (currentPlugin === plugin) {
            currentPlugin = null;
            currentState = null;
        }
        setBlockWriteOutcomeHandler(null);
        void persist(plugin, state).catch(() => undefined);
    };
}
