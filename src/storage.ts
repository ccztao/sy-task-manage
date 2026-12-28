export interface StorageHost {
    loadData(name: string): Promise<any>;
    saveData(name: string, data: any): Promise<any>;
}

const SAVE_TIMEOUT = 15_000;
const RELOAD_TIMEOUT = 4_000;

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
    private lastBackupAt = 0;
    private lastTasksSnapshot: string | null = null;

    constructor(private host: StorageHost) {}

    async loadArray<T>(file: string, normalize: (raw: any) => T[]): Promise<T[]> {
        try {
            const raw = await withTimeout(this.host.loadData(file));
            return normalize(raw);
        } catch (err) {
            console.warn(`[stm] load ${file} failed`, err);
            return [];
        }
    }

    async loadObject<T>(file: string, fallback: T, normalize: (raw: any) => T): Promise<T> {
        try {
            const raw = await withTimeout(this.host.loadData(file));
            return normalize(raw);
        } catch (err) {
            console.warn(`[stm] load ${file} failed`, err);
            return fallback;
        }
    }

    /**
     * 重新读取其他前端实例写入的数据。
     * 文件缺失或读取失败时返回 null（loadData 失败可能兑现为旧缓存），调用方必须保留当前内存数据，
     * 不能把空结果当成“用户清空了数据”。超时比生命周期钩子的 5 秒预算更短。
     */
    async reloadArray<T>(file: string, normalize: (raw: any) => T[]): Promise<T[] | null> {
        try {
            const raw = await withTimeout(this.host.loadData(file), RELOAD_TIMEOUT);
            if (raw === "" || raw === undefined || raw === null) return null;
            return normalize(raw);
        } catch (err) {
            console.warn(`[stm] reload ${file} failed`, err);
            return null;
        }
    }

    async reloadObject<T>(file: string, normalize: (raw: any) => T): Promise<T | null> {
        try {
            const raw = await withTimeout(this.host.loadData(file), RELOAD_TIMEOUT);
            if (raw === "" || raw === undefined || raw === null) return null;
            return normalize(raw);
        } catch (err) {
            console.warn(`[stm] reload ${file} failed`, err);
            return null;
        }
    }

    /** 排队保存，返回的 Promise 在本次写入完成后兑现（失败只记录，不阻塞后续写入） */
    save(file: string, data: any): Promise<void> {
        const job = async () => {
            try {
                if (file === "tasks.json") {
                    const snapshot = JSON.stringify(data);
                    const now = Date.now();
                    if (now - this.lastBackupAt > 6 * 3600_000 && this.lastTasksSnapshot) {
                        this.lastBackupAt = now;
                        await withTimeout(this.host.saveData("tasks.backup.json", JSON.parse(this.lastTasksSnapshot)));
                    }
                    this.lastTasksSnapshot = snapshot;
                }
                await withTimeout(this.host.saveData(file, data));
            } catch (err) {
                console.error(`[stm] save ${file} failed`, err);
            }
        };
        this.queue = this.queue.then(job, job);
        return this.queue;
    }

    flush(): Promise<void> {
        return this.queue;
    }
}
