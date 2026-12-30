const test = require('node:test');
const assert = require('node:assert/strict');
const dateFormat = require('date-format');

test('日志时间戳使用 24 小时制小时，不输出格式 token 文本', () => {
    const value = dateFormat.asString('yyyy-MM-dd hh:mm:ss.SSS', new Date(2026, 11, 30, 15, 20, 0, 0));
    assert.equal(value, '2026-12-30 15:20:00.000');
    assert.doesNotMatch(value, /\bHH\b/);
});
