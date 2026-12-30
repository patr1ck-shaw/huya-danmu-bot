const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 回归测试：WupRsp 分支遇到“未登记方法名”或“空返回体”时不能报 error。
// 这里不启动 WebSocket，只把 client.js 里的分支逻辑按源码契约验证一遍，
// 防止以后又把 `new (TafMx.WupMapping[name])()` 写回裸调用。

const clientSource = fs.readFileSync(
    path.join(__dirname, '..', 'client', 'client.js'),
    'utf8'
);

test('WupRsp 分支：未登记的方法名不会直接 new 出来', () => {
    assert.match(
        clientSource,
        /const mapCls = TafMx\.WupMapping\[wup\.sFuncName\][\s\S]*?if \(!mapCls\)/,
        '必须先取 mapCls 并判空，再 new'
    );
    assert.doesNotMatch(
        clientSource,
        /let map = new \(TafMx\.WupMapping\[wup\.sFuncName\]\)\(\)/,
        '不允许直接 new 未判空的方法类'
    );
});

test('WupRsp 分支：空 newdata 时跳过，不触发 readStruct 抛错', () => {
    assert.match(
        clientSource,
        /const responseSize = typeof wup\.newdata\?\.size === 'function'[\s\S]*?responseSize === 0/,
        'Taf.Map 的 size 必须按方法调用'
    );
});

test('WupRsp 分支：缺少 tRsp 的 ACK 响应直接跳过', () => {
    assert.match(
        clientSource,
        /if \(!wup\.newdata\.get\('tRsp'\)\)/,
        '缺少 tRsp 时不能调用 readStruct'
    );
});

test('心跳方法 OnUserHeartBeat 属于“未登记/空响应”路径', () => {
    // 心跳返回体不带 tRsp，会走到 mapCls 判空或 newdata 判空分支，而不是 catch。
    assert.match(clientSource, /_send_wup\("onlineui", "OnUserHeartBeat"/);
    const heartbeatBlock = clientSource.slice(
        clientSource.indexOf('EWSCmd_WupRsp'),
        clientSource.indexOf('EWSCmdS2C_MsgPushReq')
    );
    assert.match(heartbeatBlock, /break/, '必须在跳过分支里 break，避免继续 readStruct');
});
