// Telegram Bot 通知工具。
// 环境变量：TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID
// 用法：node notify.js --test
const https = require("https");

const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();
const TELEGRAM_TIMEOUT_MS = Math.max(1000, Number(process.env.TELEGRAM_TIMEOUT_MS) || 10000);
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
        const req = https.request({
            hostname: "api.telegram.org",
            path: "/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage",
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload)
            },
            timeout: TELEGRAM_TIMEOUT_MS
        }, res => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { body += chunk; });
            res.on("end", () => {
                let parsed = null;
                try { parsed = JSON.parse(body); } catch (_) {}
                if (res.statusCode === 200 && parsed && parsed.ok) {
                    console.log("[notify] Telegram 通知已发送");
                    resolve({ ok: true, skipped: false });
                } else {
                    const desc = parsed && parsed.description ? parsed.description : "HTTP " + res.statusCode;
                    console.error("[notify] Telegram 发送失败:", redact(desc));
                    resolve({ ok: false, skipped: false, error: desc });
                }
            });
        });

        req.on("timeout", () => {
            req.destroy(new Error("Telegram 请求超时"));
        });
        req.on("error", err => {
            console.error("[notify] Telegram 请求错误:", redact(err && err.message ? err.message : err));
            resolve({ ok: false, skipped: false, error: err && err.message ? err.message : String(err) });
        });
        req.write(payload);
        req.end();
    });
}

function sendCookieAlert(reason) {
    const now = new Date().toLocaleString("zh-CN", {
        timeZone: process.env.TZ || "Asia/Shanghai",
        hour12: false
    });
    const text = [
        "⚠️ 虎牙 Bot Cookie 登录校验失败",
        "房间: " + ROOM_ID,
        "时间: " + now,
        "原因: " + String(reason),
        "请更新 .env 中的 HUYA_COOKIES 后重新创建容器。"
    ].join("\n");
    return sendTelegram(text);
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

module.exports = { sendTelegram, sendCookieAlert, isConfigured };
