// 单一容器入口：同时启动机器人和 Cookie 看门狗。
// 两个子进程都在同一个容器内；任一退出后由本进程延迟重启。
const { spawn } = require("child_process");
const path = require("path");

const RESTART_DELAY_MS = Math.max(500, Number(process.env.SUPERVISOR_RESTART_DELAY_MS) || 3000);
const children = new Map();
let shuttingDown = false;

function start(name, file) {
    if (shuttingDown) return;
    const child = spawn(process.execPath, [path.join(__dirname, file)], {
        cwd: __dirname,
        env: process.env,
        stdio: "inherit"
    });
    children.set(name, child);
    child.on("error", err => {
        console.error("[supervisor] " + name + " 启动失败:", err && err.message ? err.message : err);
    });
    child.on("exit", (code, signal) => {
        children.delete(name);
        if (shuttingDown) return;
        console.error("[supervisor] " + name + " 已退出 code=" + code + " signal=" + signal + "，" + RESTART_DELAY_MS + "ms 后重启");
        setTimeout(() => start(name, file), RESTART_DELAY_MS);
    });
}

function stop(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[supervisor] 收到 " + signal + "，正在停止子进程");
    for (const child of children.values()) {
        try { child.kill(signal); } catch (_) {}
    }
    setTimeout(() => process.exit(0), 5000);
}

start("welcome-bot", "welcome-bot.js");
start("cookie-watchdog", "cookie-watchdog.js");

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
