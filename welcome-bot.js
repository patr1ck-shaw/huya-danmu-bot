// 贵族欢迎 + 高价值礼物感谢入口：进场只欢迎公爵及以上贵族（默认 nl >= 4），送礼按本次礼物总价值 >= 66 元感谢；同一用户同一礼物默认 60 秒内最多感谢一次；不按礼物类型排除。
// 用法：node welcome-bot.js [房间号]
// 可选环境变量：
//   HUYA_COOKIES / HUYA_NICKNAME / HUYA_ROOM_ID
//   WELCOME_MIN_NOBLE_LEVEL  欢迎的最低贵族等级，默认 4（公爵及以上）
//   WELCOME_DEDUPE_WINDOW_MS  同一 UID 去重窗口，默认 300000（5 分钟）
//   WELCOME_MIN_SEND_INTERVAL_MS  两条弹幕最小间隔，默认 3000 毫秒
//   WELCOME_MAX_QUEUE  等待队列上限，默认 20
//   GIFT_THANK_MIN_TOTAL  礼物感谢的最低总价值（元），默认 66；按 price_total 计算，包含等于
//   GIFT_DEDUPE_WINDOW_MS  同一礼物事件去重窗口，默认 5000 毫秒
//   GIFT_THANK_COOLDOWN_MS  同一用户同一礼物感谢冷却，默认 60000 毫秒；防止连击数量变化时每条都感谢
//   WELCOME_RUN_SECONDS  运行多少秒后自动退出；默认 0 表示一直运行
//   WELCOME_SKIP_SELF  设为 1 时跳过机器人账号自己的进场；默认 0，方便用同一账号测试
//   WELCOME_DEBUG_GIFTS  设为 1 时打印每条收到的礼物事件，方便排查为什么没触发感谢
//   WELCOME_BLACKLIST  欢迎黑名单，逗号分隔；昵称包含任一关键词就跳过；默认：爵,贵族,九戒,退网,对味
// 欢迎黑名单由 WELCOME_BLACKLIST 控制；nl_name 只用于显示，不参与过滤。
const fs = require("fs");
const path = require("path");
const receiveClient = require("./client/receiveClient");
const sendClient = require("./client/sendClient");

const ROOM_ID = process.argv[2] || process.env.HUYA_ROOM_ID || "19021165";
const COOKIE_FILE = path.join(__dirname, "huya-cookie.local.json");

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function positiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBlacklist(value) {
    // 未设置时使用原来的默认关键词；显式设为空字符串表示禁用欢迎黑名单。
    if (value === undefined) return ["爵", "贵族", "九戒", "退网", "对味"];
    return Array.from(new Set(String(value).split(/[,，\n]+/).map(word => word.trim()).filter(Boolean)));
}

const DEDUPE_WINDOW_MS = positiveInt(process.env.WELCOME_DEDUPE_WINDOW_MS, 5 * 60 * 1000);
const MIN_NOBLE_LEVEL = positiveInt(process.env.WELCOME_MIN_NOBLE_LEVEL, 4);
const MIN_SEND_INTERVAL_MS = positiveInt(process.env.WELCOME_MIN_SEND_INTERVAL_MS, 3000);
const MAX_QUEUE = positiveInt(process.env.WELCOME_MAX_QUEUE, 20);
const GIFT_THANK_MIN_TOTAL = positiveNumber(process.env.GIFT_THANK_MIN_TOTAL, 66);
const GIFT_DEDUPE_WINDOW_MS = positiveInt(process.env.GIFT_DEDUPE_WINDOW_MS, 5000);
const GIFT_THANK_COOLDOWN_MS = positiveInt(process.env.GIFT_THANK_COOLDOWN_MS, 60000);
const LOGIN_TIMEOUT_MS = positiveInt(process.env.WELCOME_LOGIN_TIMEOUT_MS, 30000);
const RUN_SECONDS = positiveInt(process.env.WELCOME_RUN_SECONDS, 0);
const SKIP_SELF = process.env.WELCOME_SKIP_SELF === "1";
const DEBUG_GIFTS = process.env.WELCOME_DEBUG_GIFTS === "1";
const WELCOME_BLACKLIST = parseBlacklist(process.env.WELCOME_BLACKLIST);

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
        console.error("未设置 HUYA_COOKIES，且未找到本地 Cookie 文件:", COOKIE_FILE);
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
    console.error("读取本地 Cookie 配置失败（可改用环境变量 HUYA_COOKIES）:", e.message);
    process.exit(2);
}

if (!config.cookies.some(c => c.name === "yyuid" && String(c.value).trim() !== "")) {
    console.error("Cookie 配置中缺少 yyuid，未发起登录。请填入完整的虎牙 Cookie。");
    process.exit(2);
}

function getCookieValue(name) {
    const item = config.cookies.find(c => c.name === name);
    return item ? String(item.value).trim() : "";
}

const SELF_YYUID = getCookieValue("yyuid");

function cleanText(value, maxLength) {
    return String(value == null ? "" : value)
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
}

function buildWelcome(msg) {
    const level = Number(msg.nl) || 0;
    const nickname = cleanText(msg.nn, 20) || "用户" + String(msg.uid || "").slice(-4);
    const nobleName = cleanText(msg.nl_name, 20) || "等级" + level;
    return "欢迎 " + nickname + " " + nobleName + " 进入直播间！";
}

function getWelcomeBlacklistHit(msg) {
    // 贵族资格只看 nl 等级；昵称黑名单独立生效，由 WELCOME_BLACKLIST 配置。
    // nl_name 不参与判断，也不因为等级高就绕过昵称黑名单。
    const rawNickname = String(msg.nn == null ? "" : msg.nn).trim();
    const nickname = rawNickname.toLowerCase();
    for (const word of WELCOME_BLACKLIST) {
        if (nickname.includes(word.toLowerCase())) {
            return "昵称=" + cleanText(rawNickname, 20) + " 命中=" + cleanText(word, 20);
        }
    }
    return "";
}

function formatMoney(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return (Math.round(n * 100) / 100).toFixed(2).replace(/\.?0+$/, "");
}

function buildGiftThanks(msg) {
    const nickname = cleanText(msg.nn, 20) || "用户" + String(msg.uid || "").slice(-4);
    const giftName = cleanText(msg.gift_name, 20) || "礼物";
    const count = positiveInt(msg.gfcnt, 1);
    return "感谢 " + nickname + " 赠送 " + giftName + " ×" + count + "！";
}

console.log("[欢迎机器人] 启动；房间:", ROOM_ID, "昵称:", config.nickname, "Cookie 条数:", config.cookies.length);
console.log("[欢迎机器人] 仅欢迎贵族等级 >= ", MIN_NOBLE_LEVEL, "（默认 4 = 公爵及以上）");
console.log("[欢迎机器人] 礼物感谢阈值: price_total >= " + GIFT_THANK_MIN_TOTAL + " 元；不按礼物类型排除");
console.log("[欢迎机器人] 进场去重窗口(ms):", DEDUPE_WINDOW_MS, "礼物事件去重窗口(ms):", GIFT_DEDUPE_WINDOW_MS,
    "同用户同礼物感谢冷却(ms):", GIFT_THANK_COOLDOWN_MS,
    "最小发送间隔(ms):", MIN_SEND_INTERVAL_MS, "队列上限:", MAX_QUEUE);

const receive = new receiveClient("10002", ROOM_ID);
const sender = new sendClient("10002", ROOM_ID, config.nickname, config.cookies);

const stats = {
    enterEvents: 0,
    nobleEnter: 0,
    selfSkipped: 0,
    welcomeBlacklistSkipped: 0,
    welcomeQueued: 0,
    welcomeSubmitted: 0,
    duplicateSkipped: 0,
    giftEvents: 0,
    giftBelowThreshold: 0,
    giftDuplicateSkipped: 0,
    giftCooldownSkipped: 0,
    giftQueued: 0,
    giftSubmitted: 0,
    queued: 0,
    submitted: 0,
    notLoggedInSkipped: 0,
    giftNotLoggedInSkipped: 0,
    queueDropped: 0,
    sendErrors: 0
};

const queue = [];
const lastWelcomeByUid = new Map();
const lastGiftThanksByKey = new Map();
const lastGiftThankByUserGift = new Map();
let pumpTimer = null;
let lastSubmitAt = 0;
let shuttingDown = false;
let loginTimer = null;
let runTimer = null;

function logStats() {
    console.log("[欢迎机器人] 统计:", JSON.stringify(stats), "队列剩余:", queue.length);
}

function shutdown(exitCode) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
    }
    if (loginTimer) {
        clearTimeout(loginTimer);
        loginTimer = null;
    }
    if (runTimer) {
        clearTimeout(runTimer);
        runTimer = null;
    }
    logStats();
    try { receive.exit(); } catch (_) {}
    try { sender.exit(); } catch (_) {}
    setTimeout(() => process.exit(exitCode), 100);
}

function pumpQueue() {
    if (shuttingDown || pumpTimer || queue.length === 0) return;
    if (!sender.isLogin) return;

    const waitMs = Math.max(0, lastSubmitAt + MIN_SEND_INTERVAL_MS - Date.now());
    pumpTimer = setTimeout(() => {
        pumpTimer = null;
        if (shuttingDown || queue.length === 0) return;
        if (!sender.isLogin) return;

        const item = queue.shift();
        const kindLabel = item.kind === "gift" ? "礼物感谢" : "欢迎";
        try {
            sender.sendMsg(item.text);
            lastSubmitAt = Date.now();
            stats.submitted += 1;
            if (item.kind === "gift") stats.giftSubmitted += 1;
            else stats.welcomeSubmitted += 1;
            console.log("[欢迎机器人] 已提交" + kindLabel + "弹幕(" + stats.submitted + "):", item.text,
                "| " + item.detail,
                "| 实际显示以直播间客户端为准");
        } catch (e) {
            stats.sendErrors += 1;
            console.error("[欢迎机器人] 提交" + kindLabel + "弹幕失败:", item.text, e && e.message ? e.message : e);
        }
        pumpQueue();
    }, waitMs);
}

function pruneDedupe(now) {
    if (lastWelcomeByUid.size < 1000) return;
    for (const [uid, at] of lastWelcomeByUid) {
        if (now - at >= DEDUPE_WINDOW_MS) lastWelcomeByUid.delete(uid);
    }
}

function pruneGiftDedupe(now) {
    if (lastGiftThanksByKey.size < 1000) return;
    for (const [key, at] of lastGiftThanksByKey) {
        if (now - at >= GIFT_DEDUPE_WINDOW_MS) lastGiftThanksByKey.delete(key);
    }
}

function pruneGiftCooldown(now) {
    if (lastGiftThankByUserGift.size < 1000) return;
    for (const [key, at] of lastGiftThankByUserGift) {
        if (now - at >= GIFT_THANK_COOLDOWN_MS) lastGiftThankByUserGift.delete(key);
    }
}

function handleEnter(msg) {
    stats.enterEvents += 1;

    const level = Number(msg.nl) || 0;
    if (level < MIN_NOBLE_LEVEL) return;
    stats.nobleEnter += 1;

    const blacklistHit = getWelcomeBlacklistHit(msg);
    if (blacklistHit) {
        stats.welcomeBlacklistSkipped += 1;
        console.log("[欢迎机器人] 欢迎黑名单跳过:", blacklistHit, "uid=" + msg.uid);
        return;
    }

    if (SKIP_SELF && SELF_YYUID && String(msg.uid == null ? "" : msg.uid) === SELF_YYUID) {
        stats.selfSkipped += 1;
        return;
    }

    if (!sender.isLogin) {
        stats.notLoggedInSkipped += 1;
        console.log("[欢迎机器人] 发送端尚未登录，跳过进场:", cleanText(msg.nn, 20), "uid=" + msg.uid);
        return;
    }

    const uidKey = String(msg.uid == null ? "" : msg.uid) || "nick:" + cleanText(msg.nn, 40);
    const now = Date.now();
    const lastAt = lastWelcomeByUid.get(uidKey);
    if (lastAt != null && now - lastAt < DEDUPE_WINDOW_MS) {
        stats.duplicateSkipped += 1;
        console.log("[欢迎机器人] 去重跳过:", cleanText(msg.nn, 20), "uid=" + msg.uid);
        return;
    }

    const text = buildWelcome(msg);
    if (queue.length >= MAX_QUEUE) {
        stats.queueDropped += 1;
        console.log("[欢迎机器人] 队列已满，丢弃:", text, "uid=" + msg.uid);
        return;
    }

    queue.push({
        kind: "welcome",
        text,
        detail: "uid=" + msg.uid + " level=" + level,
        uid: msg.uid,
        level,
        nickname: cleanText(msg.nn, 20)
    });
    lastWelcomeByUid.set(uidKey, now);
    stats.queued += 1;
    stats.welcomeQueued += 1;
    pruneDedupe(now);
    console.log("[欢迎机器人] 贵族进场入队:", cleanText(msg.nn, 20), "等级:", level,
        "名称:", cleanText(msg.nl_name, 20), "uid=" + msg.uid);
    pumpQueue();
}

function handleGift(msg) {
    stats.giftEvents += 1;

    const total = Math.round((Number(msg.price_total) || 0) * 100) / 100;
    if (DEBUG_GIFTS) {
        console.log("[欢迎机器人] 收到礼物事件:", cleanText(msg.nn, 20), "uid=" + msg.uid,
            "gift=" + cleanText(msg.gift_name, 20) + "(gfid=" + msg.gfid + ")",
            "count=" + msg.gfcnt, "price_total=" + formatMoney(total), "id=" + msg.id);
    }
    if (!Number.isFinite(total) || total < GIFT_THANK_MIN_TOTAL) {
        stats.giftBelowThreshold += 1;
        return;
    }

    if (!sender.isLogin) {
        stats.giftNotLoggedInSkipped += 1;
        console.log("[欢迎机器人] 发送端尚未登录，跳过礼物感谢:", cleanText(msg.nn, 20), "uid=" + msg.uid);
        return;
    }

    const giftKey = String(msg.id || "") || [msg.uid, msg.gfid, msg.gfcnt, total].join("|");
    const now = Date.now();
    const lastAt = lastGiftThanksByKey.get(giftKey);
    if (lastAt != null && now - lastAt < GIFT_DEDUPE_WINDOW_MS) {
        stats.giftDuplicateSkipped += 1;
        return;
    }

    // 同一个用户送同一种礼物时，连击数量变化会产生新的事件 id。
    // 按用户 + 礼物做冷却，避免超过 66 元后每一条连击消息都触发感谢。
    const cooldownKey = String(msg.uid == null ? "" : msg.uid) + "|" + String(msg.gfid == null ? "" : msg.gfid);
    const cooldownAt = lastGiftThankByUserGift.get(cooldownKey);
    if (cooldownAt != null && now - cooldownAt < GIFT_THANK_COOLDOWN_MS) {
        stats.giftCooldownSkipped += 1;
        return;
    }

    const text = buildGiftThanks(msg);
    if (queue.length >= MAX_QUEUE) {
        stats.queueDropped += 1;
        console.log("[欢迎机器人] 队列已满，丢弃礼物感谢:", text, "uid=" + msg.uid);
        return;
    }

    const giftName = cleanText(msg.gift_name, 20) || "礼物";
    const count = positiveInt(msg.gfcnt, 1);
    queue.push({
        kind: "gift",
        text,
        detail: "uid=" + msg.uid + " gift=" + giftName + " x" + count + " total=" + formatMoney(total),
        uid: msg.uid
    });
    lastGiftThanksByKey.set(giftKey, now);
    lastGiftThankByUserGift.set(cooldownKey, now);
    stats.giftQueued += 1;
    stats.queued += 1;
    pruneGiftDedupe(now);
    pruneGiftCooldown(now);
    console.log("[欢迎机器人] 礼物感谢入队:", text, "| uid=" + msg.uid,
        "gift=" + giftName, "count=" + count, "total=" + formatMoney(total));
    pumpQueue();
}

receive.on("message", msg => {
    if (!msg) return;
    if (msg.type === "enter") {
        handleEnter(msg);
    } else if (msg.type === "dgb") {
        handleGift(msg);
    }
});

receive.on("close", () => {
    if (shuttingDown) return;
    console.error("[接收端] 连接已关闭，停止欢迎/礼物感谢");
    shutdown(1);
});

receive.on("error", err => {
    console.error("[接收端] 错误:", err && err.message ? err.message : err);
});

sender.on("loginSuccess", () => {
    if (shuttingDown) return;
    if (loginTimer) {
        clearTimeout(loginTimer);
        loginTimer = null;
    }
    console.log("[发送端] 登录成功，开始监听贵族进场和礼物感谢");
    pumpQueue();
});

sender.on("loginFail", () => {
    console.error("[发送端] 登录失败，请检查 Cookie 完整性/有效性或协议兼容性");
    shutdown(1);
});

sender.on("close", () => {
    if (shuttingDown) return;
    console.error("[发送端] 连接已关闭，停止欢迎/礼物感谢");
    shutdown(1);
});

sender.on("error", err => {
    console.error("[发送端] 错误:", err && err.message ? err.message : err);
});

loginTimer = setTimeout(() => {
    if (sender.isLogin || shuttingDown) return;
    console.error("[发送端] 登录超时(" + LOGIN_TIMEOUT_MS + "ms)，停止");
    shutdown(1);
}, LOGIN_TIMEOUT_MS);

if (RUN_SECONDS > 0) {
    runTimer = setTimeout(() => {
        console.log("[欢迎机器人] 已运行 " + RUN_SECONDS + " 秒，自动停止");
        shutdown(0);
    }, RUN_SECONDS * 1000);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
