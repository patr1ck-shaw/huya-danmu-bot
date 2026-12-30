const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { EXIT, getCheckTimeout, loadConfig, probeCookie } = require("../cookie-check");
const { classifyCheckExit, createWatchdog } = require("../cookie-watchdog");
const { createSupervisor, createHeartbeat } = require("../start");
const { isHealthy } = require("../healthcheck");

const log = { log() {}, error() {} };

function clock() {
    let time = 0;
    let id = 0;
    const timers = new Map();
    return {
        now: () => time,
        schedule(fn, delay) { timers.set(id, { fn, at: time + delay }); return id++; },
        cancel(handle) { timers.delete(handle); },
        delays: () => [...timers.values()].map(timer => timer.at - time),
        advance(ms) { time += ms; },
        next() {
            const [handle, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
            timers.delete(handle);
            time = Math.max(time, timer.at);
            return timer.fn();
        }
    };
}

test("检查配置时验证第一项 yyuid，并不泄露无效 JSON 内容", () => {
    const files = { readFileSync() { throw new Error("unexpected read"); } };
    assert.equal(loadConfig({ HUYA_COOKIES: "yyuid=123; synthetic=a=b" }, files).cookies[1].value, "a=b");
    for (const value of ["yyuid=; yyuid=123", "yyuid=invalid", "yyuid=0"]) {
        assert.throws(() => loadConfig({ HUYA_COOKIES: value }, files), /yyuid/);
    }
    assert.throws(() => loadConfig({}, { readFileSync: () => 'fake-secret' }), /^Error: 本地 Cookie 文件不是有效的 JSON。$/);
    assert.throws(() => loadConfig({}, { readFileSync: () => { throw Object.assign(new Error(), { code: "ENOENT" }); } }), /未找到/);
    assert.equal(getCheckTimeout("1"), 1000);
    assert.equal(getCheckTimeout("Infinity"), 30000);
});

test("只有明确 loginFail 映射为拒绝，超时、断线、异常均属临时失败", async () => {
    for (const [event, code] of [["loginSuccess", EXIT.OK], ["loginFail", EXIT.REJECTED],
        ["close", EXIT.TEMPORARY], ["error", EXIT.TEMPORARY], [null, EXIT.TEMPORARY]]) {
        const sender = new EventEmitter();
        let closes = 0;
        sender.exit = () => { closes++; sender.emit("close"); };
        const result = probeCookie({}, event ? 5000 : 5, () => sender);
        if (event) sender.emit(event, new Error("synthetic"));
        assert.equal((await result).code, code);
        assert.equal(closes, 1);
    }
    assert.equal((await probeCookie({}, 5000, () => { throw new Error("synthetic"); })).code, EXIT.TEMPORARY);
});

test("检测子进程的默认崩溃、启动异常和超时不触发更换 Cookie 告警", () => {
    assert.equal(classifyCheckExit(null), EXIT.OK);
    for (const code of [EXIT.CONFIG, EXIT.REJECTED]) assert.equal(classifyCheckExit({ code }), code);
    for (const error of [{ code: 1 }, { code: "ENOENT" }, { code: EXIT.REJECTED, killed: true },
        { code: null, signal: "SIGTERM" }, { code: EXIT.TEMPORARY }]) {
        assert.equal(classifyCheckExit(error), EXIT.TEMPORARY);
    }
});

test("只有连续临时失败达到阈值才告警；成功重置连续计数，每类独立冷却", async () => {
    const c = clock();
    const T = EXIT.TEMPORARY;
    const results = [T, T, EXIT.OK, T, T, T, T, EXIT.REJECTED, EXIT.CONFIG, T, T, T];
    const alerts = [];
    const watchdog = createWatchdog({ ...c, log, check: async () => results.shift(), configured: () => true,
        notify: async kind => { alerts.push([c.now(), kind]); return { ok: kind !== "temporary" }; },
        intervalMs: 10, cooldownMs: 50, threshold: 3 });
    await watchdog.start();
    for (let i = 1; i < 5; i++) await c.next();
    assert.deepEqual(alerts, []);
    for (let i = 5; i < 12; i++) await c.next();
    assert.deepEqual(alerts, [[50, "temporary"], [70, "rejected"], [80, "config"], [110, "temporary"]]);
    watchdog.stop();
    assert.deepEqual(c.delays(), []);
});

test("看门狗停止时忽略正在进行的检查，不告警或重新排期", async () => {
    const c = clock();
    let complete;
    const watchdog = createWatchdog({ ...c, log, check: () => new Promise(resolve => { complete = resolve; }),
        configured: () => true, notify: () => assert.fail("unexpected notification"),
        intervalMs: 10, cooldownMs: 50, threshold: 3 });
    const pending = watchdog.start();
    watchdog.stop();
    complete(EXIT.REJECTED);
    await pending;
    assert.deepEqual(c.delays(), []);
});

function supervisorFixture(specs, { synchronousKill = false, spawnError = false } = {}) {
    const c = clock();
    const children = [];
    const stops = [];
    const supervisor = createSupervisor({ ...c, specs, log, baseMs: 1000, maxMs: 2500, stableMs: 10000,
        random: () => 0.5, onStop: code => stops.push(code), spawnChild(file) {
            if (spawnError && children.length === 0) { children.push(null); throw new Error("synthetic"); }
            const child = new EventEmitter();
            child.file = file;
            child.signals = [];
            child.kill = signal => {
                child.signals.push(signal);
                if (synchronousKill) child.emit("exit", null, signal);
            };
            children.push(child);
            return child;
        } });
    return { c, children, stops, supervisor };
}

test("heartbeat 立即写入并在停止时清理", () => {
    assert.equal(isHealthy({ now: () => 10_000, maxAge: 90_000, stat: () => ({ mtimeMs: 9_999 }) }), true);
    assert.equal(isHealthy({ now: () => 100_001, maxAge: 90_000, stat: () => ({ mtimeMs: 9_999 }) }), false);
    assert.equal(isHealthy({ stat: () => { throw new Error("missing"); } }), false);
    const files = new Map();
    const heartbeat = createHeartbeat({
        file: "/tmp/test/heartbeat",
        intervalMs: 1000,
        now: () => 1234,
        mkdir: () => {},
        writeFile: (file, content) => files.set(file, content),
        unlink: file => files.delete(file),
        log
    });
    heartbeat.start();
    assert.match(files.get("/tmp/test/heartbeat"), /\"at\":1234/);
    heartbeat.stop();
    assert.equal(files.has("/tmp/test/heartbeat"), false);
});

test("spawn error 和 exit 只排期一次，退避有抖动和上限，稳定运行后复位", () => {
    const { c, children, supervisor, stops } = supervisorFixture([["bot", "bot.js"]]);
    supervisor.start();
    children[0].emit("error", Object.assign(new Error("synthetic"), { code: "ENOENT" }));
    children[0].emit("exit", 1, null);
    assert.deepEqual(c.delays(), [875]);
    c.next();
    children[1].emit("spawn");
    children[1].emit("exit", 1, null);
    assert.deepEqual(c.delays(), [1750]);
    c.next();
    children[2].emit("spawn");
    children[2].emit("exit", 1, null);
    assert.deepEqual(c.delays(), [2187]);
    c.next();
    children[3].emit("spawn");
    c.advance(10000);
    children[3].emit("exit", 1, null);
    assert.deepEqual(c.delays(), [875]);
    supervisor.stop("SIGTERM");
    assert.deepEqual(c.delays(), []);
    assert.deepEqual(stops, [0]);
    assert.equal(children.length, 4);
});

test("配置退出只禁用对应子进程，停机结束时取消宽限计时器", () => {
    const { c, children, supervisor, stops } = supervisorFixture([["bot", "bot.js"], ["watchdog", "watchdog.js"]], { synchronousKill: true });
    supervisor.start();
    children[0].emit("spawn");
    children[0].emit("exit", 2, null);
    assert.deepEqual(c.delays(), []);
    assert.deepEqual(stops, []);
    children[1].emit("spawn");
    supervisor.stop("SIGTERM");
    assert.deepEqual(children.map(child => child.signals), [[], ["SIGTERM"]]);
    assert.deepEqual(c.delays(), []);
    assert.deepEqual(stops, [0]);
});

test("所有子进程因配置退出时，监督器以配置错误码结束", () => {
    const { c, children, supervisor, stops } = supervisorFixture([["bot", "bot.js"], ["watchdog", "watchdog.js"]]);
    supervisor.start();
    for (const child of children) child.emit("exit", 2, null);
    assert.deepEqual(c.delays(), []);
    assert.deepEqual(stops, [2]);
});

test("同步 spawn 异常也重试，未停止的进程在宽限之后被强制结束", () => {
    const { c, children, supervisor, stops } = supervisorFixture([["bot", "bot.js"]], { spawnError: true });
    supervisor.start();
    assert.deepEqual(c.delays(), [875]);
    c.next();
    children[1].emit("spawn");
    children[1].emit("error", new Error("child operation"));
    assert.deepEqual(c.delays(), []);
    supervisor.stop("SIGINT");
    assert.deepEqual(c.delays(), [5000]);
    c.next();
    children[1].emit("exit", null, "SIGKILL");
    assert.deepEqual(stops, [0]);
    assert.deepEqual(children[1].signals, ["SIGINT", "SIGKILL"]);
});
