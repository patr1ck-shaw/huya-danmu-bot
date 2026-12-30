const { setTimeout: delay } = require('node:timers/promises');

const ROOM_URL = 'https://m.huya.com/';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 5.1.1; Nexus 6 Build/LYZ28E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/63.0.3239.84 Mobile Safari/537.36';
const ATTEMPT_TIMEOUT_MS = 7000;
const RETRY_DELAYS_MS = [500, 1000];

class RoomInfoError extends Error {
    constructor(code, message, retryable = false) {
        super(message);
        this.name = 'RoomInfoError';
        this.code = code;
        this.retryable = retryable;
    }
}

function parseMobileProfile(html) {
    const assignment = /\bwindow\.HNF_GLOBAL_INIT\s*=\s*(?=\{)/.exec(html);
    if (!assignment) return null;
    const start = assignment.index + assignment[0].length;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < html.length; i++) {
        const c = html[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') inString = false;
        } else if (c === '"') {
            inString = true;
        } else if (c === '{') {
            depth += 1;
        } else if (c === '}' && --depth === 0) {
            try {
                return JSON.parse(html.slice(start, i + 1))?.roomInfo?.tProfileInfo ?? null;
            } catch {
                return null;
            }
        }
    }
    return null;
}

function parseRoomInfo(html) {
    const profile = parseMobileProfile(html);
    const modernUid = Number(profile?.lUid);
    if (Number.isSafeInteger(modernUid) && modernUid > 0) {
        return { subsid: 0, topsid: 0, yyuid: modernUid, sGuid: '', anthor_nick: profile.sNick || '' };
    }

    // 旧版页面：昵称不是订阅或登录必需字段。
    const subsid = /\bvar\s+SUBSID\s*=\s*'([0-9]*)'/.exec(html)?.[1];
    const topsid = /\bvar\s+TOPSID\s*=\s*'([0-9]*)'/.exec(html)?.[1];
    const yyuid = Number(/\bayyuid\s*:\s*'([0-9]+)'/.exec(html)?.[1]);
    if (subsid !== undefined && topsid !== undefined && Number.isSafeInteger(yyuid) && yyuid > 0) {
        const anthor_nick = /\bvar\s+ANTHOR_NICK\s*=\s*'([^'\r\n]*)'/.exec(html)?.[1] ?? '';
        return { subsid: Number(subsid), topsid: Number(topsid), yyuid, sGuid: '', anthor_nick };
    }
    throw new RoomInfoError('ROOM_PAGE_FORMAT', '房间页面未提供可识别的主播 UID（页面结构或响应内容可能变化）');
}

async function loadRoomInfo(roomId, {
    signal,
    fetchPage = fetch,
    wait = delay,
    timeoutMs = ATTEMPT_TIMEOUT_MS,
    retryDelaysMs = RETRY_DELAYS_MS
} = {}) {
    // 固定房间页域名；房间号作为路径的单段使用。
    const url = ROOM_URL + encodeURIComponent(roomId);
    for (let attempt = 0; ; attempt += 1) {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        let error;
        try {
            const response = await fetchPage(url, { headers: { 'User-Agent': MOBILE_UA }, signal: requestSignal });
            if (response.ok) return parseRoomInfo(await response.text());
            // 不读取错误页，也不把响应体、请求对象写进日志。
            await response.body?.cancel();
            const { status } = response;
            if (status === 404 || status === 410) {
                throw new RoomInfoError('ROOM_NOT_FOUND', `房间页面不可用（HTTP ${status}），请检查房间号`);
            }
            const retryable = status === 408 || (status >= 500 && status <= 599);
            throw new RoomInfoError('ROOM_HTTP_STATUS', `获取房间页面失败（HTTP ${status}）`, retryable);
        } catch (err) {
            signal?.throwIfAborted();
            if (err instanceof RoomInfoError) {
                error = err;
            } else if (timeout.aborted) {
                error = new RoomInfoError('ROOM_TIMEOUT', '获取房间页面超时', true);
            } else {
                const code = err?.cause?.code ?? err?.code;
                const detail = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? `（${code}）` : '';
                error = new RoomInfoError('ROOM_NETWORK', '获取房间页面时发生网络异常' + detail, true);
            }
        }
        if (!error.retryable || attempt >= retryDelaysMs.length) throw error;
        await wait(retryDelaysMs[attempt], undefined, { signal });
    }
}

module.exports = { RoomInfoError, loadRoomInfo, parseRoomInfo };
