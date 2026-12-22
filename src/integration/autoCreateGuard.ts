/** 插件自己插入任务块时，短暂停用“自动收集任务列表”，避免异步写入过程中被扫描成重复事项 */
let pausedUntil = 0;

export function pauseAutoCreate(ms = 10000): void {
    pausedUntil = Math.max(pausedUntil, Date.now() + ms);
}

export function isAutoCreatePaused(): boolean {
    return Date.now() < pausedUntil;
}
