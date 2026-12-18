/** 同一绑定块的文档写入串行化，避免标题、日期、复选框并发覆盖 */
const pendingBlockWrites = new Map<string, number>();
const blockQueues = new Map<string, Promise<void>>();

export interface BlockWriteOptions {
    /** 写入后回读确认；返回 false 视为写入失败 */
    verify?: () => Promise<boolean>;
    /** 读取校验的退避时间，单位毫秒 */
    verifyDelaysMs?: number[];
}

export interface BlockWriteOutcome {
    blockId: string;
    ok: boolean;
    error?: unknown;
    verified?: boolean;
    at: number;
}

type OutcomeHandler = (outcome: BlockWriteOutcome) => void;
let outcomeHandler: OutcomeHandler | null = null;

/** 持久化/提示等副作用挂钩，统一在写入成功或失败后触发 */
export function setBlockWriteOutcomeHandler(handler: OutcomeHandler | null): void {
    outcomeHandler = handler;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function markBlockWritePending(blockId: string, ms = 8000): void {
    if (!blockId) return;
    pendingBlockWrites.set(blockId, Date.now() + ms);
}

export function isBlockWritePending(blockId: string): boolean {
    const until = pendingBlockWrites.get(blockId) || 0;
    if (until <= Date.now()) {
        pendingBlockWrites.delete(blockId);
        return false;
    }
    return true;
}

async function verifyAfterWrite(blockId: string, options: BlockWriteOptions): Promise<boolean> {
    if (!options.verify) return true;
    const delays = options.verifyDelaysMs || [0, 80, 180, 350, 700, 1200, 1800];
    for (const delay of delays) {
        if (delay > 0) await sleep(delay);
        try {
            if (await options.verify()) {
                markBlockWritePending(blockId, 5000);
                return true;
            }
        } catch (err) {
            console.warn("[stm] verify block write failed", err);
        }
    }
    return false;
}

export function enqueueBlockWrite(blockId: string, job: () => Promise<void>, options: BlockWriteOptions = {}): Promise<void> {
    if (!blockId) return Promise.resolve();
    // 排队等待期间就要占住该块，不能等前一个慢任务结束才开始保护
    markBlockWritePending(blockId, 30000);
    const previous = blockQueues.get(blockId) || Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
        markBlockWritePending(blockId, 30000);
        let verified = false;
        try {
            await job();
            verified = await verifyAfterWrite(blockId, options);
            if (!verified) throw new Error(`block write verification failed: ${blockId}`);
            outcomeHandler?.({ blockId, ok: true, verified: true, at: Date.now() });
        } catch (error) {
            try {
                outcomeHandler?.({ blockId, ok: false, error, verified, at: Date.now() });
            } catch (err) {
                console.warn("[stm] block write outcome handler failed", err);
            }
            throw error;
        } finally {
            markBlockWritePending(blockId, 5000);
        }
    });
    const settled = next.catch(() => undefined);
    blockQueues.set(blockId, settled);
    void settled.then(() => {
        if (blockQueues.get(blockId) === settled) blockQueues.delete(blockId);
    });
    return next;
}
