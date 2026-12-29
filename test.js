// 原版 test.js 备份为 test.original.js；本文件仅为只接收测试，不含发送/送礼逻辑。
const receiveClient = require("./client/receiveClient");

const ROOM_ID = process.argv[2] || "19021165";

console.log("正在连接虎牙直播间:", ROOM_ID);
console.log("开始时间:", new Date().toISOString());

const receive = new receiveClient("10002", ROOM_ID);

let stats = { total: 0, byType: {}, enterNoble: 0, enterNonNoble: 0 };

receive.on("message", msg => {
    stats.total += 1;
    stats.byType[msg.type] = (stats.byType[msg.type] || 0) + 1;

    if (msg.type === "enter") {
        const level = Number(msg.nl) || 0;
        if (level >= 1) {
            stats.enterNoble += 1;
            console.log("检测到贵族进场！");
            console.log("昵称:", msg.nn);
            console.log("贵族等级:", msg.nl);
            console.log("贵族名称:", msg.nl_name);
            console.log("UID:", msg.uid);
            console.log("----------------------");
        } else {
            stats.enterNonNoble += 1;
        }
    } else {
        console.log("[收到直播间消息]", JSON.stringify(msg));
    }
});

receive.on("close", () => {
    console.log("[接收端] 连接已关闭");
});

receive.on("error", err => {
    console.error("[接收端] 错误:", err);
});

const RUN_SECONDS = Number(process.env.RUN_SECONDS || 45);
setTimeout(() => {
    console.log("[测试结束] 统计:", JSON.stringify(stats));
    receive.exit();
    process.exit(0);
}, RUN_SECONDS * 1000);

process.on("SIGINT", () => {
    console.log("正在退出...");
    receive.exit();
    process.exit(0);
});
