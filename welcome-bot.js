// 贵族欢迎 + 高价值礼物感谢入口：进场只欢迎公爵及以上贵族（默认 nl >= 4），
// 送礼按本次礼物总价值 >= 66 元感谢；同一用户同一礼物默认 15 秒内最多感谢一次；
// 连击按同用户同礼物合并，静默 5 秒后按最终数量感谢一次；不按礼物类型排除。
// 用法：node welcome-bot.js [房间号]
// 可选环境变量：
//   HUYA_COOKIES / HUYA_NICKNAME / HUYA_ROOM_ID
//   WELCOME_MIN_NOBLE_LEVEL  欢迎的最低贵族等级，默认 4（公爵及以上）
//   WELCOME_DEDUPE_WINDOW_MS  同一 UID 去重窗口，默认 300000（5 分钟）
//   WELCOME_MIN_SEND_INTERVAL_MS  两条弹幕最小间隔，默认 3000 毫秒
//   WELCOME_MAX_QUEUE  等待队列上限，默认 20
//   GIFT_THANK_ENABLED 礼物感谢开关，默认 1；设为 0 只欢迎进场、不感谢礼物
//   GIFT_THANK_MIN_TOTAL  礼物感谢的最低总价值（元），默认 66；按 price_total 计算，包含等于
//   GIFT_DEDUPE_WINDOW_MS  同一礼物事件去重窗口，默认 5000 毫秒
//   GIFT_THANK_COOLDOWN_MS  同一用户同一礼物的感谢冷却，默认 15000 毫秒；只防连击刷屏，超过冷却的独立送礼会再感谢
//   GIFT_COMBO_WINDOW_MS  同一用户同一礼物合并感谢的静默窗口，默认 5000 毫秒；连击结束后按最终数量感谢一次
//   WELCOME_RUN_SECONDS  运行多少秒后自动退出；默认 0 表示一直运行
//   WELCOME_SKIP_SELF  设为 1 时跳过机器人账号自己的进场；默认 0，方便用同一账号测试
//   WELCOME_DEBUG_GIFTS  设为 1 时打印每条收到的礼物事件，方便排查为什么没触发感谢
//   WELCOME_BLACKLIST  欢迎黑名单，逗号分隔；昵称包含任一关键词就跳过；默认：爵,贵族,九戒,退网,对味
// 欢迎黑名单由 WELCOME_BLACKLIST 控制；nl_name 只用于显示，不参与过滤。
// 判定与去重逻辑在 lib/gate.js（可单测），本文件只负责连线和发送。
const { loadConfig } = require("./cookie-check");
const receiveClient = require("./client/receiveClient");
const sendClient = require("./client/sendClient");
const { WelcomeGate, cleanText, formatMoney, positiveInt, nonNegativeInt, nonNegativeNumber, giftThankEnabled } = require("./lib/gate");

const ROOM_ID = process.argv[2] || process.env.HUYA_ROOM_ID || "19021165";

function parseBlacklist(value) {
    // 未设置时使用原来的默认关键词；显式设为空字符串表示禁用欢迎黑名单。
    if (value === undefined) return ["爵", "贵族", "九戒", "退网", "对味"];
    return Array.from(new Set(String(value).split(/[,，\n]+/).map(word => word.trim()).filter(Boolean)));
}

const DEDUPE_WINDOW_MS = positiveInt(process.env.WELCOME_DEDUPE_WINDOW_MS, 5 * 60 * 1000);
const MIN_NOBLE_LEVEL = positiveInt(process.env.WELCOME_MIN_NOBLE_LEVEL, 4);
const MIN_SEND_INTERVAL_MS = positiveInt(process.env.WELCOME_MIN_SEND_INTERVAL_MS, 3000);
const MAX_QUEUE = positiveInt(process.env.WELCOME_MAX_QUEUE, 20);
const GIFT_THANK_ENABLED = giftThankEnabled(process.env.GIFT_THANK_ENABLED); // 默认开启，设 0 关闭礼物感谢
const GIFT_THANK_MIN_TOTAL = nonNegativeNumber(process.env.GIFT_THANK_MIN_TOTAL, 66);
const GIFT_DEDUPE_WINDOW_MS = positiveInt(process.env.GIFT_DEDUPE_WINDOW_MS, 5000);
// 冷却允许写 0 表示关闭：显式 0 不再被回退成默认值。
const GIFT_THANK_COOLDOWN_MS = nonNegativeInt(process.env.GIFT_THANK_COOLDOWN_MS, 15000);
const GIFT_COMBO_WINDOW_MS = positiveInt(process.env.GIFT_COMBO_WINDOW_MS, 5000);
const LOGIN_TIMEOUT_MS = positiveInt(process.env.WELCOME_LOGIN_TIMEOUT_MS, 30000);
const RUN_SECONDS = positiveInt(process.env.WELCOME_RUN_SECONDS, 0);
const SKIP_SELF = process.env.WELCOME_SKIP_SELF === "1";
const DEBUG_GIFTS = process.env.WELCOME_DEBUG_GIFTS === "1";
const WELCOME_BLACKLIST = parseBlacklist(process.env.WELCOME_BLACKLIST);

let config;
try {
    config = loadConfig(process.env, undefined, "机器人");
} catch (err) {
    console.error('[欢迎机器人] Cookie 配置错误: ' + err.message);
    process.exit(2);
}

function getCookieValue(name) {
    const item = config.cookies.find(c => c.name === name);
    return item ? String(item.value).trim() : "";
}

const SELF_YYUID = getCookieValue("yyuid");

console.log("[欢迎机器人] 启动；房间:", ROOM_ID, "昵称:", config.nickname, "Cookie 条数:", config.cookies.length);
console.log("[欢迎机器人] 仅欢迎贵族等级 >= ", MIN_NOBLE_LEVEL, "（默认 4 = 公爵及以上）");
console.log("[欢迎机器人] 礼物感谢:", GIFT_THANK_ENABLED ? "开启" : "关闭", GIFT_THANK_ENABLED ? "阈值: price_total >= " + GIFT_THANK_MIN_TOTAL + " 元" : "关闭时仍正常欢迎进场");
console.log("[欢迎机器人] 进场去重窗口(ms):", DEDUPE_WINDOW_MS, "礼物事件去重窗口(ms):", GIFT_DEDUPE_WINDOW_MS,
    "同用户同礼物感谢冷却(ms):", GIFT_THANK_COOLDOWN_MS, "连击合并窗口(ms):", GIFT_COMBO_WINDOW_MS,
    "最小发送间隔(ms):", MIN_SEND_INTERVAL_MS, "队列上限:", MAX_QUEUE);

const receive = new receiveClient("10002", ROOM_ID);
const sender = new sendClient("10002", ROOM_ID, config.nickname, config.cookies);

let pumpTimer = null;
let lastSubmitAt = 0;
let shuttingDown = false;
let loginTimer = null;
let runTimer = null;

const gate = new WelcomeGate({
    dedupeWindowMs: DEDUPE_WINDOW_MS,
    giftDedupeWindowMs: GIFT_DEDUPE_WINDOW_MS,
    giftThankCooldownMs: GIFT_THANK_COOLDOWN_MS,
    giftComboWindowMs: GIFT_COMBO_WINDOW_MS,
    giftThankMinTotal: GIFT_THANK_MIN_TOTAL,
    minNobleLevel: MIN_NOBLE_LEVEL,
    maxQueue: MAX_QUEUE,
    blacklist: WELCOME_BLACKLIST,
    skipSelf: SKIP_SELF,
    selfUid: SELF_YYUID,
    debug: DEBUG_GIFTS,
    isSenderReady: () => sender.isLogin === true,
    onQueue: () => pumpQueue(),
    onGiftSettled: handleGiftSettled
});

const stats = gate.stats;
const queue = gate.queue;
stats.welcomeSubmitted = 0;
stats.giftSubmitted = 0;
stats.submitted = 0;
stats.sendErrors = 0;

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
    gate.clearGiftCombos();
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
            if (!sender.sendMsg(item.text)) {
                stats.sendErrors += 1;
                console.error("[欢迎机器人] 连接未就绪，未提交" + kindLabel + ":", item.detail);
                pumpQueue();
                return;
            }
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

function handleEnter(msg) {
    const res = gate.handleEnter(msg);
    if (!res) return;
    if (res.action === "blacklist") {
        console.log("[欢迎机器人] 欢迎黑名单跳过:", res.detail, "uid=" + res.uid);
    } else if (res.action === "notLoggedIn") {
        console.log("[欢迎机器人] 发送端尚未登录，跳过进场:", cleanText(msg.nn, 20), "uid=" + msg.uid);
    } else if (res.action === "duplicate") {
        console.log("[欢迎机器人] 去重跳过:", cleanText(msg.nn, 20), "uid=" + msg.uid);
    } else if (res.action === "welcomeQueued") {
        console.log("[欢迎机器人] 贵族进场入队:", cleanText(msg.nn, 20), "等级:", res.item.level,
            "名称:", cleanText(msg.nl_name, 20), "uid=" + msg.uid);
    } else if (res.action === "queueFull") {
        console.log("[欢迎机器人] 队列已满，丢弃欢迎:", cleanText(msg.nn, 20), "uid=" + msg.uid);
    }
}

function handleGift(msg) {
    if (!GIFT_THANK_ENABLED) {
        stats.giftEvents += 1;
        stats.giftDisabledSkipped = (stats.giftDisabledSkipped || 0) + 1;
        if (DEBUG_GIFTS) console.log("[礼物感谢] 开关关闭，跳过礼物感谢 uid=" + msg.uid + " gift=" + msg.gift_name);
        return;
    }
    // 连击期间不逐条打印：虎牙长按连送一次能推送几百条事件，
    // 每条都打会把日志刷爆。真正的信息量在 settleGiftCombo 的结算汇总里。
    // WELCOME_DEBUG_GIFTS=1 时才保留逐条明细，用于排查“为什么没触发”。
    const res = gate.handleGift(msg);
    if (!res) return;
    if (res.action === "combo") {
        if (DEBUG_GIFTS) {
            console.log("[欢迎机器人] 连击累积:", cleanText(msg.nn, 20),
                "gift=" + cleanText(msg.gift_name, 20), "累计 ×" + res.count,
                "金额=" + formatMoney(res.amount));
        }
    }
}

function handleGiftSettled(res) {
    if (res.action === "notLoggedIn") {
        logGiftSummary("仅记录", res.summary, "发送端未登录，跳过礼物感谢");
    } else if (res.action === "queueFull") {
        logGiftSummary("丢弃", res.summary, "队列已满");
    } else if (res.action === "duplicate") {
        logGiftSummary("去重跳过", res.summary);
    } else if (res.action === "cooldown") {
        logGiftSummary("冷却跳过", res.summary);
    } else if (res.action === "belowThreshold") {
        if (DEBUG_GIFTS) logGiftSummary("未达门槛", res.summary);
    } else if (res.action === "giftQueued") {
        logGiftSummary("入队", res.summary);
    }
}

// 一条连击结算只打一行：合并了多少条事件、最终数量和金额都在这里。
function logGiftSummary(label, summary, reason) {
    if (!summary) return;
    const parts = [
        "[欢迎机器人] 连击结算(" + label + "):",
        summary.nickname || ("uid=" + summary.uid),
        summary.giftName || "礼物",
        "×" + summary.count,
        "合计 " + formatMoney(summary.amount) + " 元",
        "合并 " + summary.merged + " 条事件"
    ];
    if (reason) parts.push("| " + reason);
    console.log(parts.join(" "));
}

receive.on("message", msg => {
    if (!msg) return;
    if (msg.type === "enter") {
        handleEnter(msg);
    } else if (msg.type === "dgb") {
        handleGift(msg);
    }
});

receive.on("close", reason => {
    if (shuttingDown) return;
    console.error(reason?.code
        ? `[接收端] 启动失败 [${reason.code}] ${reason.message}`
        : "[接收端] 连接已关闭，停止欢迎/礼物感谢");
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

sender.on("close", reason => {
    if (shuttingDown) return;
    console.error(reason?.code
        ? `[发送端] 启动失败 [${reason.code}] ${reason.message}`
        : "[发送端] 连接已关闭，停止欢迎/礼物感谢");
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
