const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureChildOutput } = require('../start');

test('stdout/stderr 实时透传并镜像到单独的有界日志文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huya-docker-log-'));
    const previous = process.env.HUYA_LOG_DIR;
    process.env.HUYA_LOG_DIR = dir;
    try {
        const utilPath = require.resolve('../util/log4jsUtil');
        delete require.cache[utilPath];
        const dockerLog = require('../util/log4jsUtil').dockerLog;
        const child = { stdout: new EventEmitter(), stderr: new EventEmitter() };
        const writes = { stdout: [], stderr: [] };
        captureChildOutput(child, 'stdout', dockerLog, { write: chunk => writes.stdout.push(Buffer.from(chunk)) });
        captureChildOutput(child, 'stderr', dockerLog, { write: chunk => writes.stderr.push(Buffer.from(chunk)) });

        const text = Buffer.from('欢迎用户\n');
        child.stdout.emit('data', text.subarray(0, 4));
        assert.deepEqual(Buffer.concat(writes.stdout), text.subarray(0, 4), '即使未收到换行也应立即输出');
        child.stdout.emit('data', text.subarray(4));
        child.stdout.emit('data', Buffer.from('stdout尾部'));
        child.stdout.emit('end');
        child.stderr.emit('data', Buffer.from('错误\n'));
        child.stderr.emit('end');
        await new Promise(resolve => require('log4js').shutdown(resolve));

        assert.deepEqual(Buffer.concat(writes.stdout), Buffer.from('欢迎用户\nstdout尾部'));
        assert.deepEqual(Buffer.concat(writes.stderr), Buffer.from('错误\n'));
        const content = fs.readFileSync(path.join(dir, 'docker.log'), 'utf8');
        assert.match(content, /\[stdout\] 欢迎用户/);
        assert.match(content, /\[stdout\] stdout尾部/);
        assert.match(content, /\[stderr\] 错误/);
    } finally {
        if (previous === undefined) delete process.env.HUYA_LOG_DIR;
        else process.env.HUYA_LOG_DIR = previous;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
