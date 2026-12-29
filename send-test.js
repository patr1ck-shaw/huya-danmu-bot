// 第二阶段：只发送一条测试弹幕。不调用 getSequence()/consumeGift()，不包含送礼逻辑。
const fs = require("fs");
const path = require("path");
const sendClient = require("./client/sendClient");

const ROOM_ID = process.argv[2] || "19021165";
const COOKIE_FILE = path.join(__dirname, "huya-cookie.local.json");
const TEST_TEXT = process.env.HUYA_TEST_TEXT || "虎牙自动欢迎机器人测试弹幕";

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
            cookies: normalizeCookies(process.env.HUYA_COOKIES)
        };
    }
    if (!fs.existsSync(COOKIE_FILE)) {
        console.error("缺少本地 Cookie 文件:", COOKIE_FILE);
        process.exit(2);
    }
    const raw = JSON.parse(fs.readFileSync(COOKIE_FILE, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(raw)) {
        return { nickname: process.env.HUYA_NICKNAME || "测试账号", cookies: normalizeCookies(raw) };
    }
    return {
        nickname: process.env.HUYA_NICKNAME || raw.nickname || "测试账号",
        cookies: normalizeCookies(raw.cookies)
    };
}

let config;
try {
    config = loadConfig();
} catch (e) {
    console.error("读取本地 Cookie 配置失败:", e.message);
    process.exit(2);
}

if (!config.cookies.some(c => c.name === "yyuid" && String(c.value).trim() !== "")) {
    console.error("Cookie 配置中缺少 yyuid，未发起登录。请填入完整的虎牙 Cookie。");
    process.exit(2);
}

console.log("开始发送端测试；房间:", ROOM_ID, "昵称:", config.nickname, "Cookie 条数:", config.cookies.length);
console.log("开始时间:", new Date().toISOString());

const sender = new sendClient("10002", ROOM_ID, config.nickname, config.cookies);

let submitted = false;

sender.on("loginSuccess", () => {
    console.log("[发送端] 登录成功");
    if (submitted) return;
    submitted = true;

    setTimeout(() => {
        try {
            sender.sendMsg(TEST_TEXT);
            console.log("[发送端] 已提交测试弹幕，请在直播间实际确认是否出现:", TEST_TEXT);
        } catch (e) {
            console.error("[发送端] 提交测试弹幕时出错:", e);
        }
    }, 1000);
});

sender.on("loginFail", () => {
    console.log("[发送端] 登录失败，请检查 Cookie 完整性/有效性或协议兼容性");
    process.exit(1);
});

sender.on("close", () => {
    console.log("[发送端] 连接已关闭");
});

sender.on("error", err => {
    console.error("[发送端] 错误:", err);
});

setTimeout(() => {
    console.log("[发送端] 测试窗口结束，关闭连接");
    sender.exit();
    process.exit(0);
}, 15000);
