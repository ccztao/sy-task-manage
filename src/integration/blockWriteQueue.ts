/** 同一绑定块的文档写入串行化，避免标题、日期、复选框并发覆盖 */
const pendingBlockWrites = new Map<string, number>();
const blockQueues = new Map<string, Promise<void>>();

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

export function enqueueBlockWrite(blockId: string, job: () => Promise<void>): Promise<void> {
    if (!blockId) return Promise.resolve();
    // 排队等待期间就要占住该块，不能等前一个慢任务结束才开始保护
    markBlockWritePending(blockId, 30000);
    const previous = blockQueues.get(blockId) || Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
        markBlockWritePending(blockId, 30000);
        try {
            await job();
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
