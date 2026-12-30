const test = require('node:test');
const assert = require('node:assert/strict');
const { WelcomeGate } = require('../lib/gate');

// 手动时钟 + 手动定时器：完全确定性地验证连击合并与冷却。
function makeGate(overrides) {
    let now = 1_000_000;
    const timers = [];
    const queued = [];
    const settled = [];
    const gate = new WelcomeGate(Object.assign({
        giftComboWindowMs: 5000,
        giftThankCooldownMs: 15000,
        giftDedupeWindowMs: 100,
        giftThankMinTotal: 66,
        now: () => now,
        setTimer: (fn, ms) => {
            const timer = { fn, at: now + ms, fired: false };
            timers.push(timer);
            return timer;
        },
        onQueue: item => queued.push(item),
        onGiftSettled: result => settled.push(result),
        clearTimer: timer => {
            if (!timer.fired) timer.fired = true;
        }
    }, overrides));
    return {
        gate,
        queued,
        settled,
        advance(ms) {
            // 逐步推进时间：每到下一个定时器到期点就停下执行回调，
            // 这样回调里重排的定时器才会按新的 now 计算到期时间。
            const target = now + ms;
            for (;;) {
                const nextAt = timers
                    .filter(t => !t.fired)
                    .reduce((min, t) => (min == null || t.at < min ? t.at : min), null);
                if (nextAt == null || nextAt > target) break;
                now = nextAt;
                const due = timers.filter(t => !t.fired && t.at === nextAt);
                for (const t of due) {
                    t.fired = true;
                    t.fn();
                }
            }
            now = target;
        },
        get now() { return now; }
    };
}

function gift(overrides) {
    return Object.assign({
        type: 'dgb',
        id: 'evt-' + Math.random(),
        uid: '10086',
        nn: '测试大哥',
        gfid: 520,
        gfcnt: 1,
        gift_name: '荧光棒',
        price_big: 1,
        price_total: 1,
        pay_id: '',
        group_key: '',
        group_total: 0
    }, overrides);
}

test('无支付单的普通礼物也走合并窗口，静默后按真实数量感谢一次', () => {
    // 无 pay_id 的礼物（虎粮 / 热火这类免费礼物）同样会被连点刷屏，
    // 所以不立即入队，而是进 5s 静默窗口合并，结算时累加真实数量。
    const { gate, queued, advance } = makeGate();
    const res = gate.handleGift(gift({ gfcnt: 10, price_total: 100 }));
    assert.equal(res.action, 'combo');
    assert.equal(queued.length, 0, '静默窗口内不入队');

    advance(6000);
    assert.equal(queued.length, 1);
    assert.match(queued[0].text, /×10/);
});

test('无支付单连点：gfcnt 恒为 1 也累加数量，合并成 ×N', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0 });
    for (let i = 0; i < 5; i += 1) {
        assert.equal(gate.handleGift(gift({ id: 'click-' + i, gfcnt: 1, price_total: 0.1 })).action, 'combo');
        advance(200);
    }
    assert.equal(queued.length, 0, '连点期间不感谢');
    advance(6000);
    assert.equal(queued.length, 1, '停手后只感谢一次');
    assert.match(queued[0].text, /×5/, '数量应为 5 而不是 1');
});

test('无支付单连续送礼，间隔超过合并窗口则各自感谢', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0, giftThankCooldownMs: 0 });
    gate.handleGift(gift({ id: 'c1', gfcnt: 1, price_total: 1 }));
    advance(6000);
    gate.handleGift(gift({ id: 'c2', gfcnt: 1, price_total: 1 }));
    advance(6000);
    assert.equal(queued.length, 2);
    assert.match(queued[0].text, /×1/);
    assert.match(queued[1].text, /×1/);
});

test('阈值设 0 时 0 元礼物也放行', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0 });
    const res = gate.handleGift(gift({ gfcnt: 1, price_total: 0 }));
    assert.equal(res.action, 'combo');
    advance(6000);
    assert.equal(queued.length, 1, '0 元礼物不再被门槛拦下');
});

test('阈值非法值回退到 66', () => {
    const { gate } = makeGate({ giftThankMinTotal: -5 });
    assert.equal(gate.giftThankMinTotal, 66);
    const { gate: g2 } = makeGate({ giftThankMinTotal: 'abc' });
    assert.equal(g2.giftThankMinTotal, 66);
});

test('连击：同一支付单累积到过门槛后合并成一次感谢', () => {
    const ctx = makeGate();
    const { gate, queued, advance } = ctx;

    for (const count of [1, 10, 20, 70]) {
        const res = gate.handleGift(gift({
            pay_id: 'pay-1', group_key: 'pay-1|10086|520',
            gfcnt: count, group_total: count, price_big: 1, price_total: count
        }));
        assert.equal(res.action, 'combo');
        advance(400);
    }
    assert.equal(queued.length, 0, '连击过程中不应感谢');
    advance(6000);
    assert.equal(queued.length, 1);
    assert.match(queued[0].text, /×70/);
});

test('连击：单价 52 元的礼物连击 2 个即过门槛，合并后只感谢一次', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 66 });
    gate.handleGift(gift({
        gfid: 30273, gift_name: '公主请开心', price_big: 52, price_total: 52,
        pay_id: 'pay-ai', group_key: 'pay-ai|10086|30273', gfcnt: 1, group_total: 1
    }));
    advance(300);
    gate.handleGift(gift({
        gfid: 30273, gift_name: '公主请开心', price_big: 52, price_total: 104,
        pay_id: 'pay-ai', group_key: 'pay-ai|10086|30273', gfcnt: 2, group_total: 2
    }));
    advance(6000);
    assert.equal(queued.length, 1);
    assert.match(queued[0].text, /公主请开心 ×2/);
    assert.match(queued[0].detail, /total=104/);
});

test('连击：低额连击始终不过门槛则从不感谢', () => {
    const { gate, queued, advance } = makeGate();
    for (const count of [1, 2, 3]) {
        gate.handleGift(gift({ pay_id: 'pay-2', group_key: 'pay-2|10086|520', gfcnt: count, group_total: count, price_total: count }));
        advance(500);
    }
    advance(5000);
    assert.equal(queued.length, 0);
    assert.equal(gate.stats.giftBelowThreshold, 1);
});

test('连击结算后，同一支付单的新周期不会重复感谢', () => {
    const { gate, queued, advance } = makeGate();
    gate.handleGift(gift({ pay_id: 'pay-3', group_key: 'pay-3|10086|520', gfcnt: 100, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);

    // 不同事件 ID、同一支付单：进入新一轮静默合并，结算时由冷却拦截。
    gate.handleGift(gift({ id: 'replay-1', pay_id: 'pay-3', group_key: 'pay-3|10086|520', gfcnt: 100, price_total: 100 }));
    advance(5000);
    assert.equal(queued.length, 1);
    assert.equal(gate.stats.giftCooldownSkipped, 1);
});

test('冷却：键含 payId 后不同支付单不再互相压制', () => {
    const { gate, queued, advance } = makeGate({ giftThankCooldownMs: 15000 });

    gate.handleGift(gift({ pay_id: 'pay-a', group_key: 'pay-a|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);

    // 冷却期内第二笔，但支付单不同 → 不再被冷却拦截
    gate.handleGift(gift({ id: 'evt-2', pay_id: 'pay-b', group_key: 'pay-b|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 2);
    assert.equal(gate.stats.giftCooldownSkipped, 0);
});

test('冷却：无 payId 的礼物仍按 uid|gfid 兜底节流', () => {
    const { gate, queued, advance } = makeGate({ giftThankCooldownMs: 15000 });

    gate.handleGift(gift({ gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);

    // 冷却期内同一人同一礼物再结算一次 → 被兜底冷却拦住
    gate.handleGift(gift({ id: 'evt-2', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);
    assert.equal(gate.stats.giftCooldownSkipped, 1);

    advance(16000);
    gate.handleGift(gift({ id: 'evt-3', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 2);
});

test('发送端未登录时不入队', () => {
    let ready = false;
    const { gate, queued, advance } = makeGate({ isSenderReady: () => ready });
    gate.handleGift(gift({ gift_name: '火箭', gfid: 999, gfcnt: 10, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 0);
    ready = true;
    // 换一个礼物，避免复用到上一轮已结算的分组
    gate.handleGift(gift({ gift_name: '火箭', gfid: 998, gfcnt: 10, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);
    advance(10);
});

test('队列上限生效', () => {
    const { gate, queued, advance } = makeGate({ maxQueue: 1, giftThankCooldownMs: 1 });
    gate.handleGift(gift({ gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);
    gate.handleGift(gift({ gfcnt: 100, price_big: 1, price_total: 100, gfid: 521 }));
    advance(6000);
    assert.equal(queued.length, 1);
    assert.equal(gate.stats.queueDropped, 1);
    assert.equal(gate.handleEnter({ nl: 4, uid: 'other' }).action, 'queueFull');
    assert.equal(gate.stats.queueDropped, 2);
});

test('冷却：不同支付单在冷却期内也各自感谢（冷却键含 payId）', () => {
    const ctx = makeGate({ giftThankCooldownMs: 15000 });
    const { gate, queued, advance } = ctx;

    gate.handleGift(gift({ id: 'a1', pay_id: 'pay-a', group_key: 'pay-a|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);

    // 2 秒后又一笔独立支付单：旧行为会被冷却吞掉，现在应当各自感谢
    gate.handleGift(gift({ id: 'b1', pay_id: 'pay-b', group_key: 'pay-b|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 2, '跨支付单不应被冷却压制');
    assert.equal(gate.stats.giftCooldownSkipped, 0);
});

test('冷却：同一支付单不会重复感谢（combo 已保证，冷却不再误伤）', () => {
    const { gate, queued, advance } = makeGate({ giftThankCooldownMs: 15000 });

    gate.handleGift(gift({ pay_id: 'pay-x', group_key: 'pay-x|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(300);
    // 同一支付单的连击增量：仍被 combo 收走，不产生第二次感谢
    gate.handleGift(gift({ id: 'x-second', pay_id: 'pay-x', group_key: 'pay-x|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);
});

test('冷却：显式 0 表示关闭冷却，连续独立送礼都感谢', () => {
    const { gate, queued, advance } = makeGate({ giftThankCooldownMs: 0 });

    for (const tag of ['p1', 'p2', 'p3']) {
        gate.handleGift(gift({ id: 'evt-' + tag, pay_id: 'pay-' + tag, group_key: 'pay-' + tag + '|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
        advance(6000);
    }
    assert.equal(queued.length, 3, '冷却关闭后每一笔独立送礼都应感谢');
    assert.equal(gate.stats.giftCooldownSkipped, 0);
});

test('结算汇总：合并条数、最终数量与金额都回传给上层', () => {
    const { gate, queued, settled, advance } = makeGate({ giftThankMinTotal: 0 });
    for (let i = 0; i < 4; i += 1) {
        gate.handleGift(gift({ id: 'n' + i, gfcnt: 1, price_big: 0.1, price_total: 0.1 }));
        advance(100);
    }
    advance(6000);
    assert.equal(queued.length, 1, '连点只结算一次');
    assert.equal(queued[0].count, 4);
    assert.equal(queued[0].total, 0.4);
    assert.equal(settled.length, 1);
    assert.deepEqual(settled[0].summary, { uid: '10086', nickname: '测试大哥', giftName: '荧光棒', count: 4, amount: 0.4, merged: 4 });
});

test('结算后不再逐条累积：新一轮连击从 1 重新开始', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0, giftThankCooldownMs: 0 });
    for (let i = 0; i < 3; i += 1) {
        gate.handleGift(gift({ id: 'a' + i, gfcnt: 1, price_big: 1, price_total: 1 }));
        advance(100);
    }
    advance(6000);
    assert.equal(queued[0].count, 3);

    for (let i = 0; i < 2; i += 1) {
        gate.handleGift(gift({ id: 'b' + i, gfcnt: 1, price_big: 1, price_total: 1 }));
        advance(100);
    }
    advance(6000);
    assert.equal(queued.length, 2);
    assert.equal(queued[1].count, 2, '第二轮只算 2 条，不接上一轮');
});

test('非负整数解析：0 合法，负数与空值回退默认', () => {
    const { nonNegativeInt, positiveInt } = require('../lib/gate');
    assert.equal(nonNegativeInt(0, 15000), 0);
    assert.equal(nonNegativeInt('0', 15000), 0);
    assert.equal(nonNegativeInt(-1, 15000), 15000);
    assert.equal(nonNegativeInt(undefined, 15000), 15000);
    assert.equal(nonNegativeInt('abc', 15000), 15000);
    assert.equal(nonNegativeInt(3000, 15000), 3000);
    // positiveInt 保持原语义：0 仍回退
    assert.equal(positiveInt(0, 5000), 5000);
    assert.equal(positiveInt(8000, 5000), 8000);
});


test('礼物感谢开关默认开启，设为 0 时关闭', () => {
    const { giftThankEnabled } = require('../lib/gate');
    assert.equal(giftThankEnabled(undefined), true);
    assert.equal(giftThankEnabled('1'), true);
    assert.equal(giftThankEnabled('0'), false);
});

test('送礼感谢关闭时不影响进场欢迎，也不进入礼物感谢队列', () => {
    const { gate, queued, advance } = makeGate();
    gate.handleEnter({ nl: 4, uid: 'welcome-user', nn: '欢迎用户' });
    assert.equal(queued.length, 1);
    // 开关关闭后入口分流不调用 handleGift，因此礼物不会进入感谢处理。
    advance(5000);
    assert.equal(queued.length, 1);
    assert.equal(gate.stats.giftEvents, 0);
});
test('同 ID 重放不抬高礼物金额，也不延长结算', () => {
    const { gate, queued, settled, advance } = makeGate();
    const msg = gift({ id: 'same-frame', price_big: 40, price_total: 40 });
    gate.handleGift(msg);
    advance(4500);
    assert.equal(gate.handleGift(msg).action, 'duplicate');
    advance(500);
    assert.equal(queued.length, 0);
    assert.equal(settled[0].action, 'belowThreshold');
    assert.equal(settled[0].summary.amount, 40);
    assert.equal(settled[0].summary.merged, 1);
});

test('累计进度重复或乱序：只取每个累计流的最高进度', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0 });
    [10, 20, 20, 30, 20].forEach((n, i) => {
        gate.handleGift(gift({ id: 'snapshot-' + i, pay_id: i === 0 ? '' : 'pay-a', group_total: n, price_big: 1, price_total: 1 }));
        advance(100);
    });
    gate.handleGift(gift({ id: 'second-order', pay_id: 'pay-b', group_total: 2 }));
    advance(5000);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].count, 32);
    assert.equal(queued[0].total, 32);
});

test('独立多件礼物按整笔价格累加，不把总价当单价', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: 0 });
    gate.handleGift(gift({ id: 'batch1', gfcnt: 2, price_big: undefined, price_total: 30 }));
    gate.handleGift(gift({ id: 'batch2', gfcnt: 3, price_big: undefined, price_total: 45 }));
    advance(5000);
    assert.equal(queued[0].count, 5);
    assert.equal(queued[0].total, 75);
});

test('小数阈值比较到分且空配置回退默认', () => {
    const { gate, queued, advance } = makeGate({ giftThankMinTotal: '66.50' });
    gate.handleGift(gift({ price_total: 66.49 }));
    advance(5000);
    assert.equal(queued.length, 0);
    gate.handleGift(gift({ price_total: 66.50 }));
    advance(5000);
    assert.equal(queued[0].total, 66.5);
    assert.equal(new WelcomeGate({ giftThankMinTotal: '  ' }).giftThankMinTotal, 66);
});
