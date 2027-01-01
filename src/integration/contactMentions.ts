import type STMPlugin from "../index";
import { openTab } from "siyuan";
import { api, getBlockAttrs } from "../api";
import { loadContacts, type Contact } from "./contacts";
import { readPluginFile } from "../storage";
import { deletedToRecord, mergeVersionedRecords } from "../domain/merge";
import { mentionId, parseMentionFile, serializeMentionFile, type MentionRecord } from "./mentionState";

const FILE = "contact-mentions.json";
const SYNC_MS = 30_000;
const MAX_SAVE_CONFLICT_RETRIES = 5;

function newWriteId(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    }
}

function waitFor(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function saveError(res: any): string | null {
    if (res && typeof res === "object" && typeof res.code === "number" && res.code !== 0) {
        return res.msg || `kernel code ${res.code}`;
    }
    return null;
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 去掉 kramdown 末尾的块属性行，updateBlock 只需要正文 markdown */
export function stripBlockAttrs(kramdown: string): string {
    return kramdown.replace(/\r?\n\{:[^}]*\}\s*$/, "").trimEnd();
}

/** 旧版本的联系人链接协议，仅用于迁移历史数据 */
const LINK_PREFIX = "siyuan://plugins/sy-task-manage/contact/";

/** 使用真正的思源块引用，Mankeep 等插件可以通过 refs 统计反向链接。 */
export function mentionLink(contactId: string, name: string): string {
    const safeName = name.replace(/"/g, "'").replace(/\r?\n/g, " ");
    return `((${contactId} "@${safeName}"))`;
}

/** 匹配正文里的纯文本 @姓名，避开链接标签和已经转换过的引用 */
export function plainMentionPattern(name: string): RegExp {
    const n = escapeRegex(name);
    return new RegExp(`(?<![\\w"@\\[])@${n}(?![\\w"\\u4e00-\\u9fa5\\]])`, "g");
}

/** 把旧链接或已有块引用统一替换为联系人块引用，并更新显示名字 */
export function replaceMentionAnchor(kramdown: string, contactId: string, newName: string): string {
    const id = escapeRegex(contactId);
    const icon = `(?:<span data-type="text">📄</span>\u200b?)?`;
    const refPattern = new RegExp(`${icon}\\(\\(${id}\\s+"[^"]*"\\)\\)`, "g");
    const linkPattern = new RegExp(
        `${icon}\\[@[^\\]]*\\]\\((?:siyuan:\\/\\/blocks\\/|siyuan:\\/\\/plugins\\/sy-task-manage\\/contact\\/)${id}\\)`,
        "g"
    );
    const link = mentionLink(contactId, newName);
    return kramdown.replace(refPattern, link).replace(linkPattern, link);
}

function blockIdOfNode(node: Node): string | null {
    let el: HTMLElement | null = node.parentElement;
    while (el) {
        const id = el.getAttribute("data-node-id");
        if (id) return id;
        el = el.parentElement;
    }
    return null;
}

class ContactMentionRegistry {
    private plugin: STMPlugin | null = null;
    private items: MentionRecord[] = [];
    private tombstones = new Map<string, number>();
    private revision = 0;
    private lastNames = new Map<string, string>();
    private timer: number | null = null;
    private syncing = false;
    private dirty = false;
    private changeVersion = 0;
    private savePromise: Promise<void> | null = null;
    private saveAgain = false;
    private cleanupLinks: Array<() => void> = [];
    private lastOpened = 0;

    async init(plugin: STMPlugin): Promise<void> {
        this.plugin = plugin;
        try {
            const res = await readPluginFile(plugin.name, FILE);
            if (res.status === "ok") {
                const state = parseMentionFile(res.data);
                this.items = state.items;
                this.tombstones = state.deleted;
                this.revision = state.revision;
            } else if (res.status === "error") {
                console.warn("[stm] load contact mentions failed", res.error);
            }
        } catch (err) {
            console.warn("[stm] load contact mentions failed", err);
        }
        await this.pruneMissingRefs();
        const contacts = await loadContacts();
        this.lastNames = new Map(contacts.map(c => [c.id, c.name]));
        // 插件关闭期间联系人可能被改名：用注册表里的旧名字触发一次同步
        for (const ref of this.items) {
            const current = contacts.find(c => c.id === ref.contactId);
            if (current && current.name !== ref.name) this.lastNames.set(ref.contactId, ref.name);
        }
        await this.migrateRegistryToRefs();
        await this.sync(true);
        this.installLinkHandler();
        this.timer = window.setInterval(() => void this.sync(true), SYNC_MS);
    }

    async stop(): Promise<void> {
        if (this.timer !== null) window.clearInterval(this.timer);
        this.timer = null;
        for (const cleanup of this.cleanupLinks) cleanup();
        this.cleanupLinks = [];
    }

    private installLinkHandler(): void {
        const open = (href: string) => {
            if (!href.startsWith(LINK_PREFIX)) return false;
            const id = href.slice(LINK_PREFIX.length).split(/[?#]/)[0];
            if (!id) return false;
            const now = Date.now();
            if (now - this.lastOpened < 500) return true;
            this.lastOpened = now;
            const app = this.plugin?.app;
            if (!app) return false;
            void openTab({ app, doc: { id } });
            return true;
        };
        const onClick = (event: MouseEvent) => {
            const target = event.target as Element | null;
            const link = target?.closest?.("[data-href], a") as HTMLElement | null;
            const href = link?.getAttribute("data-href") || link?.getAttribute("href") || "";
            if (open(href)) {
                event.preventDefault();
                event.stopPropagation();
            }
        };
        document.addEventListener("click", onClick, true);
        this.cleanupLinks.push(() => document.removeEventListener("click", onClick, true));
        const onUrl = (event: any) => {
            const url = event?.detail?.url || event?.url || "";
            open(String(url));
        };
        this.plugin?.eventBus.on("open-siyuan-url-plugin", onUrl);
        this.cleanupLinks.push(() => this.plugin?.eventBus.off("open-siyuan-url-plugin", onUrl));
    }

    private markDirty(): void {
        this.dirty = true;
        this.changeVersion++;
    }

    private async readRemote(): Promise<
        | { status: "missing"; items: MentionRecord[]; deleted: Map<string, number>; revision: number }
        | { status: "ok"; items: MentionRecord[]; deleted: Map<string, number>; revision: number; writeId?: string }
        | { status: "error"; error: string }
    > {
        if (!this.plugin) return { status: "error", error: "plugin not ready" };
        const res = await readPluginFile(this.plugin.name, FILE);
        if (res.status === "missing") return { status: "missing", items: [], deleted: new Map(), revision: 0 };
        if (res.status === "error") return { status: "error", error: res.error };
        try {
            return { status: "ok", ...parseMentionFile(res.data) };
        } catch (err) {
            return { status: "error", error: err instanceof Error ? err.message : String(err) };
        }
    }

    private async save(): Promise<void> {
        if (!this.plugin || !this.dirty) return;
        if (this.savePromise) {
            this.saveAgain = true;
            return this.savePromise;
        }
        this.savePromise = (async () => {
            do {
                this.saveAgain = false;
                if (!(await this.saveOnce())) break;
            } while (this.saveAgain || this.dirty);
        })().finally(() => {
            this.savePromise = null;
        });
        return this.savePromise;
    }

    private async saveOnce(): Promise<boolean> {
        if (!this.plugin) return false;
        for (let attempt = 0; attempt < MAX_SAVE_CONFLICT_RETRIES; attempt++) {
            const version = this.changeVersion;
            const remote = await this.readRemote();
            if (remote.status === "error") {
                console.warn("[stm] save contact mentions failed: read", remote.error);
                return false;
            }
            const remoteItems = remote.status === "ok" ? remote.items : [];
            const remoteDeleted = remote.status === "ok" ? Object.fromEntries(remote.deleted) : {};
            const merged = mergeVersionedRecords(this.items, this.tombstones, remoteItems, remoteDeleted);
            const revision = Math.max(remote.status === "ok" ? remote.revision : 0, this.revision) + 1;
            const writeId = newWriteId();
            const payload = serializeMentionFile(merged.items, merged.deleted, revision, writeId);
            this.items = merged.items;
            this.tombstones = merged.deleted;
            this.revision = revision;
            let res: any;
            try {
                res = await this.plugin.saveData(FILE, payload);
            } catch (err) {
                console.warn("[stm] save contact mentions failed", err);
                return false;
            }
            const error = saveError(res);
            if (error) {
                console.warn("[stm] save contact mentions failed:", error);
                return false;
            }
            await waitFor(15);
            const check = await this.readRemote();
            if (check.status === "error") {
                console.warn("[stm] verify contact mentions failed:", check.error);
                return false;
            }
            if (check.status !== "ok" || check.writeId !== writeId) {
                if (check.status === "ok") this.revision = Math.max(this.revision, check.revision);
                continue;
            }
            this.revision = check.revision;
            if (this.changeVersion === version) this.dirty = false;
            return true;
        }
        console.warn("[stm] save contact mentions failed: too many conflicts");
        return false;
    }

    /** 收到其他窗口的写入通知后合并磁盘内容；本地有未保存内容时不会被覆盖 */
    async reloadFromStorage(): Promise<void> {
        if (!this.plugin) return;
        const remote = await this.readRemote();
        if (remote.status !== "ok") return;
        const merged = mergeVersionedRecords(this.items, this.tombstones, remote.items, Object.fromEntries(remote.deleted));
        const differs = JSON.stringify(merged.items) !== JSON.stringify(remote.items)
            || JSON.stringify(deletedToRecord(merged.deleted)) !== JSON.stringify(deletedToRecord(remote.deleted));
        this.items = merged.items;
        this.tombstones = merged.deleted;
        this.revision = Math.max(this.revision, remote.revision);
        if (differs) {
            this.markDirty();
            void this.save();
        }
    }

    /** 清掉已经删除的块登记，避免初始化时 API 报 block not found */
    private async pruneMissingRefs(): Promise<void> {
        const ids = [...new Set(this.items.map(r => r.blockId))];
        if (!ids.length) return;
        try {
            const list = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
            const rows = await api<Array<{ id: string }>>("/api/query/sql", {
                stmt: `select id from blocks where id in (${list})`,
            });
            const alive = new Set((rows || []).map(r => r.id));
            const removed = this.items.filter(r => !alive.has(r.blockId));
            this.items = this.items.filter(r => alive.has(r.blockId));
            if (removed.length) {
                for (const ref of removed) this.tombstones.set(ref.id, Date.now());
                this.markDirty();
                await this.save();
            }
        } catch (err) {
            console.warn("[stm] prune missing contact refs failed", err);
        }
    }

    async removeBlock(blockId: string): Promise<void> {
        const removed = this.items.filter(r => r.blockId === blockId);
        this.items = this.items.filter(r => r.blockId !== blockId);
        if (removed.length) {
            for (const ref of removed) this.tombstones.set(ref.id, Date.now());
            this.markDirty();
            await this.save();
        }
    }

    async add(blockId: string, contact: Contact, persist = true): Promise<void> {
        const exists = this.items.find(x => x.blockId === blockId && x.contactId === contact.id);
        if (exists) {
            let changed = this.tombstones.delete(exists.id);
            if (exists.name !== contact.name) {
                exists.name = contact.name;
                exists.updatedAt = Date.now();
                changed = true;
            }
            if (changed) this.markDirty();
        } else {
            const id = mentionId(blockId, contact.id);
            this.items.push({ id, blockId, contactId: contact.id, name: contact.name, updatedAt: Date.now() });
            this.tombstones.delete(id);
            this.markDirty();
        }
        this.lastNames.set(contact.id, contact.name);
        if (persist) await this.save();
    }

    /** 把当前文档里已有的纯文本 @姓名 转成指向联系人文档的引用 */
    async migrateDocument(rootId: string): Promise<number> {
        if (!this.plugin || !rootId) return 0;
        try {
            const contacts = (await loadContacts(true)).slice().sort((a, b) => b.name.length - a.name.length);
            if (!contacts.length) return 0;
            const rows = await api<Array<{ id: string }>>("/api/query/sql", {
                stmt: `SELECT id FROM blocks WHERE root_id = '${rootId.replace(/'/g, "''")}' AND content LIKE '%@%' AND type IN ('p','h','i','l','t','b','s')`,
            });
            let linked = 0;
            for (const row of rows || []) {
                try {
                    const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: row.id });
                    let kramdown = data?.kramdown || "";
                    let changed = false;
                    for (const contact of contacts) {
                        const hadRef = kramdown.includes(`((${contact.id}`) || kramdown.includes(`siyuan://blocks/${contact.id}`);
                        const withLink = replaceMentionAnchor(kramdown, contact.id, contact.name);
                        if (withLink !== kramdown) {
                            kramdown = withLink;
                            changed = true;
                            if (hadRef) {
                                linked++;
                                await this.add(row.id, contact, false);
                            }
                        }
                        const pattern = plainMentionPattern(contact.name);
                        const link = mentionLink(contact.id, contact.name);
                        const next = kramdown.replace(pattern, link);
                        if (next !== kramdown) {
                            kramdown = next;
                            changed = true;
                            linked++;
                            await this.add(row.id, contact, false);
                        }
                    }
                    if (changed) {
                        await api("/api/block/updateBlock", {
                            id: row.id,
                            dataType: "markdown",
                            data: stripBlockAttrs(kramdown),
                        });
                    }
                } catch (err) {
                    console.warn("[stm] migrate block mention failed", err);
                }
            }
            if (linked > 0 || this.dirty) await this.save();
            return linked;
        } catch (err) {
            console.warn("[stm] migrate document mentions failed", err);
            return 0;
        }
    }

    /** 把某个块里新输入的纯文本 @姓名 重新变成联系人链接（编辑标题后调用） */
    async linkifyBlock(blockId: string): Promise<number> {
        try {
            const contacts = (await loadContacts(true)).slice().sort((a, b) => b.name.length - a.name.length);
            if (!contacts.length) return 0;
            const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: blockId });
            let kramdown = data?.kramdown || "";
            const before = kramdown;
            let linked = 0;
            for (const contact of contacts) {
                const next = replaceMentionAnchor(kramdown, contact.id, contact.name);
                if (next !== kramdown) {
                    kramdown = next;
                    linked++;
                }
                const pattern = plainMentionPattern(contact.name);
                const link = mentionLink(contact.id, contact.name);
                const after = kramdown.replace(pattern, link);
                if (after !== kramdown) {
                    kramdown = after;
                    linked++;
                    await this.add(blockId, contact, false);
                }
            }
            if (kramdown !== before) {
                await api("/api/block/updateBlock", {
                    id: blockId,
                    dataType: "markdown",
                    data: stripBlockAttrs(kramdown),
                });
            }
            if (this.dirty) await this.save();
            return linked;
        } catch (err) {
            console.warn("[stm] linkify block failed", err);
            return 0;
        }
    }

    /** 把正文中的 @query 替换成指向联系人文档的块引用 */
    async insertMention(blockId: string, contact: Contact, query: string): Promise<boolean> {
        try {
            const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: blockId });
            const kramdown = data?.kramdown || "";
            const needle = `@${query}`;
            const index = kramdown.lastIndexOf(needle);
            if (index < 0) return false;
            const link = mentionLink(contact.id, contact.name);
            const next = kramdown.slice(0, index) + link + kramdown.slice(index + needle.length);
            await api("/api/block/updateBlock", {
                id: blockId,
                dataType: "markdown",
                data: stripBlockAttrs(next),
            });
            await this.add(blockId, contact);
            return true;
        } catch (err) {
            console.warn("[stm] insert contact mention failed", err);
            return false;
        }
    }

    /** 把注册表里的历史链接统一换成联系人块引用 */
    private async migrateRegistryToRefs(): Promise<void> {
        const seen = new Set<string>();
        for (const ref of this.items) {
            if (seen.has(ref.blockId)) continue;
            seen.add(ref.blockId);
            try {
                const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: ref.blockId });
                const kramdown = data?.kramdown || "";
                let next = kramdown;
                for (const contact of this.items.filter(x => x.blockId === ref.blockId)) {
                    next = replaceMentionAnchor(next, contact.contactId, contact.name);
                }
                if (next !== kramdown) {
                    await api("/api/block/updateBlock", {
                        id: ref.blockId,
                        dataType: "markdown",
                        data: stripBlockAttrs(next),
                    });
                }
            } catch (err) {
                console.warn(`[stm] migrate mention link for block ${ref.blockId} failed`, err);
            }
        }
    }

    async sync(force = false): Promise<void> {
        if (!this.plugin || this.syncing) return;
        this.syncing = true;
        try {
            const contacts = await loadContacts(force);
            const changed = contacts.filter(c => {
                const old = this.lastNames.get(c.id);
                return old !== undefined && old !== c.name;
            });
            this.lastNames = new Map(contacts.map(c => [c.id, c.name]));
            if (!changed.length) return;
            for (const contact of changed) {
                const refs = this.items.filter(r => r.contactId === contact.id);
                for (const ref of refs) {
                    try {
                        const data = await api<{ kramdown: string }>("/api/block/getBlockKramdown", { id: ref.blockId });
                        const kramdown = data?.kramdown || "";
                        const next = replaceMentionAnchor(kramdown, contact.id, contact.name);
                        if (next === kramdown) continue;
                        await api("/api/block/updateBlock", {
                            id: ref.blockId,
                            dataType: "markdown",
                            data: stripBlockAttrs(next),
                        });
                        ref.name = contact.name;
                        ref.updatedAt = Date.now();
                        this.markDirty();
                    } catch (err) {
                        console.warn(`[stm] sync mention for block ${ref.blockId} failed`, err);
                    }
                }
            }
            await this.save();
        } finally {
            this.syncing = false;
        }
    }
}

export const contactMentions = new ContactMentionRegistry();
export { blockIdOfNode };
