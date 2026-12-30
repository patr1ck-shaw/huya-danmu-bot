// 单一容器入口：监督机器人和 Cookie 看门狗，各自独立退避。
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { performance } = require("perf_hooks");
const { StringDecoder } = require("string_decoder");
const dockerLog = require("./util/log4jsUtil").dockerLog;

function captureChildOutput(child, stream, logger = dockerLog, output = process[stream]) {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    child[stream].on("data", chunk => {
        // 原始字节立即透传，不依赖换行，保留 docker logs 的实时表现。
        output.write(chunk);
        pending += decoder.write(chunk);
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) logger.info(`[${stream}] ${line}`);
    });
    child[stream].on("end", () => {
        pending += decoder.end();
        if (pending) logger.info(`[${stream}] ${pending}`);
    });
}

function ms(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.min(2147483647, Math.max(500, Math.floor(n))) : fallback;
}

function createSupervisor({ specs, spawnChild, captureOutput = () => {}, baseMs, maxMs, stableMs, onStop,
    now = () => performance.now(), random = Math.random,
    schedule = setTimeout, cancel = clearTimeout, log = console }) {
    const workers = specs.map(([name, file]) => ({ name, file, child: null, retry: null, nextDelay: baseMs, disabled: false }));
    let stopping = false;
    let started = false;
    let shutdownTimer = null;
    let shutdownFinished = false;

    function finishShutdown() {
        if (shutdownFinished) return;
        shutdownFinished = true;
        if (shutdownTimer !== null) cancel(shutdownTimer);
        shutdownTimer = null;
        onStop(0);
    }

    function launch(worker) {
        if (stopping) return;
        worker.retry = null;
        let child;
        let startedAt = null;
        let settled = false;

        function settle(code, signal, description) {
            // Node 的 error 后可能仍发出 exit；只收尾及排一次重启。
            if (settled) return;
            settled = true;
            worker.child = null;
            if (stopping) {
                if (workers.every(w => !w.child)) finishShutdown();
                return;
            }
            if (code === 2 && !signal) {
                worker.disabled = true;
                log.error("[supervisor] " + worker.name + " 配置错误 (exit=2)，停止自动重启该子进程；修复后请重新启动服务");
                if (workers.every(w => w.disabled)) onStop(2);
                return;
            }
            if (startedAt !== null && now() - startedAt >= stableMs) worker.nextDelay = baseMs;
            const windowMs = worker.nextDelay;
            const delay = Math.floor(windowMs * (0.75 + random() * 0.25));
            worker.nextDelay = Math.min(maxMs, windowMs * 2);
            log.error("[supervisor] " + worker.name + " " + description + "，" + delay + "ms 后重启");
            worker.retry = schedule(() => launch(worker), delay);
        }

        try {
            child = spawnChild(worker.file);
        } catch (err) {
            settle(null, null, "启动失败: " + (err.code || "spawn"));
            return;
        }
        worker.child = child;
        captureOutput(child);
        child.once("spawn", () => { startedAt = now(); });
        child.on("error", err => {
            if (settled) return;
            if (startedAt === null) settle(null, null, "启动失败: " + (err.code || "spawn"));
            else log.error("[supervisor] " + worker.name + " 子进程操作失败: " + (err.code || "child error"));
        });
        child.once("exit", (code, signal) => settle(code, signal, "已退出 code=" + code + " signal=" + signal));
    }

    return {
        start() {
            if (!started && !stopping) {
                started = true;
                workers.forEach(launch);
            }
        },
        stop(signal) {
            if (stopping) return;
            stopping = true;
            log.log("[supervisor] 收到 " + signal + "，正在停止子进程");
            for (const worker of workers) {
                if (worker.retry !== null) cancel(worker.retry);
                worker.retry = null;
            }
            if (workers.every(w => !w.child)) return finishShutdown();
            shutdownTimer = schedule(() => {
                for (const worker of workers) {
                    if (worker.child) {
                        try { worker.child.kill("SIGKILL"); } catch (_) {}
                    }
                }
                finishShutdown();
            }, 5000);
            for (const worker of workers) {
                if (worker.child) {
                    try { worker.child.kill(signal); } catch (_) {}
                }
            }
        }
    };
}

function createHeartbeat({
    file = process.env.HUYA_HEARTBEAT_FILE || path.join(os.tmpdir(), "huya-bot", "heartbeat"),
    intervalMs = ms(process.env.HUYA_HEARTBEAT_INTERVAL_MS, 15000),
    now = () => Date.now(),
    writeFile = fs.writeFileSync,
    mkdir = fs.mkdirSync,
    unlink = fs.unlinkSync,
    log = console
} = {}) {
    let timer = null;
    function beat() {
        try {
            mkdir(path.dirname(file), { recursive: true });
            writeFile(file, JSON.stringify({ pid: process.pid, at: now(), revision: process.env.BUILD_REVISION || "unknown" }) + "\\n", { encoding: "utf8" });
        } catch (err) {
            log.error("[supervisor] 无法写入 heartbeat: " + (err?.message || err));
        }
    }
    return {
        start() {
            if (timer !== null) return;
            beat();
            timer = setInterval(beat, intervalMs);
            timer.unref?.();
        },
        stop() {
            if (timer !== null) clearInterval(timer);
            timer = null;
            try { unlink(file); } catch (err) {
                if (err?.code !== "ENOENT") log.error("[supervisor] 无法清理 heartbeat: " + (err?.message || err));
            }
        },
        beat,
        file
    };
}

function main() {
    const heartbeat = createHeartbeat();
    const baseMs = ms(process.env.SUPERVISOR_RESTART_DELAY_MS, 3000);
    const supervisor = createSupervisor({
        specs: [["welcome-bot", "welcome-bot.js"], ["cookie-watchdog", "cookie-watchdog.js"]],
        spawnChild: file => spawn(process.execPath, [path.join(__dirname, file)], { cwd: __dirname, stdio: ["ignore", "pipe", "pipe"] }),
        captureOutput: child => {
            captureChildOutput(child, "stdout");
            captureChildOutput(child, "stderr");
        },
        baseMs,
        maxMs: Math.max(baseMs, ms(process.env.SUPERVISOR_RESTART_MAX_DELAY_MS, 60000)),
        stableMs: ms(process.env.SUPERVISOR_STABLE_UPTIME_MS, 60000),
        onStop: code => {
            heartbeat.stop();
            process.exit(code);
        }
    });
    process.on("SIGINT", () => supervisor.stop("SIGINT"));
    process.on("SIGTERM", () => supervisor.stop("SIGTERM"));
    heartbeat.start();
    supervisor.start();
}

if (require.main === module) main();
module.exports = { createSupervisor, createHeartbeat, captureChildOutput };
