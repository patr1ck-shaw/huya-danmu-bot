// Cookie 看门狗：定时调用 cookie-check.js，失效时通过 Telegram Bot 通知。
// 环境变量：
//   COOKIE_CHECK_INTERVAL_MS       检测间隔，默认 1800000（30 分钟）
//   COOKIE_NOTIFY_COOLDOWN_MS      通知冷却，默认 21600000（6 小时）
//   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID
const path = require("path");
const { execFile } = require("child_process");
const { sendCookieAlert, isConfigured } = require("./notify");

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const ROOM_ID = process.env.HUYA_ROOM_ID || "19021165";
const CHECK_INTERVAL_MS = positiveInt(process.env.COOKIE_CHECK_INTERVAL_MS, 30 * 60 * 1000);
const NOTIFY_COOLDOWN_MS = positiveInt(process.env.COOKIE_NOTIFY_COOLDOWN_MS, 6 * 60 * 60 * 1000);
const CHILD_TIMEOUT_MS = positiveInt(process.env.COOKIE_CHECK_TIMEOUT_MS, 30000) + 10000;
const COOKIE_CHECK = path.join(__dirname, "cookie-check.js");

let lastNotifiedAt = 0;
let running = false;
let stopped = false;
let timer = null;

function runCookieCheck() {
    return new Promise(resolve => {
        execFile(process.execPath, [COOKIE_CHECK], {
            env: process.env,
            timeout: CHILD_TIMEOUT_MS,
            windowsHide: true
        }, (error, stdout, stderr) => {
            let code = 0;
            if (error) {
                code = typeof error.code === "number" ? error.code : 1;
            }
            resolve({
                code,
                timedOut: Boolean(error && error.killed),
                stdout: String(stdout || ""),
                stderr: String(stderr || "")
            });
        });
    });
}

async function checkOnce() {
    if (running || stopped) return;
    running = true;
    const startedAt = Date.now();
    const result = await runCookieCheck();
    const elapsed = Date.now() - startedAt;

    if (result.code === 0) {
        lastNotifiedAt = 0;
        console.log("[cookie-watchdog] Cookie 有效 (" + elapsed + "ms)");
    } else {
        let reason;
        if (result.code === 2) {
            reason = "Cookie 文件缺失/格式错误（缺少 yyuid）";
        } else if (result.timedOut) {
            reason = "登录校验超时（Cookie 可能已过期，或网络异常）";
        } else {
            reason = "发送端登录校验失败（Cookie 可能已过期）";
        }
        console.error("[cookie-watchdog] Cookie 异常: " + reason + "，exit=" + result.code);

        if (lastNotifiedAt && Date.now() - lastNotifiedAt < NOTIFY_COOLDOWN_MS) {
            console.log("[cookie-watchdog] Telegram 通知冷却中，跳过本次通知");
        } else if (!isConfigured()) {
            console.error("[cookie-watchdog] Telegram 未配置，无法发送通知");
        } else {
            const sent = await sendCookieAlert(reason);
            if (sent.ok) {
                lastNotifiedAt = Date.now();
                console.log("[cookie-watchdog] 已发送 Cookie 异常通知");
            } else {
                console.error("[cookie-watchdog] Telegram 通知发送失败，请检查 token/chat id/网络");
            }
        }
    }

    running = false;
}

async function loop() {
    if (stopped) return;
    try {
        await checkOnce();
    } catch (e) {
        console.error("[cookie-watchdog] 检测异常:", e && e.message ? e.message : e);
    }
    if (!stopped) {
        timer = setTimeout(loop, CHECK_INTERVAL_MS);
    }
}

console.log("[cookie-watchdog] 启动；房间:", ROOM_ID,
    "检测间隔(ms):", CHECK_INTERVAL_MS,
    "通知冷却(ms):", NOTIFY_COOLDOWN_MS,
    "Telegram:", isConfigured() ? "已配置" : "未配置");

loop();

function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
