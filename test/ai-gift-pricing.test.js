const test = require('node:test');
const assert = require('node:assert/strict');
const Client = require('../client/client');

function makeClient(giftInfo = {}) {
    const client = new Client();
    client.room_id = '116864';
    client._gift_info = giftInfo;
    client._gift_list_loaded = true;
    const emitted = [];
    client.on('message', msg => emitted.push(msg));
    return { client, emitted };
}

function aiGift(iItemType, sPropsName, iItemCount = 1, extra = {}) {
    return {
        iItemType,
        sPropsName,
        iItemCount,
        lSenderUid: 42,
        sSenderNick: '测试用户',
        iSenderIcon: '',
        ...extra
    };
}

test('AI 档位按基础 ID 计价并优先采用广播中的作品名', () => {
    const { client, emitted } = makeClient({
        '30273': { name: '初级 AI 礼物', price: 52, icon: 'catalog-icon' }
    });

    client._handle_gift_msg(aiGift(30273, '公主请开心', 2));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].gfid, 30273);
    assert.equal(emitted[0].gift_name, '公主请开心');
    assert.equal(emitted[0].price_big, 52);
    assert.equal(emitted[0].price_total, 104);
});

test('AI 基础档位在目录缺失时仍使用已验证价格', () => {
    const { client, emitted } = makeClient();

    client._handle_gift_msg(aiGift(30281, '每天都开心'));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].gift_name, '每天都开心');
    assert.equal(emitted[0].price_big, 131.4);
    assert.equal(emitted[0].price_total, 131.4);
});

test('AI 动态作品事件不论先后都不单独生成礼物事件', () => {
    const pairs = [
        [aiGift(30017737, '公主请开心'), aiGift(30273, '公主请开心')],
        [aiGift(30273, '公主请开心'), aiGift(30017737, '公主请开心')]
    ];

    for (const pair of pairs) {
        const { client, emitted } = makeClient();
        for (const msg of pair) client._handle_gift_msg(msg);

        assert.equal(emitted.length, 1);
        assert.equal(emitted[0].gfid, 30273);
        assert.equal(emitted[0].gift_name, '公主请开心');
        assert.equal(emitted[0].price_total, 52);
    }
});

test('AI 基础档位无目录和广播名称时回退为通用 AI 礼物名称', () => {
    const { client, emitted } = makeClient();

    client._handle_gift_msg(aiGift(30283, ''));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].gift_name, 'AI礼物');
    assert.equal(emitted[0].price_big, 520);
});
test('普通目录礼物仍使用目录名称和目录价格', () => {
    const { client, emitted } = makeClient({
        '12345': { name: '魔法书', price: 99, icon: 'gift-icon' }
    });

    client._handle_gift_msg(aiGift(12345, '广播包其他名称'));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].gift_name, '魔法书');
    assert.equal(emitted[0].price_big, 99);
    assert.equal(emitted[0].price_total, 99);
});
