import { getAllEditor, showMessage } from "siyuan";
import type STMPlugin from "../index";
import { getBlockRow } from "../api";
import { parseDateFromText } from "../domain/date";
import { syncSubtaskCheckbox } from "./subtasks";
import { enqueueBlockWrite, isBlockWritePending } from "./blockWriteQueue";

/** 插件里勾选顶层事项后，同步文档列表项的复选框 */
export function syncCompletionToBlock(plugin: STMPlugin, task: any): void {
    if (!task?.blockId || task.repeat) return;
    void enqueueBlockWrite(task.blockId, async () => {
        const ok = await syncSubtaskCheckbox(task);
        if (!ok) showMessage(plugin.t("docSyncFailed"), 3200, "error");
    }).catch(err => {
        console.warn("[stm] sync completion failed", err);
        showMessage(plugin.t("docSyncFailed"), 3200, "error");
    });
}

/** 文档里修改绑定块后，把标题/所在日期标题同步回事项 */
function cleanBlockTitle(content: string): string {
    // blocks.content 会把自定义链接的 siyuan:// 地址也拼进来，任务标题只保留可见文字
    return (content || "")
        .split("\n")[0]
        .replace(/\s*siyuan:\/\/\S+/g, "")
        .trim();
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
    const content = cleanBlockTitle(row.content || "");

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

interface SnapshotBlock {
    id: string;
    type: string;
    subtype: string;
    content: string;
    markdown: string;
    parent_id: string;
    root_id: string;
    created: string;
}

function blockCreatedMs(created: string): number {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(created || "");
    if (!m) return 0;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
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
                stmt: `SELECT id, type, subtype, content, markdown, parent_id, root_id, created FROM blocks WHERE root_id = '${rootId.replace(/'/g, "''")}' LIMIT 256 OFFSET ${offset}`,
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
async function scanBoundTaskBlocks(plugin: STMPlugin): Promise<void> {
    const tasks = plugin.store.tasks.filter(t => t.blockId && !isBlockWritePending(t.blockId));
    const byBlock = new Map<string, any>();
    for (const task of tasks) if (task.blockId) byBlock.set(task.blockId, task);
    const ids = [...byBlock.keys()];
    for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80).map(id => `'${id.replace(/'/g, "''")}'`).join(",");
        if (!chunk) continue;
        try {
            const res = await fetch("/api/query/sql", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    stmt: `SELECT b.id, b.type, b.subtype, b.content, b.markdown, b.parent_id, b.root_id, b.created, p.content AS parent_content, p.type AS parent_type FROM blocks b LEFT JOIN blocks p ON p.id = b.parent_id WHERE b.id IN (${chunk})`,
                }),
            });
            const json: any = await res.json();
            const rows: any[] = json?.data || [];
            for (const row of rows) {
                const task = byBlock.get(row.id);
                if (!task || isBlockWritePending(row.id)) continue;
                const content = cleanBlockTitle(row.content || "");
                const isDateHeading = row.type === "h" && !!parseDateFromText(content);
                if (content && !isDateHeading && content !== task.title) {
                    plugin.store.updateTask(task.id, { title: content });
                }
                if (row.parent_type === "h") {
                    const date = parseDateFromText(row.parent_content || "");
                    if (date && date !== task.startDate) plugin.store.updateTask(task.id, { startDate: date });
                }
                if (row.type === "i" && row.subtype === "t") {
                    const checked = /^-\s*\[[ xX]\]/.test(row.markdown || "");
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
}

/**
 * 文档编辑兜底轮询：Web 端有时不广播 move 事务，靠轮询同步打开的文档。
 * 只扫当前打开的文档，任务量小；标题和日期都参与比较，没有差异不写。
 */
export function startBlockSyncPoller(plugin: STMPlugin): () => void {
    const autoSince = Date.now();
    let busy = false;

    const autoCreate = async (blocks: Map<string, SnapshotBlock>, existing: Map<string, string>) => {
        const settings = plugin.store.settings;
        const headingLevel = settings.autoTaskHeadingLevel;
        for (const row of blocks.values()) {
            if (existing.has(row.id)) continue;
            const content = cleanBlockTitle(row.content || "");
            if (!content || (row.type === "h" && parseDateFromText(content))) continue;

            const isTaskList = settings.autoTaskFromList && row.type === "i" && row.subtype === "t"
                && /^-\s*\[[ xX]\]/.test(row.markdown || "");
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
            const task = plugin.store.createTask({
                title: content,
                startDate: date,
                blockId: row.id,
                docId: row.root_id || null,
                projectId,
            });
            existing.set(row.id, task.id);
            if (isTaskList && /^-\s*\[[xX]\]/.test(row.markdown || "")) {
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
                    const content = cleanBlockTitle(row.content || "");
                    const isDateHeading = row.type === "h" && !!parseDateFromText(content);
                    if (content && !isDateHeading && content !== task.title) {
                        plugin.store.updateTask(task.id, { title: content });
                    }
                    const date = dateOfBlock(blocks, row);
                    if (date && date !== task.startDate) {
                        plugin.store.updateTask(task.id, { startDate: date });
                    }
                    if (row.type === "i" && row.subtype === "t") {
                        const checked = /^-\s*\[[ xX]\]/.test(row.markdown || "");
                        if (checked && !task.completedAt && task.status !== "abandoned") {
                            plugin.store.updateTask(task.id, { status: "done", completedAt: Date.now() });
                        } else if (!checked && task.status === "done" && task.completedAt) {
                            plugin.store.updateTask(task.id, { status: "todo", completedAt: null });
                        }
                    }
                }
                await autoCreate(blocks, existing);
            }
            await scanBoundTaskBlocks(plugin);
        } finally {
            busy = false;
        }
    };
    const timer = window.setInterval(tick, 8000);
    void tick();
    return () => window.clearInterval(timer);
}
