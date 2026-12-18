import type STMPlugin from "../index";
import { enqueueBlockWrite, isBlockWritePending, setBlockWriteOutcomeHandler, type BlockWriteOutcome } from "./blockWriteQueue";
import { reconcileTaskBlock, verifyTaskBlockMatches } from "./blockSync";

const FILE = "pending-writes.json";
const RETRY_INTERVAL = 30_000;

interface PendingWriteRecord {
    blockId: string;
    attempts: number;
    failedAt: number;
    lastError?: string;
}

interface RecoveryState {
    records: Map<string, PendingWriteRecord>;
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

function readRecords(raw: any): Map<string, PendingWriteRecord> {
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.records) ? raw.records : [];
    const map = new Map<string, PendingWriteRecord>();
    for (const item of list) {
        if (!item || typeof item.blockId !== "string" || !item.blockId) continue;
        map.set(item.blockId, {
            blockId: item.blockId,
            attempts: Math.max(1, Number(item.attempts) || 1),
            failedAt: Number(item.failedAt) || Date.now(),
            lastError: typeof item.lastError === "string" ? item.lastError : undefined,
        });
    }
    return map;
}

function persist(plugin: STMPlugin, state: RecoveryState): Promise<void> {
    const data = { version: 1, records: [...state.records.values()] };
    state.saveChain = state.saveChain.catch(() => undefined).then(async () => {
        try {
            await plugin.saveData(FILE, data);
        } catch (err) {
            console.warn("[stm] save pending writes failed", err);
        }
    });
    return state.saveChain;
}

function noteOutcome(plugin: STMPlugin, state: RecoveryState, outcome: BlockWriteOutcome): void {
    if (outcome.ok) {
        if (state.records.delete(outcome.blockId)) {
            void persist(plugin, state);
            notifyCount();
        }
        return;
    }
    const previous = state.records.get(outcome.blockId);
    const record: PendingWriteRecord = {
        blockId: outcome.blockId,
        attempts: (previous?.attempts || 0) + 1,
        failedAt: outcome.at,
        lastError: errorText(outcome.error),
    };
    const changed = !previous || previous.attempts !== record.attempts || previous.lastError !== record.lastError;
    state.records.set(outcome.blockId, record);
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
    const state: RecoveryState = { records: new Map(), saveChain: Promise.resolve() };
    try {
        const raw = await plugin.loadData(FILE);
        state.records = readRecords(raw);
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
