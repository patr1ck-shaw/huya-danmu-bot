const test = require('node:test');
const assert = require('node:assert/strict');
const Client = require('../client/client');
const { Taf, HUYA } = require('../util/lib');

const { TPL_MIRROR, TPL_HUYAAPP, TPL_PC } = HUYA.EClientTemplateType;

function fixture(t) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 });
    const client = new Client();
    const sent = [];
    const received = [];
    const unknown = [];
    client._main_user_id = new HUYA.UserId();
    client._info = { yyuid: 42 };
    client.on('message', msg => received.push(msg));
    client._log_unknown_gift = msg => unknown.push(msg);
    client._client = { readyState: 1, send: frame => sent.push(frame), terminate() {} };
    return { client, sent, received, unknown };
}

function encodeCommand(type, payload) {
    const command = new HUYA.WebSocketCommand();
    command.iCmdType = type;
    command.vData = payload;
    const out = new Taf.JceOutputStream();
    command.writeTo(out);
    return Buffer.from(out.getBuffer());
}

function requestFrom(frame) {
    const command = new HUYA.WebSocketCommand();
    command.readFrom(new Taf.JceInputStream(frame));
    assert.equal(command.iCmdType, HUYA.EWebSocketCommandType.EWSCmd_WupReq);
    const wup = new Taf.Wup();
    wup.decode(command.vData.buffer);
    const req = new HUYA.GetPropsListReq();
    if (wup.sFuncName === 'getPropsList') wup.readStruct('tReq', req, HUYA.GetPropsListReq);
    return { id: wup.getRequestId(), template: req.iTemplateType, func: wup.sFuncName };
}

function latestRequests(sent) {
    const requests = sent.slice(-3).map(requestFrom);
    assert.deepEqual(requests.map(req => req.func), Array(3).fill('getPropsList'));
    assert.deepEqual(requests.map(req => req.template), [TPL_MIRROR, TPL_HUYAAPP, TPL_PC]);
    return Object.fromEntries(requests.map(req => [req.template, req.id]));
}

function respond(client, requestId, rows = [], options = {}) {
    const rsp = new HUYA.GetPropsListRsp();
    for (const [id, name, yb, icon, viewName] of rows) {
        const props = new HUYA.PropsItem();
        props.iPropsId = id;
        props.sPropsName = name;
        if (yb !== undefined) props.iPropsYb = yb;
        if (icon) {
            const identity = new HUYA.PropsIdentity();
            identity.sPropsWeb = icon;
            props.vPropsIdentity.value.push(identity);
        }
        if (viewName !== undefined) {
            const view = new HUYA.PropView();
            view.name = viewName;
            props.vPropView.value.push(view);
        }
        rsp.vPropsItemList.value.push(props);
    }
    const wup = new Taf.Wup();
    wup.setServant('PropsUIServer');
    wup.setFunc('getPropsList');
    if (requestId) wup.setRequestId(requestId);
    if (!options.empty) wup.writeStruct('tRsp', rsp);
    client._on_mes(encodeCommand(HUYA.EWebSocketCommandType.EWSCmd_WupRsp, wup.encode()));
}

function gift(id, name = '广播已有名称') {
    return { iItemType: id, sPropsName: name, iItemCount: 2, lSenderUid: 42 };
}

test('目录 WUP 使用唯一非零请求 ID；乱序响应固定优先级且只在完整时发布', t => {
    const { client, sent, received } = fixture(t);
    const original = client._gift_info;
    client._get_gift_list();
    const ids = latestRequests(sent);
    assert.equal(new Set(Object.values(ids)).size, 3);
    assert.ok(Object.values(ids).every(id => id > 0));
    client._get_gift_list();
    assert.equal(sent.length, 3, '禁止批次重叠');

    client._handle_gift_msg(gift(1));
    respond(client, ids[TPL_PC], [[1, 'PC', 100], [2, 'PC独有', 300]]);
    respond(client, ids[TPL_PC], [[1, '重复', 8800], [9, '重复独有', 100]]);
    respond(client, 999, [[8, '未知ID', 100]]);
    respond(client, ids[TPL_MIRROR], [[1, '镜像原名', 0, 'mirror.png&param', '镜像视图名'], [3, '镜像独有', 700, '', ' ']]);
    assert.equal(client._gift_info, original);
    assert.equal(received.length, 0);
    respond(client, ids[TPL_HUYAAPP], [[1, 'APP', 2300, 'app.png'], [2, 'APP覆盖PC', 400]]);

    assert.notEqual(client._gift_info, original);
    assert.deepEqual(client._gift_info[1], { name: '镜像视图名', price: 23, icon: 'mirror.png' });
    assert.equal(client._gift_info[2].name, 'APP覆盖PC');
    assert.equal(client._gift_info[3].name, '镜像独有');
    assert.equal(client._gift_info[8], undefined);
    assert.equal(client._gift_info[9], undefined);
    assert.equal(received.length, 1);
    assert.equal(received[0].price_total, 46);

    client._send_wup('PropsUIServer', 'consumeGift', new HUYA.ConsumeGiftReq());
    assert.equal(requestFrom(sent.at(-1)).id, 0, '其他 WUP 请求保持原行为');
});

test('超时提交部分响应，保留旧价格；拒绝跨批和截止后迟到的有 ID 响应', t => {
    const { client, sent } = fixture(t);
    client._gift_info = { 1: { name: '旧名称', price: 20, icon: 'old.png' }, 2: { name: '旧独有', price: 35 } };
    const original = client._gift_info;
    client._get_gift_list();
    const first = latestRequests(sent);
    respond(client, first[TPL_MIRROR], [[1, '新名称', undefined], [3, '新礼物', 2500]]);
    respond(client, first[TPL_PC], [], { empty: true });
    t.mock.timers.tick(4999);
    assert.equal(client._gift_info, original);
    t.mock.timers.tick(1);
    assert.deepEqual(client._gift_info[1], { name: '新名称', price: 20, icon: 'old.png' });
    assert.equal(client._gift_info[2].price, 35);
    assert.equal(client._gift_info[3].price, 25);

    respond(client, first[TPL_PC], [[4, '迟到', 100]]);
    assert.equal(client._gift_info[4], undefined);
    client._get_gift_list();
    const second = latestRequests(sent);
    assert.equal(new Set([...Object.values(first), ...Object.values(second)]).size, 6);
    respond(client, first[TPL_HUYAAPP], [[4, '上批迟到', 100]]);
    respond(client, second[TPL_MIRROR], [[1, '第二次更新', 2100]]);
    respond(client, second[TPL_HUYAAPP]);
    assert.equal(client._gift_info[1].price, 20);
    respond(client, second[TPL_PC]);
    assert.equal(client._gift_info[1].price, 21);
    assert.equal(client._gift_info[4], undefined);
});

test('不回显 ID 的响应等到超时，只补缺，不覆盖缓存或猜测冲突价格', t => {
    const { client, sent, received, unknown } = fixture(t);
    client._gift_info = { 1: { name: '缓存', price: 25 } };
    client._handle_gift_msg(gift(2)); // 已有目录，新礼仍启动限频刷新并等待
    assert.equal(sent.length, 3);
    client._handle_gift_msg(gift(3));
    respond(client, 0, [[1, '匿名覆盖', 4000], [2, '匿名新礼', 5500], [3, '冲突', 100]]);
    respond(client, 0, [[2, '匿名新礼', 5500], [3, '冲突', 200]]);
    respond(client, 0, [[2, '匿名新礼', 5500]]);
    assert.equal(client._gift_info[2], undefined);
    assert.equal(received.length, 0);
    t.mock.timers.tick(5000);
    assert.equal(client._gift_info[1].price, 25);
    assert.equal(client._gift_info[1].name, '缓存');
    assert.equal(client._gift_info[2].price, 55);
    assert.equal(client._gift_info[3].price, null);
    assert.deepEqual(received.map(msg => [msg.gfid, msg.price_total]), [[2, 110]]);
    assert.deepEqual(unknown.map(msg => msg.iItemType), [3]);
});

test('目录有名称或广播有名称但无可信价：限长限时等待，不生成 0 价礼物', t => {
    const { client, sent, received, unknown } = fixture(t);
    client._gift_info = { 1: { name: '目录已有名', price: 0 }, 21111: { name: '初爱守护', price: 0.1 } };
    client._handle_gift_msg(gift(1));
    const ids = latestRequests(sent);
    respond(client, ids[TPL_MIRROR], [[1, '目录仍无价', -1]]);
    respond(client, ids[TPL_HUYAAPP]);
    respond(client, ids[TPL_PC]);
    assert.equal(client._pending_gift_msgs.length, 1);
    for (let i = 0; i < 200; ++i) client._handle_gift_msg(gift(100 + i));
    assert.equal(client._pending_gift_msgs.length, 200);
    assert.equal(unknown.length, 1);
    assert.equal(sent.length, 3, '同一分钟内不能由未知礼物连续刷新');
    assert.equal(received.length, 0);
    t.mock.timers.tick(5000);
    assert.equal(client._pending_gift_msgs.length, 0);
    assert.equal(unknown.length, 201);
    assert.equal(received.length, 0);
    client._handle_gift_msg(gift(21111));
    assert.equal(received[0].price_total, 600, '手工守护价覆盖占位价');
});

test('关闭时取消目录批次和未知礼物队列', t => {
    const { client, sent, received, unknown } = fixture(t);
    client._handle_gift_msg(gift(1));
    const ids = latestRequests(sent);
    respond(client, ids[TPL_MIRROR], [[1, '等待中', 1000]]);
    client._stop();
    t.mock.timers.tick(6000);
    assert.equal(client._gift_info[1], undefined);
    assert.equal(client._gift_list_batch, null);
    assert.equal(client._pending_gift_msgs.length, 0);
    assert.equal(received.length, 0);
    assert.equal(unknown.length, 0);
});

test('没有服务端帧 ID 的相同 V1 礼物也保留为独立事件', () => {
    const client = new Client();
    const giftPacket = { iItemType: 123, iItemCount: 1, lSenderUid: 42, sSenderNick: '同一用户' };
    const metadata = { name: '目录礼物', icon: '', price: 40 };
    const first = client._build_gift_msg(giftPacket, metadata);
    const second = client._build_gift_msg(giftPacket, metadata);
    assert.match(first.id, /^local:/);
    assert.match(second.id, /^local:/);
    assert.notEqual(first.id, second.id);
});

test('相同礼物内容保留不同的 64 位广播帧 ID', t => {
    const { client, received } = fixture(t);
    client._gift_info[123] = { name: '目录礼物', price: 40 };
    // 测试使用内存 WebSocket 帧，不调用会打开实际连接的 _start_ws。
    client._emitter.on('6501', (msg, frameId) => client._handle_gift_msg(msg, frameId));
    const payload = new Taf.JceOutputStream();
    const giftPacket = new HUYA.SendItemSubBroadcastPacket();
    Object.assign(giftPacket, gift(123));
    giftPacket.writeTo(payload);
    const push = new HUYA.WSPushMessage_V2();
    for (const low of [0, 1, 0]) {
        const item = new HUYA.WSMsgItem();
        item.iUri = 6501;
        item.sMsg = payload.getBinBuffer();
        item.writeTo = function (out) {
            out.writeInt64(0, this.iUri);
            out.writeBytes(1, this.sMsg);
            out.writeTo(2, Taf.DataHelp.EN_INT64);
            out.buf.writeUInt32(0x200000);
            out.buf.writeUInt32(low);
        };
        push.vMsgItem.value.push(item);
    }
    const out = new Taf.JceOutputStream();
    push.writeTo(out);
    client._on_mes(encodeCommand(HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq_V2, out.getBinBuffer()));
    assert.deepEqual(received.map(msg => msg.id), ['ws:9007199254740992', 'ws:9007199254740993', 'ws:9007199254740992']);
});
