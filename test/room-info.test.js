const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomInfoError, loadRoomInfo, parseRoomInfo } = require('../lib/room-info');

test('现代房间页只要求主播 UID，缺少昵称仍可连接', () => {
    const info = parseRoomInfo(`window.HNF_GLOBAL_INIT = {"roomInfo":{"tProfileInfo":{"lUid":12345}}};`);
    assert.deepEqual(info, { subsid: 0, topsid: 0, yyuid: 12345, sGuid: '', anthor_nick: '' });
});

test('旧版房间页缺少昵称时使用空字符串', () => {
    const info = parseRoomInfo("var SUBSID = ''; var TOPSID = '7'; var x = { ayyuid: '12345', };");
    assert.equal(info.yyuid, 12345);
    assert.equal(info.anthor_nick, '');
});

test('网络临时失败按有限次数重试，最终保留分类错误', async () => {
    let calls = 0;
    await assert.rejects(
        loadRoomInfo('123', {
            fetchPage: async () => {
                calls += 1;
                throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            },
            wait: async () => {},
            timeoutMs: 1000,
            retryDelaysMs: [0, 0]
        }),
        err => err instanceof RoomInfoError && err.code === 'ROOM_NETWORK' && err.retryable
    );
    assert.equal(calls, 3);
});

test('HTTP 404 不重试并明确标为房间不存在', async () => {
    let calls = 0;
    await assert.rejects(
        loadRoomInfo('404', {
            fetchPage: async () => {
                calls += 1;
                return { ok: false, status: 404, body: { cancel: async () => {} } };
            },
            wait: async () => {}
        }),
        err => err.code === 'ROOM_NOT_FOUND' && !err.retryable
    );
    assert.equal(calls, 1);
});
