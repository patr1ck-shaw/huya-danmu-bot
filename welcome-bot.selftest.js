// 无网络自测：用假的 receive/send 客户端驱动 welcome-bot.js，验证贵族等级门槛、异常称号/昵称黑名单、礼物感谢阈值、事件去重、同用户同礼物冷却和忽略小额礼物。
// 运行：node welcome-bot.selftest.js
const path = require("path");
const { EventEmitter } = require("events");

const receivePath = require.resolve("./client/receiveClient");
const sendPath = require.resolve("./client/sendClient");

let receive;
let sender;
const sent = [];

class FakeReceive extends EventEmitter {
    constructor() {
        super();
        receive = this;
    }
    exit() {}
}

class FakeSend extends EventEmitter {
    constructor() {
        super();
        this.isLogin = true;
        sender = this;
    }
    sendMsg(text) {
        sent.push(text);
    }
    exit() {}
}

require.cache[receivePath] = { id: receivePath, filename: receivePath, loaded: true, exports: FakeReceive };
require.cache[sendPath] = { id: sendPath, filename: sendPath, loaded: true, exports: FakeSend };

process.env.HUYA_COOKIES = "yyuid=1";
process.env.HUYA_NICKNAME = "selftest";
process.env.WELCOME_RUN_SECONDS = "0";
process.env.WELCOME_MIN_SEND_INTERVAL_MS = "1";
process.env.WELCOME_MAX_QUEUE = "20";
process.env.GIFT_DEDUPE_WINDOW_MS = "5000";
process.env.GIFT_THANK_COOLDOWN_MS = "60000";

require("./welcome-bot.js");

function event(id, uid, nn, gfid, gfcnt, giftName, price) {
    receive.emit("message", {
        type: "dgb",
        id,
        uid,
        nn,
        gfid,
        gfcnt,
        gift_name: giftName,
        price_big: price,
        price_total: price * gfcnt
    });
}

setTimeout(() => {
    // 贵族资格看 nl 数字；昵称黑名单独立检查，包含“爵”就跳过；nl_name 不参与。
    receive.emit("message", { type: "enter", uid: "201", nn: "B哥【贵族爵位】", nl: 5, nl_name: "君王" });
    receive.emit("message", { type: "enter", uid: "202", nn: "B哥-爵位-贵族", nl: 5, nl_name: "君王" });
    receive.emit("message", { type: "enter", uid: "203", nn: "爵位测试", nl: 4, nl_name: "公爵" });
    receive.emit("message", { type: "enter", uid: "204", nn: "贵族测试", nl: 4, nl_name: "公爵" });
    receive.emit("message", { type: "enter", uid: "205", nn: "爵", nl: 4, nl_name: "公爵" });
    receive.emit("message", { type: "enter", uid: "206", nn: "九戒", nl: 4, nl_name: "公爵" });
    receive.emit("message", { type: "enter", uid: "207", nn: "退网大佬", nl: 4, nl_name: "公爵" });
    // 即使 nl=6 是帝皇，昵称含爵也要跳过。
    receive.emit("message", { type: "enter", uid: "208", nn: "爵位大佬", nl: 6, nl_name: "帝皇" });
    // 昵称不含黑名单词、nl=6 帝皇：正常欢迎。
    receive.emit("message", {
        type: "enter",
        uid: "200",
        nn: "普通大佬",
        nl: 6,
        nl_name: "帝皇"
    });
    // 低于 66：忽略。
    event("small", "100", "小礼物", 4, 3, "虎粮", 0.1);
    // 正好 66：感谢一次。
    event("big", "101", "测试大哥", 999, 1, "测试礼物", 66);
    // 同一个事件 id 重复到达：去重。
    event("big", "101", "测试大哥", 999, 1, "测试礼物", 66);
    // 同用户同礼物、连击数量变化、新事件 id：冷却期内跳过。
    event("big-more", "101", "测试大哥", 999, 2, "测试礼物", 66);
    // 同用户不同礼物：不受该礼物冷却影响，应感谢。
    event("other", "101", "测试大哥", 1000, 1, "另一个礼物", 66);
    // 66.01：感谢。
    event("above", "102", "六十六点零一", 999, 1, "测试礼物", 66.01);
    // 小额组合到 66.1：按总价值感谢。
    event("combo", "103", "批量", 4, 661, "虎粮", 0.1);
}, 100);

setTimeout(() => {
    console.log("SENT_COUNT=" + sent.length);
    console.log("SENT=" + JSON.stringify(sent, null, 2));
    const ok = sent.length === 5
        && sent[0].includes("普通大佬")
        && sent[0].includes("帝皇")
        && !sent.some(text => text.includes("爵位大佬"))
        && !sent.some(text => text.includes("公爵大佬"))
        && !sent.some(text => text.includes("B哥【贵族爵位】"))
        && !sent.some(text => text.includes("B哥-爵位-贵族"))
        && !sent.some(text => text.includes("爵位测试"))
        && !sent.some(text => text.includes("贵族测试"))
        && !sent.some(text => text.includes("九戒"))
        && !sent.some(text => text.includes("退网大佬"))
        && !sent.some(text => text.includes("君王"))
        && sent[1].includes("测试大哥")
        && sent[1] === "感谢 测试大哥 赠送 测试礼物 ×1！"
        && !sent.some(text => text.includes("¥"))
        && sent[2].includes("另一个礼物")
        && sent[3].includes("六十六点零一")
        && sent[4].includes("批量")
        && sent[4].includes("×661");
    if (!ok) {
        console.error("SELFTEST FAIL");
        process.exit(1);
    }
    console.log("SELFTEST PASS");
    process.exit(0);
}, 600);
