// 检查发送端登录，不发送弹幕或礼物。用法：node cookie-check.js
// 退出码：0=通过；2=配置错误；3=临时失败；4=服务端明确拒绝。
const fs = require("fs");
const path = require("path");

const EXIT = Object.freeze({ OK: 0, CONFIG: 2, TEMPORARY: 3, REJECTED: 4 });
const COOKIE_FILE = path.join(__dirname, "huya-cookie.local.json");

function getCheckTimeout(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.min(2147473647, Math.max(1000, Math.floor(n))) : 30000;
}

function normalizeCookies(cookies) {
    if (typeof cookies === "string") {
        return cookies.split(";").map(part => {
            const idx = part.indexOf("=");
            if (idx <= 0) return null;
            return { name: part.slice(0, idx).trim(), value: part.slice(idx + 1).trim() };
        }).filter(c => c && c.name);
    }
    if (Array.isArray(cookies)) return cookies.filter(c => c && typeof c.name === "string" && c.name && typeof c.value === "string");
    return [];
}

function loadConfig(env = process.env, files = fs, defaultNickname = "测试账号") {
    const fromEnv = Boolean(env.HUYA_COOKIES);
    let raw = {};
    if (!fromEnv) {
        let text;
        try {
            text = files.readFileSync(COOKIE_FILE, "utf8");
        } catch (err) {
            throw new Error(err.code === "ENOENT"
                ? "未设置 HUYA_COOKIES，且未找到本地 Cookie 文件。"
                : "无法读取本地 Cookie 文件，请检查权限及文件配置。");
        }
        try {
            raw = JSON.parse(text.replace(/^\uFEFF/, ""));
        } catch (_) {
            // JSON 解析错误可能包含 Cookie 原文，不输出异常详情。
            throw new Error("本地 Cookie 文件不是有效的 JSON。");
        }
    }
    const cookies = normalizeCookies(fromEnv ? env.HUYA_COOKIES : Array.isArray(raw) ? raw : raw && raw.cookies);
    // 客户端使用第一个 yyuid，并按十进制整数发送。
    const uid = cookies.find(c => c.name === "yyuid");
    if (!uid || !/^\d+$/.test(uid.value.trim()) || !/[1-9]/.test(uid.value)) {
        throw new Error("Cookie 配置中缺少有效的 yyuid，未发起登录。");
    }
    return {
        cookies,
        nickname: env.HUYA_NICKNAME || (raw && raw.nickname) || defaultNickname,
        roomId: env.HUYA_ROOM_ID || "19021165",
        source: fromEnv ? "env" : "file"
    };
}

function probeCookie(config, timeoutMs, createSender = (...args) => new (require("./client/sendClient"))(...args)) {
    return new Promise(resolve => {
        let sender;
        let finished = false;
        const timer = setTimeout(() => finish(EXIT.TEMPORARY, "登录校验超时，无法确认 Cookie 是否有效。"), timeoutMs);
        function finish(code, message) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            try { if (sender) sender.exit(); } catch (_) {}
            resolve({ code, message });
        }

        try {
            sender = createSender("10002", config.roomId, config.nickname, config.cookies);
            sender.once("loginSuccess", () => finish(EXIT.OK, "登录成功：发送端登录校验通过。"));
            // 客户端仅在解码出非零 VerifyCookieRsp.iValidate 后发出 loginFail。
            sender.once("loginFail", () => finish(EXIT.REJECTED, "虎牙服务端明确拒绝了 Cookie 登录校验。"));
            sender.once("close", reason => finish(EXIT.TEMPORARY, reason?.code
                ? `发送端启动失败 [${reason.code}] ${reason.message}，无法确认 Cookie 是否有效。`
                : "连接在登录结果返回前关闭，无法确认 Cookie 是否有效。"));
            sender.on("error", () => finish(EXIT.TEMPORARY, "连接或协议处理失败，无法确认 Cookie 是否有效。"));
        } catch (_) {
            finish(EXIT.TEMPORARY, "发送端初始化失败，无法确认 Cookie 是否有效。");
        }
    });
}

async function main() {
    let config;
    try {
        config = loadConfig();
    } catch (err) {
        console.error("[cookie-check] 配置错误: " + err.message);
        process.exitCode = EXIT.CONFIG;
        return;
    }
    console.log("[cookie-check] Cookie 来源:", config.source, "条数:", config.cookies.length);
    const { code, message } = await probeCookie(config, getCheckTimeout(process.env.COOKIE_CHECK_TIMEOUT_MS));
    (code === EXIT.OK ? console.log : console.error)("[cookie-check] " + message);
    // SDK 的关闭握手及房间查询可能仍有句柄，给日志短暂刷新时间后结束子进程。
    setTimeout(() => process.exit(code), 150);
}

if (require.main === module) main();
module.exports = { EXIT, getCheckTimeout, loadConfig, probeCookie };
