// 贵族欢迎 + 高价值礼物感谢入口：进场只欢迎公爵及以上贵族（默认 nl >= 4），
// 守护开通、续费、升级直接入队，普通礼物静默 5 秒后按结算金额 >= 52 元感谢。有效连击按虎牙序列跟踪，
// 首次感谢用“赠送”，同序列续送用“累计赠送”；无序列才使用支付单和冷却兜底。
// 用法：node welcome-bot.js [房间号]
// 常用配置见 .env.example。只感谢普通礼物和守护变更，贵族仅用于进场欢迎。
const { loadConfig } = require("./cookie-check");
const receiveClient = require("./client/receiveClient");
const sendClient = require("./client/sendClient");
const { WelcomeGate, cleanText, formatMoney, positiveInt, nonNegativeInt, nonNegativeNumber, giftThankEnabled } = require("./lib/gate");
const { createDailySummary, isDailySummaryEnabled } = require("./lib/daily-summary");
const { sendTelegram } = require("./notify");

const ROOM_ID = process.argv[2] || process.env.HUYA_ROOM_ID || "19021165";

function parseBlacklist(value) {
    // 未设置时使用原来的默认关键词；显式设为空字符串表示禁用欢迎黑名单。
    if (value === undefined) return ["爵", "贵族", "九戒", "退网", "对味"];
    return Array.from(new Set(String(value).split(/[,，\n]+/).map(word => word.trim()).filter(Boolean)));
}

const DEDUPE_WINDOW_MS = positiveInt(process.env.WELCOME_DEDUPE_WINDOW_MS, 10 * 1000);
const MIN_NOBLE_LEVEL = positiveInt(process.env.WELCOME_MIN_NOBLE_LEVEL, 4);
const MIN_SEND_INTERVAL_MS = positiveInt(process.env.WELCOME_MIN_SEND_INTERVAL_MS, 3000);
const MAX_QUEUE = positiveInt(process.env.WELCOME_MAX_QUEUE, 20);
const GIFT_THANK_ENABLED = giftThankEnabled(process.env.GIFT_THANK_ENABLED); // 默认开启，设 0 关闭礼物感谢
const GIFT_THANK_MIN_TOTAL = nonNegativeNumber(process.env.GIFT_THANK_MIN_TOTAL, 52);
const GIFT_DEDUPE_WINDOW_MS = positiveInt(process.env.GIFT_DEDUPE_WINDOW_MS, 5000);
// 冷却允许写 0 表示关闭：显式 0 不再被回退成默认值。
const GIFT_THANK_COOLDOWN_MS = nonNegativeInt(process.env.GIFT_THANK_COOLDOWN_MS, 15000);
const GIFT_COMBO_WINDOW_MS = positiveInt(process.env.GIFT_COMBO_WINDOW_MS, 5000);
const LOGIN_TIMEOUT_MS = positiveInt(process.env.WELCOME_LOGIN_TIMEOUT_MS, 30000);
const RUN_SECONDS = positiveInt(process.env.WELCOME_RUN_SECONDS, 0);
const DAILY_SUMMARY_ENABLED = isDailySummaryEnabled(process.env.DAILY_SUMMARY_ENABLED);
const SKIP_SELF = process.env.WELCOME_SKIP_SELF === "1";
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
console.log("[欢迎机器人] 礼物感谢:", GIFT_THANK_ENABLED ? "开启" : "关闭", GIFT_THANK_ENABLED ? "普通礼物 >= " + GIFT_THANK_MIN_TOTAL + " 元，守护直接感谢" : "关闭时仍正常欢迎进场");
console.log("[欢迎机器人] 进场去重窗口(ms):", DEDUPE_WINDOW_MS, "礼物事件去重窗口(ms):", GIFT_DEDUPE_WINDOW_MS,
    "无序列礼物兜底冷却(ms):", GIFT_THANK_COOLDOWN_MS, "连击合并窗口(ms):", GIFT_COMBO_WINDOW_MS,
    "最小发送间隔(ms):", MIN_SEND_INTERVAL_MS, "队列上限:", MAX_QUEUE);

console.log("[欢迎机器人] 每日 Telegram 总结:", DAILY_SUMMARY_ENABLED ? "开启（本地时区每日 00:05）" : "关闭");

const receive = new receiveClient("huya", ROOM_ID);
const sender = new sendClient("huya", ROOM_ID, config.nickname, config.cookies);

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
    isSenderReady: () => sender.isLogin === true,
    onQueue: () => pumpQueue(),
    onGiftSettled: handleGiftSettled
});

const stats = gate.stats;
const queue = gate.queue;
stats.welcomeSubmitted = 0;
stats.giftSubmitted = 0;
stats.guardSubmitted = 0;
stats.submitted = 0;
stats.sendErrors = 0;

const dailySummary = DAILY_SUMMARY_ENABLED ? createDailySummary({
    roomId: ROOM_ID,
    notify: sendTelegram,
    log: console
}) : null;
dailySummary?.start();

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
    dailySummary?.stop();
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
        const kindLabel = item.kind === "guard" ? "守护感谢" : item.kind === "gift" ? "礼物感谢" : "欢迎";
        try {
            if (!sender.sendMsg(item.text)) {
                stats.sendErrors += 1;
                console.error("[欢迎机器人] 连接未就绪，未提交" + kindLabel + ":", item.detail);
                pumpQueue();
                return;
            }
            lastSubmitAt = Date.now();
            stats.submitted += 1;
            if (item.kind === "gift") { stats.giftSubmitted += 1; dailySummary?.record("thanks"); }
            else if (item.kind === "guard") { stats.guardSubmitted += 1; dailySummary?.record("thanks"); }
            else { stats.welcomeSubmitted += 1; dailySummary?.record("welcome"); }
            console.log("[欢迎机器人] 弹幕已提交(" + stats.submitted + "):", item.text, "| " + item.detail);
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
        return;
    }
    gate.handleGift(msg);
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
    } else if (msg.type === "guardOpen" && GIFT_THANK_ENABLED) {
        const result = gate.handleGuardOpen(msg);
        if (result.action === "notLoggedIn" || result.action === "queueFull") {
            console.log("[欢迎机器人] 守护" + msg.action + "未入队:", result.action);
        }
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
