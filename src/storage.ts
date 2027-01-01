export type ReadResult<T> =
    | { status: "ok"; data: T }
    | { status: "missing" }
    | { status: "error"; error: string };

export interface SaveResult {
    ok: boolean;
    error?: string;
}

export interface CollectionData<T> {
    items: T[];
    revision: number;
    deleted: Record<string, number>;
    writeId?: string;
}

export interface ObjectData<T> {
    value: T;
    revision: number;
    writeId?: string;
}

export interface StorageHost {
    loadData(name: string): Promise<any>;
    saveData(name: string, data: any): Promise<any>;
    /** 从内核读取文件真实状态，避免 loadData 的旧缓存回退；测试可省略 */
    readFile?(name: string): Promise<ReadResult<any>>;
}

const SAVE_TIMEOUT = 15_000;
const LOAD_TIMEOUT = 15_000;
const RELOAD_TIMEOUT = 4_000;
const BACKUP_INTERVAL = 6 * 3600_000;
const BACKUP_FILES: Record<string, string> = {
    "tasks.json": "tasks.backup.json",
    "projects.json": "projects.backup.json",
    "checkins.json": "checkins.backup.json",
    "settings.json": "settings.backup.json",
};

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err || "unknown error");
}

function kernelError(res: any): { code: number; msg?: string } | null {
    if (res && typeof res === "object" && !Array.isArray(res) && typeof res.code === "number" && res.code !== 0) {
        return res as { code: number; msg?: string };
    }
    return null;
}

/**
 * 直接通过内核文件接口读取插件私有数据。
 * 文件缺失返回 missing；HTTP 错误、超时、空文件、非法 JSON 和内核错误码都返回 error，
 * 调用方必须把 error 与“没有数据”区分开，不能据此覆盖原文件。
 */
export async function readPluginFile(pluginName: string, file: string): Promise<ReadResult<any>> {
    const path = `/data/storage/petal/${pluginName}/${file}`;
    try {
        const res = await fetch("/api/file/getFile", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path }),
        });
        if (res.status === 202 || res.status === 404) return { status: "missing" };
        if (!res.ok) return { status: "error", error: `HTTP ${res.status}` };
        const text = await res.text();
        if (!text) return { status: "error", error: "empty file" };
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            return { status: "error", error: "invalid JSON" };
        }
        const kernel = kernelError(data);
        if (kernel) {
            if (kernel.code === 202 || kernel.code === 404) return { status: "missing" };
            return { status: "error", error: kernel.msg || `kernel code ${kernel.code}` };
        }
        return { status: "ok", data };
    } catch (err) {
        return { status: "error", error: errorText(err) };
    }
}

function withTimeout<T>(p: Promise<T>, ms = SAVE_TIMEOUT): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("storage timeout")), ms);
        p.then(value => {
            clearTimeout(timer);
            resolve(value);
        }, err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

/** 插件私有 JSON 存储：串行写入 + 失败保护，避免多窗口/快速编辑时互相覆盖。 */
export class Persistence {
    private queue: Promise<void> = Promise.resolve();
    private lastBackupAt = new Map<string, number>();
    private lastSnapshots = new Map<string, string>();

    constructor(private host: StorageHost) {}

    /** 是否具备回读校验能力；没有严格读取能力的宿主仅用于单元测试 */
    get canVerify(): boolean {
        return !!this.host.readFile;
    }

    private async readRaw(file: string, timeout: number): Promise<ReadResult<any>> {
        try {
            if (this.host.readFile) {
                return await withTimeout(this.host.readFile(file), timeout);
            } else {
                // 无严格读取能力的宿主仅用于测试：把空值视为文件不存在。
                const value = await withTimeout(this.host.loadData(file), timeout);
                return value === undefined || value === null || value === ""
                    ? { status: "missing" }
                    : { status: "ok", data: value };
            }
        } catch (err) {
            return { status: "error", error: errorText(err) };
        }
    }

    private parseCollection<T>(raw: any, normalize: (raw: any) => T[], key: "tasks" | "projects" | "checkins"): CollectionData<T> {
        if (Array.isArray(raw)) return { items: normalize(raw), revision: 0, deleted: {} };
        if (!raw || typeof raw !== "object") throw new Error("invalid collection data");
        if ((raw as any).schema === 2) {
            if (!Array.isArray((raw as any)[key])) throw new Error("invalid collection envelope");
            const deleted: Record<string, number> = {};
            const rawDeleted = (raw as any).deleted;
            if (rawDeleted !== undefined && rawDeleted !== null) {
                if (typeof rawDeleted !== "object" || Array.isArray(rawDeleted)) throw new Error("invalid deleted map");
                for (const [id, ts] of Object.entries(rawDeleted)) {
                    if (typeof ts === "number" && Number.isFinite(ts)) deleted[id] = ts;
                }
            }
            const revision = typeof (raw as any).revision === "number" && Number.isFinite((raw as any).revision)
                ? Math.max(0, Math.floor((raw as any).revision))
                : 0;
            return {
                items: normalize((raw as any)[key]),
                revision,
                deleted,
                writeId: typeof (raw as any).writeId === "string" ? (raw as any).writeId : undefined,
            };
        }
        // 兼容旧版对象结构（如直接导出文件中的 { tasks: [...] }）
        return { items: normalize(raw), revision: 0, deleted: {} };
    }

    private parseSettings<T>(raw: any, normalize: (raw: any) => T): ObjectData<T> {
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            // 旧版前端仍能读取平铺的 settings 对象；元数据用保留字段嵌入，旧版保存时会原样保留
            const meta = (raw as any).__stmMeta;
            if (meta && typeof meta === "object" && !Array.isArray(meta) && meta.schema === 2) {
                const { __stmMeta, ...rest } = raw as any;
                void __stmMeta;
                const revision = typeof meta.revision === "number" && Number.isFinite(meta.revision)
                    ? Math.max(0, Math.floor(meta.revision))
                    : 0;
                return {
                    value: normalize(rest),
                    revision,
                    writeId: typeof meta.writeId === "string" ? meta.writeId : undefined,
                };
            }
            // 兼容曾短暂使用过的 settings 封套（开发/测试期间）
            if ((raw as any).schema === 2) {
                if (!(raw as any).settings || typeof (raw as any).settings !== "object" || Array.isArray((raw as any).settings)) {
                    throw new Error("invalid settings envelope");
                }
                const revision = typeof (raw as any).revision === "number" && Number.isFinite((raw as any).revision)
                    ? Math.max(0, Math.floor((raw as any).revision))
                    : 0;
                return {
                    value: normalize((raw as any).settings),
                    revision,
                    writeId: typeof (raw as any).writeId === "string" ? (raw as any).writeId : undefined,
                };
            }
        }
        return { value: normalize(raw), revision: 0 };
    }

    private async readParsed<Raw, T>(
        file: string,
        timeout: number,
        parse: (raw: any) => T,
    ): Promise<ReadResult<T>> {
        const res = await this.readRaw(file, timeout);
        if (res.status !== "ok") return res;
        try {
            return { status: "ok", data: parse(res.data) };
        } catch (err) {
            return { status: "error", error: errorText(err) };
        }
    }

    loadCollection<T>(file: string, key: "tasks" | "projects" | "checkins", normalize: (raw: any) => T[]): Promise<ReadResult<CollectionData<T>>> {
        return this.readParsed(file, LOAD_TIMEOUT, raw => this.parseCollection(raw, normalize, key));
    }

    reloadCollection<T>(file: string, key: "tasks" | "projects" | "checkins", normalize: (raw: any) => T[]): Promise<ReadResult<CollectionData<T>>> {
        return this.readParsed(file, RELOAD_TIMEOUT, raw => this.parseCollection(raw, normalize, key));
    }

    loadSettings<T>(file: string, normalize: (raw: any) => T): Promise<ReadResult<ObjectData<T>>> {
        return this.readParsed(file, LOAD_TIMEOUT, raw => this.parseSettings(raw, normalize));
    }

    reloadSettings<T>(file: string, normalize: (raw: any) => T): Promise<ReadResult<ObjectData<T>>> {
        return this.readParsed(file, RELOAD_TIMEOUT, raw => this.parseSettings(raw, normalize));
    }

    private async write(file: string, data: any): Promise<SaveResult> {
        try {
            const res = await withTimeout(this.host.saveData(file, data));
            const kernel = kernelError(res);
            if (kernel) {
                const error = kernel.msg || `kernel code ${kernel.code}`;
                console.error(`[stm] save ${file} failed: ${error}`);
                return { ok: false, error };
            }
            return { ok: true };
        } catch (err) {
            const error = errorText(err);
            console.error(`[stm] save ${file} failed: ${error}`);
            return { ok: false, error };
        }
    }

    /** 排队保存，返回明确的写入结果；失败不会阻塞后续写入 */
    save(file: string, data: any): Promise<SaveResult> {
        const job = async (): Promise<SaveResult> => {
            try {
                let snapshot: string | null = null;
                const backupFile = BACKUP_FILES[file];
                if (backupFile) {
                    snapshot = JSON.stringify(data);
                    const now = Date.now();
                    const previous = this.lastSnapshots.get(file);
                    if (now - (this.lastBackupAt.get(file) || 0) > BACKUP_INTERVAL && previous) {
                        this.lastBackupAt.set(file, now);
                        try {
                            const backup = await this.write(backupFile, JSON.parse(previous));
                            if (!backup.ok) console.warn(`[stm] backup ${file} failed:`, backup.error);
                        } catch (err) {
                            // 备份失败不能阻塞或取消主数据保存
                            console.warn(`[stm] backup ${file} failed`, err);
                        }
                    }
                }
                const result = await this.write(file, data);
                // 只有主文件真正写成功才更新“上一次成功快照”
                if (result.ok && snapshot !== null) this.lastSnapshots.set(file, snapshot);
                return result;
            } catch (err) {
                console.error(`[stm] prepare save ${file} failed`, err);
                return { ok: false, error: errorText(err) };
            }
        };
        const result = this.queue.then(job, job);
        this.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    flush(): Promise<void> {
        return this.queue.then(() => undefined, () => undefined);
    }
}
