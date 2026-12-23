import { getAllEditor, showMessage } from "siyuan";
import type STMPlugin from "../index";
import { api, getBlockRow } from "../api";
import { parseDateFromText } from "../domain/date";
import { displayTitleFromMarkup } from "../domain/title";
import { syncBlockTitle } from "./blockBinding";
import { moveBlockUnderDate, moveBlockOutOfDate } from "./dateHeadings";
import { syncSubtaskCheckbox } from "./subtasks";
import { enqueueBlockWrite, isBlockWritePending } from "./blockWriteQueue";
import { isMarkdownTaskChecked, isMarkdownTaskItem } from "./blockMarkdown";
import { isAutoCreatePaused } from "./autoCreateGuard";

/** 插件里勾选顶层事项后，同步文档列表项的复选框 */
export function syncCompletionToBlock(plugin: STMPlugin, task: any): void {
    if (!task?.blockId || task.repeat) return;
    void enqueueBlockWrite(task.blockId, async () => {
        const ok = await syncSubtaskCheckbox(task);
        if (!ok) throw new Error("checkbox sync failed");
    }, {
        verify: () => verifyBlockCheckState(task.blockId, !!task.completedAt),
    }).catch(err => {
        console.warn("[stm] sync completion failed", err);
        showMessage(plugin.t("docSyncFailed"), 3200, "error");
    });
}

/** 列表项 blocks.content 会拼接子块文字，标题必须从 markdown 首行取 */
function titleFromBlock(row: any): string {
    if (row?.type === "i" && row?.markdown) {
        const first = String(row.markdown).split(/\r?\n/)[0]
            .replace(/^\s*[-*+]\s*(?:\[[ xX]\]\s*)?/, "")
            .replace(/^#{1,6}\s+/, "");
        return cleanBlockTitle(displayTitleFromMarkup(first));
    }
    // 段落/标题的 content 是显示文本；markdown 会保留块引用原始语法
    return cleanBlockTitle(displayTitleFromMarkup(row?.content || ""));
}

/** 文档里修改绑定块后，把标题/所在日期标题同步回事项 */
function cleanBlockTitle(content: string): string {
    // blocks.content 会把自定义链接的 siyuan:// 地址也拼进来，任务标题只保留可见文字
    return (content || "")
        .split("\n")[0]
        .replace(/\s*siyuan:\/\/\S+/g, "")
        .trim();
}

/** 读取块所在的最近日期标题；无日期时返回 null */
export async function readBlockDate(blockId: string): Promise<string | null> {
    let row = await getBlockRow(blockId);
    let parentId = row?.parent_id || "";
    for (let i = 0; i < 12 && parentId; i++) {
        const parent = await getBlockRow(parentId);
        if (!parent) return null;
        if (parent.type === "h") {
            const parsed = parseDateFromText(parent.content || "");
            if (parsed) return parsed;
        }
        parentId = parent.parent_id || "";
    }
    return null;
}

export async function verifyBlockTitle(blockId: string, expectedTitle: string): Promise<boolean> {
    const row = await getBlockRow(blockId);
    if (!row) return false;
    return titleFromBlock(row) === expectedTitle;
}

export async function verifyBlockDate(blockId: string, expectedDate: string | null): Promise<boolean> {
    const date = await readBlockDate(blockId);
    return expectedDate ? date === expectedDate : date === null;
}

export async function verifyBlockCheckState(blockId: string, expectedChecked: boolean): Promise<boolean> {
    const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: blockId });
    const kramdown = data?.kramdown || "";
    if (!isMarkdownTaskItem(kramdown)) return true;
    return isMarkdownTaskChecked(kramdown) === expectedChecked;
}

export interface BlockSnapshotExpectation {
    title?: string;
    date?: string | null;
    checked?: boolean;
}

export async function verifyBlockSnapshot(blockId: string, expected: BlockSnapshotExpectation): Promise<boolean> {
    if (expected.title !== undefined && !(await verifyBlockTitle(blockId, expected.title))) return false;
    if (expected.date !== undefined && !(await verifyBlockDate(blockId, expected.date))) return false;
    if (expected.checked !== undefined && !(await verifyBlockCheckState(blockId, expected.checked))) return false;
    return true;
}

export async function syncTaskFromBlock(plugin: STMPlugin, blockId: string): Promise<void> {
    // 所有从文档反向同步到事项的入口都必须先检查：插件自己写入期间不能用旧内容回滚
    if (isBlockWritePending(blockId)) {
        // 写入保护结束后必须再读一次，不能因为这一次跳过就永久丢失文档修改
        window.setTimeout(() => void syncTaskFromBlock(plugin, blockId), 1500);
        return;
    }
    const task = plugin.store.tasks.find(t => t.blockId === blockId);
    if (!task) return;
    const row = await getBlockRow(blockId);
    if (!row || row.type === "d") return;
    const content = titleFromBlock(row);

    // 绑定的是日期标题本身时不把日期当标题
    const isDateHeading = row.type === "h" && !!parseDateFromText(content);
    if (content && !isDateHeading && content !== task.title) {
        plugin.store.updateTask(task.id, { title: content });
    }

    let parentId = row.parent_id || "";
    let date: string | null = null;
    for (let i = 0; i < 12 && parentId; i++) {
        const parent = await getBlockRow(parentId);
        if (!parent) break;
        if (parent.type === "h") {
            const parsed = parseDateFromText(parent.content);
            if (parsed) {
                date = parsed;
                break;
            }
        }
        parentId = parent.parent_id || "";
    }
    if (date && date !== task.startDate) {
        plugin.store.updateTask(task.id, { startDate: date });
    }
}

/** 把事项当前状态重新写入绑定块（用于失败后的持久化重试） */
export async function reconcileTaskBlock(plugin: STMPlugin, blockId: string): Promise<boolean> {
    const task = plugin.store.tasks.find(t => t.blockId === blockId);
    if (!task) return true;
    const row = await getBlockRow(blockId);
    if (!row) return false;
    const content = titleFromBlock(row);
    const isDateHeading = row.type === "h" && !!parseDateFromText(content);
    if (content && !isDateHeading && content !== task.title) {
        const ok = await syncBlockTitle(blockId, content, task.title);
        if (!ok) return false;
    }
    if (!task.parentId) {
        const currentDate = await readBlockDate(blockId);
        if (task.startDate && currentDate !== task.startDate) {
            const ok = await moveBlockUnderDate(blockId, task.startDate, plugin.store.settings.dateHeadingLevel);
            if (!ok) return false;
        } else if (!task.startDate && currentDate) {
            const ok = await moveBlockOutOfDate(blockId);
            if (!ok) return false;
        }
    }
    if (!task.repeat && row.type === "i") {
        const ok = await syncSubtaskCheckbox(task);
        if (!ok) return false;
    }
    return true;
}

/** 检查绑定块是否已与事项状态一致 */
export async function verifyTaskBlockMatches(plugin: STMPlugin, blockId: string): Promise<boolean> {
    const task = plugin.store.tasks.find(t => t.blockId === blockId);
    if (!task) return true;
    return verifyBlockSnapshot(blockId, {
        title: task.title,
        ...(!task.parentId ? { date: task.startDate } : {}),
        ...(!task.repeat ? { checked: !!task.completedAt } : {}),
    });
}

interface SnapshotBlock {
    id: string;
    type: string;
    subtype: string;
    content: string;
    markdown: string;
    parent_id: string;
    root_id: string;
    created: string;
    updated?: string;
}

function blockCreatedMs(created: string): number {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(created || "");
    if (!m) return 0;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
}

function blockTime(ms: number): string {
    const d = new Date(Math.max(0, ms));
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function dateFromDom(blocks: Map<string, SnapshotBlock>, blockId: string): string | null {
    try {
        const safe = blockId.replace(/["\\]/g, "\\$&");
        const el = document.querySelector<HTMLElement>(`[data-node-id="${safe}"]`);
        const wysiwyg = el?.closest<HTMLElement>(".protyle-wysiwyg");
        if (!el || !wysiwyg) return null;
        let top: HTMLElement = el;
        while (top.parentElement && top.parentElement !== wysiwyg) top = top.parentElement;
        let prev = top.previousElementSibling as HTMLElement | null;
        while (prev) {
            const id = prev.getAttribute("data-node-id") || "";
            const row = blocks.get(id);
            if (row?.type === "h") {
                const date = parseDateFromText(row.content);
                if (date) return date;
            }
            prev = prev.previousElementSibling as HTMLElement | null;
        }
    } catch {
        /* ignore */
    }
    return null;
}

function dateOfBlock(blocks: Map<string, SnapshotBlock>, row: SnapshotBlock): string | null {
    return dateOfParent(blocks, row.parent_id) || dateFromDom(blocks, row.id);
}

function dateOfParent(blocks: Map<string, SnapshotBlock>, parentId: string): string | null {
    let current = parentId;
    for (let i = 0; i < 16 && current; i++) {
        const parent = blocks.get(current);
        if (!parent) break;
        if (parent.type === "h") {
            const parsed = parseDateFromText(parent.content);
            if (parsed) return parsed;
        }
        current = parent.parent_id;
    }
    return null;
}

async function readDocBlocks(rootId: string): Promise<Map<string, SnapshotBlock>> {
    const map = new Map<string, SnapshotBlock>();
    let offset = 0;
    while (true) {
        const res = await fetch("/api/query/sql", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                stmt: `SELECT id, type, subtype, content, markdown, parent_id, root_id, created, updated FROM blocks WHERE root_id = '${rootId.replace(/'/g, "''")}' LIMIT 256 OFFSET ${offset}`,
            }),
        });
        const json = await res.json();
        const rows: SnapshotBlock[] = json?.data || [];
        for (const row of rows) map.set(row.id, row);
        if (rows.length < 256) break;
        offset += 256;
        if (offset > 12000) break;
    }
    return map;
}

/** 直接按绑定块查询快照：不依赖 getAllEditor()，后台文档页签也能同步 */
async function scanBoundTaskBlocks(plugin: STMPlugin, since?: string): Promise<boolean> {
    const byBlock = new Map<string, any>();
    for (const task of plugin.store.tasks) if (task.blockId) byBlock.set(task.blockId, task);
    const ids = [...byBlock.keys()];
    let hadPending = false;
    const sinceClause = since ? ` AND b.updated >= '${since.replace(/'/g, "''")}'` : "";
    for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80).map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        if (!chunk) continue;
        try {
            const res = await fetch("/api/query/sql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    stmt: `SELECT b.id, b.type, b.subtype, b.content, b.markdown, b.parent_id, b.root_id, b.created, b.updated, p.content AS parent_content, p.type AS parent_type FROM blocks b LEFT JOIN blocks p ON p.id = b.parent_id WHERE b.id IN (${chunk})${sinceClause}`,
                }),
            });
            const json: any = await res.json();
            const rows: any[] = json?.data || [];
            for (const row of rows) {
                const task = byBlock.get(row.id);
                if (!task) continue;
                if (isBlockWritePending(row.id)) {
                    hadPending = true;
                    continue;
                }
                const content = titleFromBlock(row);
                const isDateHeading = row.type === "h" && !!parseDateFromText(content);
                if (content && !isDateHeading && content !== task.title) {
                    plugin.store.updateTask(task.id, { title: content });
                }
                if (row.parent_type === "h") {
                    const date = parseDateFromText(row.parent_content || "");
                    if (date && date !== task.startDate) plugin.store.updateTask(task.id, { startDate: date });
                }
                if (!task.repeat && row.type === "i" && row.subtype === "t") {
                    const checked = isMarkdownTaskChecked(row.markdown || "");
                    if (checked && !task.completedAt && task.status !== "abandoned") {
                        plugin.store.updateTask(task.id, { status: "done", completedAt: Date.now() });
                    } else if (!checked && task.status === "done" && task.completedAt) {
                        plugin.store.updateTask(task.id, { status: "todo", completedAt: null });
                    }
                }
            }
        } catch (err) {
            console.warn("[stm] scan bound task blocks failed", err);
        }
    }
    return hadPending;
}

/**
 * 文档编辑兜底轮询：Web 端有时不广播 move 事务，靠轮询同步打开的文档。
 * 只扫当前打开的文档，任务量小；标题和日期都参与比较，没有差异不写。
 */
export function startBlockSyncPoller(plugin: STMPlugin): () => void {
    const autoSince = Date.now();
    let busy = false;
    let lastFullScanAt = 0;
    let lastTickAt = 0;
    let lastBoundSignature = "";

    const ancestorTaskOf = (blocks: Map<string, SnapshotBlock>, row: SnapshotBlock, taskByBlock: Map<string, any>) => {
        let currentId = row.parent_id || "";
        let listId: string | null = null;
        for (let i = 0; i < 12 && currentId; i++) {
            const ancestor = blocks.get(currentId);
            if (!ancestor) break;
            if (ancestor.type === "l" && !listId) listId = ancestor.id;
            if (ancestor.type === "i" && ancestor.subtype === "t") {
                const parentTask = taskByBlock.get(ancestor.id);
                if (parentTask) return { parentTask, listId: listId || row.parent_id || null };
            }
            currentId = ancestor.parent_id || "";
        }
        return null;
    };

    const autoCreate = async (blocks: Map<string, SnapshotBlock>, existing: Map<string, string>, taskByBlock: Map<string, any>) => {
        if (isAutoCreatePaused()) return;
        const settings = plugin.store.settings;
        const headingLevel = settings.autoTaskHeadingLevel;
        for (const row of blocks.values()) {
            if (isAutoCreatePaused()) return;
            if (existing.has(row.id)) continue;
            const content = titleFromBlock(row);
            if (!content || (row.type === "h" && parseDateFromText(content))) continue;

            const isTaskList = settings.autoTaskFromList && row.type === "i" && row.subtype === "t"
                && isMarkdownTaskItem(row.markdown || "");
            const isHeading = row.type === "h" && (
                (headingLevel === "h5" && row.subtype === "h5") ||
                (headingLevel === "h6" && row.subtype === "h6") ||
                (headingLevel === "both" && (row.subtype === "h5" || row.subtype === "h6"))
            );
            if (!isTaskList && !isHeading) continue;
            // 任务列表只处理新输入的块；H5/H6 在启用设置后扫描当前文档已有标题
            if (isTaskList && blockCreatedMs(row.created) < autoSince - 1500) continue;

            const date = dateOfBlock(blocks, row);
            if (!date) continue;

            const projectId = await plugin.resolveTaskProject(row.id);
            // 标题自动收集只处理已关联项目文档的标题，避免其他文档干扰日历
            if (isHeading && !projectId) continue;

            // 文档里直接缩进写出的子任务：归到最近的已绑定父任务，而不是变成独立的日历任务
            let parentTaskId: string | null = null;
            let parentListId: string | null = null;
            if (isTaskList) {
                const parentInfo = ancestorTaskOf(blocks, row, taskByBlock);
                if (parentInfo) {
                    parentTaskId = parentInfo.parentTask.id;
                    parentListId = parentInfo.listId;
                }
            }
            const task = plugin.store.createTask({
                title: content,
                startDate: date,
                blockId: row.id,
                docId: row.root_id || null,
                projectId,
                parentId: parentTaskId,
            });
            existing.set(row.id, task.id);
            taskByBlock.set(row.id, task);
            if (parentTaskId && parentListId) {
                const parentTask = plugin.store.getTask(parentTaskId);
                if (parentTask && !parentTask.subtaskListId) {
                    plugin.store.updateTask(parentTaskId, { subtaskListId: parentListId });
                }
            }
            if (isTaskList && isMarkdownTaskChecked(row.markdown || "")) {
                plugin.store.updateTask(task.id, { status: "done", completedAt: Date.now() });
            }
        }
    };

    const tick = async () => {
        if (busy || document.visibilityState === "hidden") return;
        // 弹窗打开时优先保证交互响应；只跳过可见弹窗，隐藏残留的 DOM 不能永久暂停同步
        const openDialog = Array.from(document.querySelectorAll<HTMLElement>(".b3-dialog, .stm-dialog"))
            .some(el => el.offsetParent !== null);
        if (openDialog) return;
        busy = true;
        const tickStartedAt = Date.now();
        try {
            const roots = new Set<string>();
            try {
                for (const editor of getAllEditor()) {
                    const root = editor?.protyle?.block?.rootID;
                    if (root) roots.add(root);
                }
            } catch {
                /* ignore */
            }
            for (const root of roots) {
                const blocks = await readDocBlocks(root);
                if (!blocks.size) continue;
                const existing = new Map<string, string>();
                const taskByBlock = new Map<string, (typeof plugin.store.tasks)[number]>();
                for (const task of plugin.store.tasks) {
                    if (task.blockId) {
                        taskByBlock.set(task.blockId, task);
                        existing.set(task.blockId, task.id);
                    }
                }
                // 只检查当前文档里真实存在的绑定块，避免每个文档都遍历全部事项
                for (const row of blocks.values()) {
                    const task = taskByBlock.get(row.id);
                    if (!task || isBlockWritePending(row.id)) continue;
                    if (!task.parentId && row.type === "i" && row.subtype === "t") {
                        const parentInfo = ancestorTaskOf(blocks, row, taskByBlock);
                        if (parentInfo && parentInfo.parentTask.id !== task.id) {
                            plugin.store.updateTask(task.id, { parentId: parentInfo.parentTask.id });
                            if (parentInfo.listId && !parentInfo.parentTask.subtaskListId) {
                                plugin.store.updateTask(parentInfo.parentTask.id, { subtaskListId: parentInfo.listId });
                            }
                        }
                    }
                    const content = titleFromBlock(row);
                    const isDateHeading = row.type === "h" && !!parseDateFromText(content);
                    if (content && !isDateHeading && content !== task.title) {
                        plugin.store.updateTask(task.id, { title: content });
                    }
                    const date = dateOfBlock(blocks, row);
                    if (date && date !== task.startDate) {
                        plugin.store.updateTask(task.id, { startDate: date });
                    }
                    if (!task.repeat && row.type === "i" && row.subtype === "t") {
                        const checked = isMarkdownTaskChecked(row.markdown || "");
                        if (checked && !task.completedAt && task.status !== "abandoned") {
                            plugin.store.updateTask(task.id, { status: "done", completedAt: Date.now() });
                        } else if (!checked && task.status === "done" && task.completedAt) {
                            plugin.store.updateTask(task.id, { status: "todo", completedAt: null });
                        }
                    }
                }
                await autoCreate(blocks, existing, taskByBlock);
            }
            const boundSignature = plugin.store.tasks
                .filter(t => t.blockId)
                .map(t => t.blockId)
                .sort()
                .join(",");
            const full = !lastFullScanAt
                || Date.now() - lastFullScanAt >= 60000
                || boundSignature !== lastBoundSignature;
            const since = full || !lastTickAt ? undefined : blockTime(lastTickAt - 2000);
            const hadPending = await scanBoundTaskBlocks(plugin, since);
            lastBoundSignature = boundSignature;
            if (full) lastFullScanAt = tickStartedAt;
            // 有 pending 块时不要推进水位，下一轮重新读取这段时间的变更
            if (!hadPending) lastTickAt = tickStartedAt;
        } finally {
            busy = false;
        }
    };
    const timer = window.setInterval(tick, 8000);
    void tick();
    return () => window.clearInterval(timer);
}
