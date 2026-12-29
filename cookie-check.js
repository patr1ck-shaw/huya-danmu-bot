// 检查当前 Cookie 是否仍能通过虎牙发送端登录校验。
// 用法：node cookie-check.js
// 退出码：0=登录成功；1=登录失败/超时；2=配置错误
// 注意：这里只做登录校验，不发送任何弹幕/礼物消息。
const fs = require("fs");
const path = require("path");
const sendClient = require("./client/sendClient");

const COOKIE_FILE = path.join(__dirname, "huya-cookie.local.json");
const ROOM_ID = process.env.HUYA_ROOM_ID || "19021165";
const TIMEOUT_MS = Math.max(1000, Number(process.env.COOKIE_CHECK_TIMEOUT_MS) || 30000);

function parseCookieString(str) {
    return String(str).split(";").map(part => part.trim()).filter(Boolean).map(part => {
        const idx = part.indexOf("=");
        if (idx <= 0) return null;
        return { name: part.slice(0, idx).trim(), value: part.slice(idx + 1).trim() };
    }).filter(Boolean);
}

function normalizeCookies(cookies) {
    if (typeof cookies === "string") return parseCookieString(cookies);
    if (Array.isArray(cookies)) return cookies.filter(c => c && c.name && typeof c.value === "string");
    return [];
}

function loadConfig() {
    if (process.env.HUYA_COOKIES) {
        return {
            nickname: process.env.HUYA_NICKNAME || "测试账号",
            cookies: normalizeCookies(process.env.HUYA_COOKIES),
            source: "env"
        };
    }
    if (!fs.existsSync(COOKIE_FILE)) {
        throw new Error("未设置 HUYA_COOKIES，且未找到本地 Cookie 文件: " + COOKIE_FILE);
    }
    const stat = fs.statSync(COOKIE_FILE);
    const raw = JSON.parse(fs.readFileSync(COOKIE_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(raw)) {
        return { nickname: process.env.HUYA_NICKNAME || "测试账号", cookies: normalizeCookies(raw), source: "file", mtime: stat.mtime };
    }
    return {
        nickname: process.env.HUYA_NICKNAME || raw.nickname || "测试账号",
        cookies: normalizeCookies(raw.cookies),
        source: "file",
        mtime: stat.mtime
    };
}

let config;
try {
    config = loadConfig();
} catch (e) {
    console.error("[cookie-check] 读取 Cookie 失败:", e.message);
    process.exit(2);
}

if (!config.cookies.some(c => c.name === "yyuid" && String(c.value).trim() !== "")) {
    console.error("[cookie-check] Cookie 中缺少 yyuid，无法登录。");
    process.exit(2);
}

console.log("[cookie-check] 昵称:", config.nickname, "Cookie 条数:", config.cookies.length);
if (config.source === "file" && config.mtime) {
    console.log("[cookie-check] Cookie 文件最后修改时间:", config.mtime.toLocaleString("zh-CN", { hour12: false }));
    console.log("[cookie-check] 注意：当前 Cookie 文件是 name=value 字符串，没有 Expires/Max-Age 字段，无法从文件预知过期时间。");
} else if (config.source === "env") {
    console.log("[cookie-check] Cookie 来自环境变量 HUYA_COOKIES，同样没有本地过期时间字段。");
}

const sender = new sendClient("10002", ROOM_ID, config.nickname, config.cookies);
let finished = false;

function finish(ok, message) {
    if (finished) return;
    finished = true;
    if (ok) console.log("[cookie-check] " + message);
    else console.error("[cookie-check] " + message);
    try { sender.exit(); } catch (_) {}
    setTimeout(() => process.exit(ok ? 0 : 1), 150);
}

sender.on("loginSuccess", () => {
    finish(true, "登录成功：当前 Cookie 有效（发送端登录校验通过）。");
});

sender.on("loginFail", () => {
    finish(false, "登录失败：Cookie 已失效/不完整，或当前协议不再兼容；请重新导出完整 Cookie。");
});

sender.on("error", err => {
    console.error("[cookie-check] 连接/发送端错误:", err && err.message ? err.message : err);
});

setTimeout(() => {
    finish(false, "登录校验超时（" + TIMEOUT_MS + "ms）：无法确认 Cookie 是否有效，请检查网络或稍后重试。");
}, TIMEOUT_MS);
