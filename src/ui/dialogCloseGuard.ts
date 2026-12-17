/** 关闭编辑弹窗后短暂忽略同一点击落到任务完成按钮上，避免“关窗即完成” */
const recent = new Map<string, number>();

export function markTaskDialogClosed(taskId?: string | null): void {
    if (!taskId) return;
    recent.set(taskId, Date.now());
}

export function isTaskDialogCloseGuard(taskId: string, ms = 500): boolean {
    const at = recent.get(taskId) || 0;
    if (!at) return false;
    if (Date.now() - at >= ms) {
        recent.delete(taskId);
        return false;
    }
    return true;
}
