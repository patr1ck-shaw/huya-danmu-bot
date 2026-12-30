// 定时校验 Cookie；只有明确被拒才提示更换 Cookie。
// COOKIE_CHECK_INTERVAL_MS：检测间隔，默认 30 分钟。
// COOKIE_NOTIFY_COOLDOWN_MS：每类告警冷却，默认 6 小时。
// COOKIE_CHECK_FAILURE_THRESHOLD：连续临时失败告警阈值，默认 3 次。
const path = require("path");
const { execFile } = require("child_process");
const { EXIT, getCheckTimeout } = require("./cookie-check");
const { sendCookieAlert, sendCheckAlert, isConfigured } = require("./notify");

function positiveInt(value, fallback) {
    const n = Math.floor(Number(value));
    return n > 0 && n <= 2147483647 ? n : fallback;
}

function classifyCheckExit(error) {
    if (!error) return EXIT.OK;
    if (!error.killed && !error.signal && (error.code === EXIT.REJECTED || error.code === EXIT.CONFIG)) {
        return error.code;
    }
    // 超时、信号、execFile 故障及未知退出码（含 Node 未捕获异常的 1）一律不推断 Cookie 失效。
    return EXIT.TEMPORARY;
}

function createWatchdog({ check, notify, configured, threshold, cooldownMs, intervalMs,
    now = Date.now, schedule = setTimeout, cancel = clearTimeout, log = console }) {
    let consecutiveFailures = 0;
    const lastAlertAt = new Map();
    let stopped = false;
    let timer = null;

    async function loop() {
        timer = null;
        if (stopped) return;
        const startedAt = now();
        try {
            let code;
            try { code = await check(); } catch (_) { code = EXIT.TEMPORARY; }
            if (stopped) return;
            if (code !== EXIT.OK && code !== EXIT.REJECTED && code !== EXIT.CONFIG) code = EXIT.TEMPORARY;
            consecutiveFailures = code === EXIT.TEMPORARY ? consecutiveFailures + 1 : 0;
            if (code === EXIT.OK) {
                log.log("[cookie-watchdog] Cookie 有效 (" + (now() - startedAt) + "ms)");
                return;
            }

            let kind, reason;
            if (code === EXIT.REJECTED) {
                kind = "rejected";
                reason = "虎牙服务端明确拒绝了 Cookie 登录校验。";
            } else if (code === EXIT.CONFIG) {
                kind = "config";
                reason = "Cookie 检测配置错误，请检查 HUYA_COOKIES、本地 Cookie 文件或 yyuid。";
            } else {
                kind = "temporary";
                reason = "检测连续 " + consecutiveFailures + " 次未获得有效结果（网络、协议或检测进程异常）。";
            }
            log.error("[cookie-watchdog] " + reason);
            if (kind === "temporary" && consecutiveFailures < threshold) return;
            const time = now();
            if (lastAlertAt.has(kind) && time - lastAlertAt.get(kind) < cooldownMs) return;
            if (!configured()) {
                log.error("[cookie-watchdog] Telegram 未配置，无法发送通知");
                return;
            }
            // 即使 Telegram 不可达，也限制同类告警的重试频率。
            lastAlertAt.set(kind, time);
            const sent = await notify(kind, reason);
            if (!stopped && !sent.ok) log.error("[cookie-watchdog] Telegram 通知发送失败，请检查配置和网络");
        } catch (_) {
            if (!stopped) log.error("[cookie-watchdog] 检测或通知处理异常");
        } finally {
            if (!stopped) timer = schedule(loop, intervalMs);
        }
    }

    let started = false;
    return {
        start() {
            if (!started && !stopped) {
                started = true;
                return loop();
            }
        },
        stop() {
            stopped = true;
            if (timer !== null) cancel(timer);
            timer = null;
        }
    };
}

function main() {
    const config = {
        intervalMs: positiveInt(process.env.COOKIE_CHECK_INTERVAL_MS, 30 * 60 * 1000),
        cooldownMs: positiveInt(process.env.COOKIE_NOTIFY_COOLDOWN_MS, 6 * 60 * 60 * 1000),
        threshold: positiveInt(process.env.COOKIE_CHECK_FAILURE_THRESHOLD, 3)
    };
    let child;
    const watchdog = createWatchdog({
        ...config,
        configured: isConfigured,
        notify: (kind, reason) => kind === "rejected" ? sendCookieAlert(reason) : sendCheckAlert(kind, reason),
        check: () => new Promise(resolve => {
            child = execFile(process.execPath, [path.join(__dirname, "cookie-check.js")], {
                timeout: getCheckTimeout(process.env.COOKIE_CHECK_TIMEOUT_MS) + 10000,
                windowsHide: true
            }, error => {
                child = null;
                resolve(classifyCheckExit(error));
            });
        })
    });
    function stop() {
        watchdog.stop();
        if (child) {
            try { child.kill(); } catch (_) {}
        }
        process.exit(0);
    }
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    console.log("[cookie-watchdog] 启动；检测间隔(ms):", config.intervalMs,
        "通知冷却(ms):", config.cooldownMs, "连续失败阈值:", config.threshold,
        "Telegram:", isConfigured() ? "已配置" : "未配置");
    watchdog.start();
}

if (require.main === module) main();
module.exports = { createWatchdog, classifyCheckExit };
