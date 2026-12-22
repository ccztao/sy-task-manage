import type { Store } from "../store";
import type { Task } from "../types";
import { api, getBlockRow, getChildBlocks, insertBlock, insertBlockWithResult, appendBlockWithResult, prependBlock, deleteBlock, moveBlock } from "../api";
import { bindTaskToBlock } from "./blockBinding";
import { setMarkdownTaskChecked } from "./blockMarkdown";
import { pauseAutoCreate } from "./autoCreateGuard";
import { markBlockWritePending } from "./blockWriteQueue";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitBlockRow(blockId: string, attempts = 50): Promise<any | null> {
    for (let i = 0; i < attempts; i++) {
        const row = await getBlockRow(blockId);
        if (row) return row;
        await sleep(100);
    }
    return null;
}

async function waitNewChild(parentId: string, before: Set<string>, attempts = 40): Promise<any | null> {
    for (let i = 0; i < attempts; i++) {
        await sleep(100);
        const children = (await getChildBlocks(parentId)) || [];
        const fresh = children.find(x => !before.has(x.id));
        if (fresh) return fresh;
    }
    return null;
}

/**
 * 把普通段落或标题父任务转成任务列表项：父子任务自然嵌套，复选框保持一致。
 * updateBlock 不会改变块类型，所以插入一个同位置的列表块，再迁移已有子任务列表并删除旧块。
 */
export async function convertParentToTaskList(store: Store, parent: Task): Promise<boolean> {
    if (!parent.blockId) return false;
    const row = await waitBlockRow(parent.blockId);
    if (!row || row.type === "d") return false;
    if (row.type === "i") return true;
    try {
        pauseAutoCreate(30000);
        if ((await getChildBlocks(parent.blockId)).length) return false;
        const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: parent.blockId });
        const kramdown = (data?.kramdown || "").replace(/\r?\n\{: ?[^}]*\}\s*$/, "").trimEnd();
        if (!kramdown) return false;
        const lines = kramdown.split(/\r?\n/);
        const body = lines[0]
            .replace(/^#{1,6}\s+/, "")
            .replace(/^-\s*(?:\[[ xX]\]\s*)?/, "");
        if (!body.trim()) return false;
        const container = row.parent_id || row.root_id;
        if (!container) return false;
        const before = new Set((await getChildBlocks(container)).map(x => x.id));
        const inserted = await insertBlockWithResult(parent.blockId, container, `- [ ] ${body}`);
        let created: any = inserted.blockId ? { id: inserted.blockId, type: inserted.listId ? "l" : "i" } : await waitNewChild(container, before, 50);
        if (!created) return false;
        let item: any = inserted.taskItemId ? { id: inserted.taskItemId } : null;
        if (!item) {
            if (created.type === "l") {
                const listBefore = new Set((await getChildBlocks(created.id)).map(x => x.id));
                item = await waitNewChild(created.id, listBefore, 30);
            } else {
                item = created;
            }
        }
        if (!item) return false;
        const newBlockId = item.id;
        const listId = parent.subtaskListId || null;
        if (listId) {
            const listRow = await getBlockRow(listId);
            if (listRow) await moveBlock(listId, undefined, newBlockId);
        }
        // 删除旧占位块是转换的一部分，不能触发 ws 删除回调把 Task 删掉
        markBlockWritePending(parent.blockId, 30000);
        await deleteBlock(parent.blockId);
        store.updateTask(parent.id, { blockId: newBlockId });
        parent.blockId = newBlockId;
        await bindTaskToBlock(parent.id, newBlockId, parent.startDate);
        return true;
    } catch (err) {
        console.warn("[stm] convert parent task to list failed", err);
        return false;
    }
}

/** 可选：把普通段落父任务转成 H5/H6 标题；列表项/已有标题不强行转换 */
export async function convertParentToHeading(store: Store, parent: Task, level: 5 | 6): Promise<boolean> {
    if (!parent.blockId) return false;
    const row = await getBlockRow(parent.blockId);
    if (!row || row.type === "d") return false;
    try {
        const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: parent.blockId });
        const kramdown = (data?.kramdown || "").replace(/\r?\n\{:[^}]*\}\s*$/, "").trimEnd();
        if (!kramdown) return false;
        const lines = kramdown.split(/\r?\n/);
        const body = lines[0]
            .replace(/^#{1,6}\s+/, "")
            .replace(/^-\s*(?:\[[ xX]\]\s*)?/, "");
        if (!body.trim()) return false;
        lines[0] = `${"#".repeat(level)} ${body}`;
        await api("/api/block/updateBlock", {
            id: parent.blockId,
            dataType: "markdown",
            data: lines.join("\n"),
        });
        // updateBlock 是异步事务，立即读 blocks 可能还是旧类型；写入成功即可
        await bindTaskToBlock(parent.id, parent.blockId, parent.startDate);
        return true;
    } catch (err) {
        console.warn("[stm] convert parent task to heading failed", err);
        return false;
    }
}

const attachQueues = new Map<string, Promise<string | null>>();

/** 同一父任务的子任务写入串行执行，避免并发触发多次父块转换 */
export function attachSubtaskBlock(store: Store, parent: Task, child: Task, title: string): Promise<string | null> {
    const key = parent.id;
    const previous = attachQueues.get(key) || Promise.resolve(null);
    const next = previous.catch(() => null).then(() => attachSubtaskBlockInner(store, parent, child, title));
    attachQueues.set(key, next);
    void next.then(() => {
        if (attachQueues.get(key) === next) attachQueues.delete(key);
    }, () => {
        if (attachQueues.get(key) === next) attachQueues.delete(key);
    });
    return next;
}

/** 在父事项块下面创建/追加一个子任务列表，并返回子任务列表项块 ID */
async function attachSubtaskBlockInner(store: Store, parent: Task, child: Task, title: string): Promise<string | null> {
    // 前一个同父任务写入可能已转换父块 / 改变 blockId，重新从 store 取最新值
    const freshParent = store.getTask(parent.id);
    if (freshParent) {
        parent.blockId = freshParent.blockId;
        parent.subtaskListId = freshParent.subtaskListId;
    }
    if (!parent.blockId) return null;
    pauseAutoCreate(30000);
    let parentRow = await waitBlockRow(parent.blockId, 50);
    if (!parentRow || parentRow.type === "d") return null;
    if (parentRow.type === "p" && store.settings.subtaskParentHeading === "list") {
        if (await convertParentToTaskList(store, parent)) {
            parentRow = (await waitBlockRow(parent.blockId)) || parentRow;
        }
    } else if (parentRow.type === "p" && store.settings.subtaskParentHeading !== "auto") {
        const level = store.settings.subtaskParentHeading === "h6" ? 6 : 5;
        if (await convertParentToHeading(store, parent, level)) {
            parentRow = (await getBlockRow(parent.blockId)) || parentRow;
        }
    }
    const markdown = `- [ ] ${title.replace(/\s+/g, " ").trim()}`;
    let listId = parent.subtaskListId || null;
    let itemId: string | null = null;
    try {
        if (listId) {
            const listRow = await getBlockRow(listId);
            if (!listRow) listId = null;
        }
        if (listId) {
            const items = (await getChildBlocks(listId)) || [];
            const before = new Set(items.map(x => x.id));
            const last = items[items.length - 1];
            const inserted = last
                ? await insertBlockWithResult(last.id, listId, markdown)
                : await prependBlock(listId, markdown).then(() => null);
            if (inserted?.taskItemId) itemId = inserted.taskItemId;
            if (!itemId) {
                const fresh = await waitNewChild(listId, before, 40);
                if (fresh) {
                    if (fresh.type === "l") {
                        itemId = (await getChildBlocks(fresh.id))?.[0]?.id || null;
                    } else {
                        itemId = fresh.id;
                    }
                }
            }
        } else {
            // 列表项父任务：必须 appendBlock 到父项内才能形成嵌套子列表；
            // 标题/段落：仍把列表作为兄弟块放在父块后面。
            const insertParent = parentRow.type === "i" ? parent.blockId : (parentRow.parent_id || parent.blockId);
            const before = new Set(((await getChildBlocks(insertParent)) || []).map(x => x.id));
            let inserted: any = null;
            if (parentRow.type === "i") {
                inserted = await appendBlockWithResult(insertParent, markdown);
            } else {
                try {
                    inserted = await insertBlockWithResult(parent.blockId, insertParent, markdown);
                } catch (err) {
                    console.warn("[stm] insert subtask sibling failed, retry as child", err);
                    inserted = await appendBlockWithResult(insertParent, markdown);
                }
            }
            if (inserted?.listId) listId = inserted.listId;
            if (inserted?.taskItemId) itemId = inserted.taskItemId;
            if (!itemId || !listId) {
                const fresh = await waitNewChild(insertParent, before, 60);
                if (fresh) {
                    if (fresh.type === "l") {
                        const newListId = fresh.id;
                        listId = newListId;
                        const beforeItems = new Set<string>();
                        const item = await waitNewChild(newListId, beforeItems, 30);
                        itemId = item?.id || null;
                    } else {
                        const row = await getBlockRow(fresh.id);
                        listId = row?.parent_id || null;
                        itemId = fresh.id;
                    }
                }
            }
        }
        if (!listId || !itemId) return null;
        store.updateTask(child.id, { blockId: itemId, docId: parent.docId, parentId: parent.id });
        store.updateTask(parent.id, { subtaskListId: listId });
        await bindTaskToBlock(child.id, itemId, parent.startDate);
        return itemId;
    } catch (err) {
        console.warn("[stm] attach subtask block failed", err);
        return null;
    }
}

/** 把本地已有、还没有绑定块的子任务补写到文档 */
export async function syncExistingSubtasks(store: Store, parent: Task): Promise<number> {
    let count = 0;
    for (const child of store.getChildren(parent.id).filter(x => !x.blockId)) {
        try {
            const blockId = await attachSubtaskBlock(store, parent, child, child.title);
            if (blockId) count++;
        } catch (err) {
            console.warn("[stm] sync existing subtask failed", err);
        }
    }
    return count;
}

/** 插件里勾选/取消子任务后，同步文档列表项里的复选框 */
export async function syncSubtaskCheckbox(task: Task): Promise<boolean> {
    if (!task.blockId) return false;
    try {
        const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: task.blockId });
        const kramdown = data?.kramdown || "";
        const checked = !!task.completedAt;
        // 列表项的 kramdown 可能是 `- {: id="..." }[ ] 标题`，需要跳过块属性再改复选框
        const next = setMarkdownTaskChecked(kramdown, checked);
        if (next === kramdown) return true;
        await api("/api/block/updateBlock", {
            id: task.blockId,
            dataType: "markdown",
            data: next.replace(/\r?\n\{:[^}]*\}\s*$/, "").trimEnd(),
        });
        return true;
    } catch (err) {
        console.warn("[stm] sync subtask checkbox failed", err);
        return false;
    }
}

/** 子任务删除后，如果列表已空就删除列表块，并清掉父事项记录的列表 ID */
export async function pruneSubtaskList(store: Store, parentId: string): Promise<void> {
    const parent = store.getTask(parentId);
    const listId = parent?.subtaskListId;
    if (!parent || !listId) return;
    try {
        const items = (await getChildBlocks(listId)) || [];
        if (items.length) return;
        await deleteBlock(listId);
    } catch {
        /* 块可能已被手动删除 */
    }
    store.updateTask(parent.id, { subtaskListId: null });
}
