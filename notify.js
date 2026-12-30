// Telegram Bot 通知工具。
// 环境变量：TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID
// 用法：node notify.js --test
const https = require("https");

const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();
const timeout = Number(process.env.TELEGRAM_TIMEOUT_MS);
const TELEGRAM_TIMEOUT_MS = Number.isFinite(timeout) && timeout > 0
    ? Math.min(2147483647, Math.max(1000, Math.floor(timeout))) : 10000;
const ROOM_ID = process.env.HUYA_ROOM_ID || "19021165";

function isConfigured() {
    return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID);
}

function redact(text) {
    return TELEGRAM_BOT_TOKEN ? String(text).split(TELEGRAM_BOT_TOKEN).join("<telegram-token>") : String(text);
}

function sendTelegram(text) {
    return new Promise(resolve => {
        if (!isConfigured()) {
            console.log("[notify] 未配置 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，跳过 Telegram 通知");
            resolve({ ok: false, skipped: true });
            return;
        }

        const payload = JSON.stringify({
            chat_id: TELEGRAM_CHAT_ID,
            text: String(text),
            disable_web_page_preview: true
        });
        let deadline;
        let finished = false;
        function finish(result) {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            resolve(result);
        }
        const req = https.request({
            hostname: "api.telegram.org",
            path: "/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage",
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload)
            }
        }, res => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { body += chunk; });
            res.on("end", () => {
                let parsed = null;
                try { parsed = JSON.parse(body); } catch (_) {}
                if (res.statusCode === 200 && parsed && parsed.ok) {
                    console.log("[notify] Telegram 通知已发送");
                    finish({ ok: true, skipped: false });
                } else {
                    const desc = parsed && parsed.description ? parsed.description : "HTTP " + res.statusCode;
                    console.error("[notify] Telegram 发送失败:", redact(desc));
                    finish({ ok: false, skipped: false, error: redact(desc) });
                }
            });
            res.on("error", fail);
        });

        function fail(err) {
            if (finished) return;
            const message = redact(err && err.message ? err.message : err);
            console.error("[notify] Telegram 请求错误:", message);
            finish({ ok: false, skipped: false, error: message });
        }
        req.on("error", fail);
        deadline = setTimeout(() => {
            const err = new Error("Telegram 请求超时");
            fail(err);
            req.destroy(err);
        }, TELEGRAM_TIMEOUT_MS);
        req.end(payload);
    });
}

function formatCheckAlert(title, reason, advice) {
    return ["⚠️ 虎牙 Bot " + title, "房间: " + ROOM_ID, "时间: " + new Date().toISOString(),
        "原因: " + reason, advice].join("\n");
}

function sendCookieAlert(reason) {
    return sendTelegram(formatCheckAlert("Cookie 登录被拒绝", reason,
        "请重新导出有效 Cookie，更新当前使用的 Cookie 配置（HUYA_COOKIES 或本地 Cookie 文件）。"));
}

function sendCheckAlert(kind, reason) {
    const configError = kind === "config";
    return sendTelegram(formatCheckAlert(configError ? "Cookie 检测配置错误" : "Cookie 检测连续异常", reason,
        configError ? "请检查本地配置和文件权限。" : "请检查网络、虎牙接口和看门狗日志；目前无法确认 Cookie 是否有效。"));
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const text = args[0] === "--test"
        ? "✅ 虎牙 Bot Telegram 测试通知\n房间: " + ROOM_ID
        : (args.length ? args.join(" ") : "✅ 虎牙 Bot Telegram 测试通知");
    sendTelegram(text).then(result => {
        process.exit(result.ok ? 0 : 1);
    });
}

module.exports = { sendTelegram, sendCookieAlert, sendCheckAlert, isConfigured };
