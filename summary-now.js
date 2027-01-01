const { createDailySummary } = require("./lib/daily-summary");
const { sendTelegram } = require("./notify");

function parseRoomId(args, env) {
    const index = args.indexOf("--room");
    if (index >= 0) return String(args[index + 1] || "").trim();
    return String(env.HUYA_ROOM_ID || "19021165").trim();
}

async function main(args = process.argv.slice(2), env = process.env) {
    const roomId = parseRoomId(args, env);
    if (!/^\d{1,20}$/.test(roomId)) throw new Error("房间号必须为数字；用法：node summary-now.js [--room 房间号]");
    if (env.DAILY_SUMMARY_ENABLED !== "1") {
        throw new Error("日报功能当前关闭；请先在 .env 设置 DAILY_SUMMARY_ENABLED=1（或容器环境变量），再测试。");
    }
    const summary = createDailySummary({ roomId, notify: sendTelegram, log: console });
    const result = await summary.sendNow();
    if (result.ok) console.log(`[summary-test] 房间 ${roomId} ${result.entry.day} 测试日报已发送（欢迎 ${result.entry.welcome}，感谢 ${result.entry.thanks}）`);
    else throw new Error(`[summary-test] Telegram 日报测试发送失败: ${result.error}`);
}

if (require.main === module) {
    main().catch(error => { console.error(error.message || error); process.exitCode = 1; });
}

module.exports = { main, parseRoomId };
