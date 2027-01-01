const fs = require("fs");
const path = require("path");

const REPORT_HOUR = 0;
const REPORT_MINUTE = 5;
const RETRY_MS = 5 * 60 * 1000;

function isDailySummaryEnabled(value) {
    return String(value || "") === "1";
}

function localDay(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function nextReportTime(now) {
    const next = new Date(now);
    next.setHours(REPORT_HOUR, REPORT_MINUTE, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next;
}

function emptyDay(day) {
    return { day, welcome: 0, thanks: 0 };
}

function validDay(value) {
    return value && /^\d{4}-\d{2}-\d{2}$/.test(value.day) &&
        Number.isSafeInteger(value.welcome) && value.welcome >= 0 &&
        Number.isSafeInteger(value.thanks) && value.thanks >= 0;
}

function createDailySummary({ roomId, notify, file, now = () => new Date(), schedule = setTimeout,
    cancel = clearTimeout, log = console, fileSystem = fs } = {}) {
    if (!roomId) throw new TypeError("roomId is required");
    if (typeof notify !== "function") throw new TypeError("notify is required");
    const stateFile = file || path.join(__dirname, "..", "logs", `daily-summary-${String(roomId).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
    let timer = null;
    let stopped = false;
    let running = false;
    let state;

    function load() {
        try {
            const parsed = JSON.parse(fileSystem.readFileSync(stateFile, "utf8"));
            const pending = Array.isArray(parsed.pending) ? parsed.pending.filter(validDay) : [];
            if (validDay(parsed)) return { ...parsed, pending };
        } catch (_) {}
        return { ...emptyDay(localDay(now())), pending: [] };
    }

    function persist() {
        fileSystem.mkdirSync(path.dirname(stateFile), { recursive: true });
        const temp = `${stateFile}.${process.pid}.tmp`;
        fileSystem.writeFileSync(temp, JSON.stringify(state) + "\n", { encoding: "utf8", mode: 0o600 });
        fileSystem.renameSync(temp, stateFile);
    }

    function reportText(entry) {
        return ["📊 虎牙直播间每日弹幕总结", `房间: ${roomId}`, `日期: ${entry.day}`,
            `欢迎弹幕: ${entry.welcome} 条`, `感谢弹幕: ${entry.thanks} 条`,
            `合计提交: ${entry.welcome + entry.thanks} 条`, "统计口径：程序提交到发送连接，不代表虎牙公屏确认展示。"].join("\n");
    }

    async function flushPending() {
        if (running || stopped || state.reportBlocked || state.pending.length === 0) return;
        running = true;
        try {
            while (!stopped && state.pending.length) {
                const entry = state.pending[0];
                let result;
                try { result = await notify(reportText(entry)); }
                catch (err) { result = { ok: false, error: err?.message || String(err) }; }
                if (!result?.ok) {
                    log.error(`[daily-summary] 房间 ${roomId} ${entry.day} Telegram 日报未发送，稍后重试: ${result?.error || "请求失败"}`);
                    break;
                }
                try {
                    const nextState = { ...state, pending: state.pending.slice(1) };
                    fileSystem.mkdirSync(path.dirname(stateFile), { recursive: true });
                    const temp = `${stateFile}.${process.pid}.tmp`;
                    fileSystem.writeFileSync(temp, JSON.stringify(nextState) + "\n", { encoding: "utf8", mode: 0o600 });
                    fileSystem.renameSync(temp, stateFile);
                    state = nextState;
                } catch (err) {
                    log.error(`[daily-summary] 房间 ${roomId} ${entry.day} 报告已发送但状态保存失败，停止自动重试避免重复推送: ${err?.message || err}`);
                    state = { ...state, reportBlocked: true };
                    break;
                }
                log.log(`[daily-summary] 房间 ${roomId} ${entry.day} Telegram 日报已发送`);
            }
        } finally {
            running = false;
            if (!stopped && state.pending.length) arm(RETRY_MS);
        }
    }

    function rollToToday() {
        const today = localDay(now());
        if (state.day === today) return;
        const days = [];
        const cursor = new Date(`${state.day}T12:00:00`);
        const todayCursor = new Date(`${today}T12:00:00`);
        while (cursor < todayCursor) {
            const day = localDay(cursor);
            days.push(day === state.day ? { day, welcome: state.welcome, thanks: state.thanks } : emptyDay(day));
            cursor.setDate(cursor.getDate() + 1);
        }
        state.pending.push(...days);
        state = { ...emptyDay(today), pending: state.pending };
        try { persist(); }
        catch (err) {
            log.error(`[daily-summary] 房间 ${roomId} 统计状态未持久化: ${err?.message || err}`);
            return;
        }
        const current = now();
        if (current.getHours() > REPORT_HOUR ||
            (current.getHours() === REPORT_HOUR && current.getMinutes() >= REPORT_MINUTE)) {
            void flushPending();
        }
    }

    function arm(delay) {
        if (stopped) return;
        if (timer !== null) cancel(timer);
        timer = schedule(() => {
            timer = null;
            rollToToday();
            void flushPending();
            const current = now();
            const next = nextReportTime(current);
            arm(Math.max(1, next.getTime() - current.getTime()));
        }, delay);
        timer?.unref?.();
    }

    return {
        start() {
            if (stopped || timer !== null) return;
            state = load();
            rollToToday();
            const current = now();
            if (current.getHours() > REPORT_HOUR ||
                (current.getHours() === REPORT_HOUR && current.getMinutes() >= REPORT_MINUTE)) {
                void flushPending();
            }
            const next = nextReportTime(current);
            arm(Math.max(1, next.getTime() - current.getTime()));
        },
        record(kind) {
            if (!state || stopped) return;
            rollToToday();
            if (kind === "welcome") state.welcome += 1;
            else if (kind === "thanks") state.thanks += 1;
            else throw new TypeError("kind must be welcome or thanks");
            try { persist(); }
            catch (err) { log.error(`[daily-summary] 房间 ${roomId} 统计状态未持久化: ${err?.message || err}`); }
        },
        async sendNow() {
            if (!state) state = load();
            if (running) return { ok: false, error: "日报正在发送" };
            const entry = { day: state.day, welcome: state.welcome, thanks: state.thanks };
            running = true;
            try {
                const result = await notify(reportText(entry));
                return result?.ok ? { ok: true, entry } : { ok: false, error: result?.error || "Telegram 请求失败", entry };
            } catch (error) {
                return { ok: false, error: error?.message || String(error), entry };
            } finally { running = false; }
        },
        stop() {
            stopped = true;
            if (timer !== null) cancel(timer);
            timer = null;
        },
        snapshot() { return state ? { day: state.day, welcome: state.welcome, thanks: state.thanks } : null; },
        stateFile
    };
}

module.exports = { createDailySummary, isDailySummaryEnabled, localDay, nextReportTime };
