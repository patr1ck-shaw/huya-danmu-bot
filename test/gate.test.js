const test = require('node:test');
const assert = require('node:assert/strict');
const { WelcomeGate } = require('../lib/gate');

// 手动时钟 + 手动定时器：完全确定性地验证连击合并与冷却。
function makeGate(overrides) {
    let now = 1_000_000;
    const timers = [];
    const queued = [];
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
        clearTimer: timer => {
            if (!timer.fired) timer.fired = true;
        }
    }, overrides));
    return {
        gate,
        queued,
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

test('无支付单的普通礼物直接按总额判定，过门槛即感谢', () => {
    const { gate, queued } = makeGate();
    const res = gate.handleGift(gift({ gfcnt: 10, price_total: 100 }));
    assert.equal(res.action, 'giftQueued');
    assert.equal(queued.length, 1);
    assert.match(queued[0].text, /×10/);
});

test('未过门槛的普通礼物不感谢', () => {
    const { gate, queued } = makeGate();
    const res = gate.handleGift(gift({ gfcnt: 3, price_total: 3 }));
    assert.equal(res.action, 'belowThreshold');
    assert.equal(queued.length, 0);
});

test('连击：同一支付单累积到过门槛后合并成一次感谢', () => {
    const ctx = makeGate();
    const { gate, queued, advance } = ctx;

    for (const count of [1, 10, 20, 70]) {
        const res = gate.handleGift(gift({
            pay_id: 'pay-1', group_key: 'pay-1|10086|520',
            gfcnt: count, price_big: 1, price_total: count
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
        pay_id: 'pay-ai', group_key: 'pay-ai|10086|30273', gfcnt: 1
    }));
    advance(300);
    gate.handleGift(gift({
        gfid: 30273, gift_name: '公主请开心', price_big: 52, price_total: 104,
        pay_id: 'pay-ai', group_key: 'pay-ai|10086|30273', gfcnt: 2
    }));
    advance(6000);
    assert.equal(queued.length, 1);
    assert.match(queued[0].text, /公主请开心 ×2/);
    assert.match(queued[0].detail, /total=104/);
});

test('连击：低额连击始终不过门槛则从不感谢', () => {
    const { gate, queued, advance } = makeGate();
    for (const count of [1, 2, 3]) {
        gate.handleGift(gift({ pay_id: 'pay-2', group_key: 'pay-2|10086|520', gfcnt: count, price_total: count }));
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

    // 同一条重放消息：已结算，处于连击窗口外，进入普通事件；冷却期内不重复感谢
    gate.handleGift(gift({ id: 'replay-1', pay_id: 'pay-3', group_key: 'pay-3|10086|520', gfcnt: 100, price_total: 100 }));
    advance(1000);
    assert.equal(queued.length, 1);
});

test('冷却：同一用户同一礼物冷却期内的第二次独立送礼被跳过，冷却过后再感谢', () => {
    const { gate, queued, advance } = makeGate({ giftThankCooldownMs: 15000 });

    // 第一笔：结算发生在 now+6000，冷却起点也是那时
    gate.handleGift(gift({ pay_id: 'pay-a', group_key: 'pay-a|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);

    // 冷却内第二次（不同支付单、不同事件 id）→ 结算时命中冷却
    gate.handleGift(gift({ id: 'evt-2', pay_id: 'pay-b', group_key: 'pay-b|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 1);
    assert.equal(gate.stats.giftCooldownSkipped, 1);

    // 冷却过后第三次 → 正常感谢
    advance(10000);
    gate.handleGift(gift({ id: 'evt-3', pay_id: 'pay-c', group_key: 'pay-c|10086|520', gfcnt: 100, price_big: 1, price_total: 100 }));
    advance(6000);
    assert.equal(queued.length, 2);
});

test('发送端未登录时不入队', () => {
    let ready = false;
    const { gate, queued, advance } = makeGate({ isSenderReady: () => ready });
    gate.handleGift(gift({ gfcnt: 10, price_total: 100 }));
    assert.equal(queued.length, 0);
    ready = true;
    gate.handleGift(gift({ gfcnt: 10, price_total: 100 }));
    assert.equal(queued.length, 1);
    advance(10);
});

test('队列上限生效', () => {
    const { gate, queued, advance } = makeGate({ maxQueue: 1, giftThankCooldownMs: 1 });
    assert.equal(gate.handleGift(gift({ gfcnt: 100, price_big: 1, price_total: 100 })).action, 'giftQueued');
    assert.equal(gate.handleGift(gift({ gfcnt: 10, price_big: 1, price_total: 10, gfid: 521 })).action, 'belowThreshold');
    assert.equal(queued.length, 1);
    advance(10);
});
