/**
 * 文档同步端到端回归测试。
 * 前提：本地思源已启动（默认 http://127.0.0.1:6806），并且已安装当前构建的插件。
 * 需要 playwright-core；使用系统 Chrome。
 * 运行：node test/e2e/sync-regression.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const base = process.env.SIYUAN_URL || "http://127.0.0.1:6806";
const confPath = path.join(os.homedir(), "SiYuan", "conf", "conf.json");
let authCode = "";
try {
    authCode = JSON.parse(fs.readFileSync(confPath, "utf8")).accessAuthCode || "";
} catch { /* no auth required */ }

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: ["--no-first-run", "--disable-gpu"],
});
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const cleanupTaskIds = [];
let cleanupDocId = null;

async function pluginEval(fn, arg) {
    return page.evaluate(fn, arg);
}

try {
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await wait(1500);
    const password = await page.$("input[type=password]");
    if (password && authCode) {
        await password.fill(authCode);
        await page.locator("button:visible").first().click();
    }
    await page.waitForFunction(() => !!window.siyuan, { timeout: 20000 });
    await wait(1500);
    await pluginEval(() => {
        window.__stmE2EPlugin = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
    });

    // 1. 编辑弹窗关闭不应误完成父任务或子任务
    const ids = await pluginEval(async () => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const parent = pl.store.createTask({ title: "E2E-关闭编辑-父", startDate: null });
        const child = pl.store.createTask({ title: "E2E-关闭编辑-子", parentId: parent.id, startDate: null });
        await pl.store.flush();
        return [parent.id, child.id];
    });
    cleanupTaskIds.push(...ids);
    for (let i = 0; i < 3; i++) {
        await pluginEval(id => {
            const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
            pl.openTaskDialog({ task: pl.store.getTask(id) });
        }, ids[0]);
        await wait(350);
        await page.locator('[data-act="cancel"]').click();
        await wait(700);
        const states = await pluginEval(states => states.map(id => {
            const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
            const task = pl.store.getTask(id);
            return { status: task?.status, completedAt: task?.completedAt };
        }), ids);
        assert.deepEqual(states, [{ status: "todo", completedAt: null }, { status: "todo", completedAt: null }], "关闭编辑不应完成父子任务");
    }
    console.log("PASS 关闭编辑不会误完成父子任务");

    // 2. 未勾选文档列表项不应被轮询改成已完成；改造中标题同步应成功
    const doc = await pluginEval(async (tag) => {
        const post = async (url, body) => (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).then(r => r.json()));
        const notebooks = await post("/api/notebook/lsNotebooks", {});
        const notebook = (notebooks.data?.notebooks || []).find(n => !n.closed)?.id;
        const docId = (await post("/api/filetree/createDocWithMd", { notebook, path: `/stm-e2e-${tag}`, markdown: `- [ ] E2E-列表待办-${tag}` })).data;
        let blockId = null;
        for (let i = 0; i < 30 && !blockId; i++) {
            const rows = await post("/api/query/sql", { stmt: `select id, type, subtype from blocks where root_id='${docId}' and type='i' and subtype='t' limit 1` });
            blockId = rows.data?.[0]?.id || null;
            if (!blockId) await new Promise(r => setTimeout(r, 200));
        }
        if (!blockId) throw new Error("未创建出列表块");
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const task = pl.store.createTask({ title: `E2E-列表待办-${tag}`, startDate: null, blockId, docId });
        await pl.store.flush();
        return { docId, blockId, taskId: task.id };
    }, Date.now().toString(36));
    cleanupDocId = doc.docId;
    cleanupTaskIds.push(doc.taskId);

    await wait(11000);
    const afterPoll = await pluginEval(async taskId => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const task = pl.store.getTask(taskId);
        return { status: task?.status, completedAt: task?.completedAt };
    }, doc.taskId);
    assert.deepEqual(afterPoll, { status: "todo", completedAt: null }, "未勾选的文档列表项不能被轮询完成");
    console.log("PASS 未勾选文档列表项不会被轮询误判为完成");

    await pluginEval(taskId => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        pl.openTaskDialog({ task: pl.store.getTask(taskId) });
    }, doc.taskId);
    await wait(400);
    const newTitle = `E2E-列表待办-已修改-${Date.now().toString(36)}`;
    await page.locator(".stm-dialog-title").fill(newTitle);
    await page.locator('[data-act="save"]').click();
    await wait(2500);
    const afterEdit = await pluginEval(async ({ taskId, blockId }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const post = async (url, body) => (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).then(r => r.json()));
        const rows = await post("/api/query/sql", { stmt: `select content, markdown from blocks where id='${blockId}'` });
        const task = pl.store.getTask(taskId);
        return { storeTitle: task?.title, docContent: (rows.data?.[0]?.content || "").trim(), status: task?.status, markdown: rows.data?.[0]?.markdown };
    }, { taskId: doc.taskId, blockId: doc.blockId });
    assert.equal(afterEdit.storeTitle, newTitle, "事项标题应更新");
    assert.equal(afterEdit.docContent, newTitle, "文档标题应回读校验通过");
    assert.equal(afterEdit.status, "todo", "修改标题后不应改变完成状态");
    assert.equal(/^\s*-\s*(?:\{:[^}]*\}\s*)?\[ \]/.test(afterEdit.markdown || ""), true, "文档复选框应保持未勾选");
    console.log("PASS 事项修改后文档标题同步且完成状态保持正确");

    // 3. 单独修改周期任务的一次 occurrence，不改变系列标题
    const repeat = await pluginEval(async () => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const today = pl.today();
        const task = pl.store.createTask({ title: "E2E-重复系列", startDate: today });
        pl.store.updateTask(task.id, { repeat: { freq: "daily", interval: 1, until: null, count: null } });
        return { id: task.id, date: today };
    });
    cleanupTaskIds.push(repeat.id);
    await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        pl.openTaskDialog({ task: pl.store.getTask(id), occurrenceDate: date });
    }, repeat);
    await wait(400);
    await page.locator(".stm-dialog-title").fill("E2E-重复系列-本次");
    await page.locator('[data-act="save"]').click();
    await wait(500);
    const occurrenceState = await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const task = pl.store.getTask(id);
        return { seriesTitle: task?.title, occurrenceTitle: task?.instances?.[date]?.title };
    }, repeat);
    assert.equal(occurrenceState.seriesTitle, "E2E-重复系列", "单次编辑不应改系列标题");
    assert.equal(occurrenceState.occurrenceTitle, "E2E-重复系列-本次", "单次标题覆盖应保存");
    console.log("PASS 周期任务可单独修改本次标题");

    // 4. 同一次编辑可以切换到整个系列，再清除本次覆盖
    await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        pl.openTaskDialog({ task: pl.store.getTask(id), occurrenceDate: date });
    }, repeat);
    await wait(300);
    await page.locator('[data-scope="series"]').click();
    assert.equal(await page.locator(".stm-dialog-title").inputValue(), "E2E-重复系列", "切换到系列应显示系列标题");
    await page.locator(".stm-dialog-title").fill("E2E-重复系列-改");
    await page.locator('[data-act="save"]').click();
    await wait(300);
    const seriesState = await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const task = pl.store.getTask(id);
        return { seriesTitle: task?.title, occurrenceTitle: task?.instances?.[date]?.title };
    }, repeat);
    assert.equal(seriesState.seriesTitle, "E2E-重复系列-改");
    assert.equal(seriesState.occurrenceTitle, "E2E-重复系列-本次", "系列修改不应丢失已有单次覆盖");
    console.log("PASS 周期任务可切换到编辑整个系列");

    await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        pl.openTaskDialog({ task: pl.store.getTask(id), occurrenceDate: date });
    }, repeat);
    await wait(300);
    await page.locator('[data-act="clear-occurrence"]').click();
    await wait(250);
    const cleared = await pluginEval(({ id, date }) => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        const task = pl.store.getTask(id);
        return task?.instances?.[date]?.title;
    }, repeat);
    assert.equal(cleared, undefined, "清除本次修改应恢复系列默认标题");
    await page.locator('[data-act="cancel"]').click();
    console.log("PASS 周期任务可清除本次覆盖");

    // 5. 保存数据不应重载整个插件（否则会触发页面刷新循环）
    const samePlugin = await pluginEval(() => {
        const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
        return window.__stmE2EPlugin === pl;
    });
    assert.equal(samePlugin, true, "保存事项后插件实例不应被重载");
    console.log("PASS 保存事项不会重载插件实例");

    // 6. 两个前端实例（例如桌面端与网页版）共享插件数据：一端保存后另一端必须重新读取，
    //    否则另一端会用保存前的旧数组整份覆盖，造成“文档还在、日历里任务消失”
    const secondContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const secondPage = await secondContext.newPage();
    const multiTitles = ["E2E-多前端-A", "E2E-多前端-B"];
    const concurrentTitles = ["E2E-并发-A", "E2E-并发-B"];
    const diskTasksFile = path.join(os.homedir(), "SiYuan/data/storage/petal/sy-task-manage/tasks.json");
    const readDiskTaskTitles = () => {
        const raw = JSON.parse(fs.readFileSync(diskTasksFile, "utf8"));
        return (Array.isArray(raw) ? raw : raw.tasks || raw.items || []).map(t => t.title);
    };
    const cleanupMulti = async () => {
        for (const target of [secondPage, page]) {
            await target.evaluate(async titles => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                if (!pl) return;
                for (const t of pl.store.tasks.filter(t => titles.includes(t.title))) pl.store.deleteTask(t.id);
                await pl.store.flush();
            }, [...multiTitles, ...concurrentTitles]);
        }
    };
    try {
        await secondPage.goto(base, { waitUntil: "domcontentloaded" });
        await wait(1500);
        const secondPassword = await secondPage.$("input[type=password]");
        if (secondPassword && authCode) {
            await secondPassword.fill(authCode);
            await secondPage.locator("button:visible").first().click();
        }
        await secondPage.waitForFunction(() => !!window.siyuan, { timeout: 20000 });
        await wait(3000);
        await cleanupMulti();
        await wait(800);

        const firstId = await pluginEval(async title => {
            const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
            const task = pl.store.createTask({ title, startDate: "2026-12-30" });
            await pl.store.flush();
            return task.id;
        }, multiTitles[0]);
        cleanupTaskIds.push(firstId);
        let synced = false;
        for (let i = 0; i < 50; i++) {
            synced = await secondPage.evaluate(title => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                return pl?.store.tasks.some(t => t.title === title) === true;
            }, multiTitles[0]);
            if (synced) break;
            await wait(100);
        }
        assert.equal(synced, true, "另一前端保存的任务应自动出现在本端事项数据中");

        const secondId = await secondPage.evaluate(async title => {
            const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
            const task = pl.store.createTask({ title, startDate: "2026-12-31" });
            await pl.store.flush();
            return task.id;
        }, multiTitles[1]);
        cleanupTaskIds.push(secondId);
        let both = false;
        for (let i = 0; i < 50; i++) {
            both = await pluginEval(titles => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                return titles.every(title => pl.store.tasks.some(t => t.title === title));
            }, multiTitles);
            if (both) break;
            await wait(100);
        }
        assert.equal(both, true, "另一前端不得用旧数组覆盖刚保存的任务");
        const diskTitles = readDiskTaskTitles();
        assert.equal(multiTitles.every(title => diskTitles.includes(title)), true, "两个前端的任务都应写入磁盘");
        console.log("PASS 两个前端实例的数据变更自动同步且不互相覆盖");

        // 真正并发：两端同时创建并保存，验证读-合并-写、回读校验和冲突重试
        const concurrentIds = await Promise.all([
            pluginEval(async title => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                const task = pl.store.createTask({ title, startDate: "2027-01-02" });
                await pl.store.flush();
                return task.id;
            }, concurrentTitles[0]),
            secondPage.evaluate(async title => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                const task = pl.store.createTask({ title, startDate: "2027-01-03" });
                await pl.store.flush();
                return task.id;
            }, concurrentTitles[1]),
        ]);
        cleanupTaskIds.push(...concurrentIds);
        let concurrentOk = false;
        for (let i = 0; i < 80; i++) {
            const [onFirst, onSecond] = await Promise.all([
                pluginEval(titles => {
                    const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                    return titles.every(title => pl.store.tasks.some(t => t.title === title));
                }, concurrentTitles),
                secondPage.evaluate(titles => {
                    const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                    return titles.every(title => pl.store.tasks.some(t => t.title === title));
                }, concurrentTitles),
            ]);
            let diskOk = false;
            try {
                const titles = readDiskTaskTitles();
                diskOk = concurrentTitles.every(title => titles.includes(title));
            } catch { /* 文件可能正在写入 */ }
            if (onFirst && onSecond && diskOk) {
                concurrentOk = true;
                break;
            }
            await wait(100);
        }
        assert.equal(concurrentOk, true, "两个前端同时保存时两个事项都应保留并同步到两端");
        console.log("PASS 两个前端同时保存不丢失事项");
        const stillSamePlugin = await pluginEval(() => {
            const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
            return window.__stmE2EPlugin === pl;
        });
        assert.equal(stillSamePlugin, true, "数据重载不应重载插件实例");
    } finally {
        await cleanupMulti().catch(() => undefined);
        await wait(500);
        await secondContext.close();
    }
} finally {
    try {
        if (cleanupTaskIds.length) {
            await pluginEval(async ids => {
                const pl = Object.values(window.siyuan.ws.app.plugins).find(x => x && x.name === "sy-task-manage");
                if (!pl) return;
                for (const id of [...ids].reverse()) pl.store.deleteTask(id);
                await pl.store.flush();
            }, cleanupTaskIds);
        }
        if (cleanupDocId) {
            await page.evaluate(async id => {
                await fetch("/api/filetree/removeDocByID", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) }).catch(() => undefined);
            }, cleanupDocId);
        }
    } finally {
        await browser.close();
    }
}
