// 欢迎 / 礼物感谢的纯逻辑层：不联网、不读环境变量，方便直接单测。
// welcome-bot.js 只负责接线（连接虎牙、发送弹幕），这里负责判定与去重。

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// 0 合法的场景（冷却这类可关闭的开关）单独用一个不吞 0 的解析器。
function nonNegativeInt(value, fallback) {
    return Math.floor(nonNegativeNumber(value, fallback));
}

function nonNegativeNumber(value, fallback) {
    if (value == null || String(value).trim() === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function moneyToCents(value, fallback = 0) {
    const n = nonNegativeNumber(value, NaN);
    const cents = Math.round((n + Number.EPSILON) * 100);
    return Number.isSafeInteger(cents) ? cents : fallback;
}

function cleanText(value, maxLength) {
    return String(value == null ? "" : value)
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
}

function formatMoney(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return (Math.round(n * 100) / 100).toFixed(2).replace(/\.?0+$/, "");
}

function buildWelcome(msg) {
    const level = Number(msg.nl) || 0;
    const nickname = cleanText(msg.nn, 20) || "用户" + String(msg.uid || "").slice(-4);
    const nobleName = cleanText(msg.nl_name, 20) || "等级" + level;
    return "欢迎 " + nickname + " " + nobleName + " 进入直播间！";
}

function buildGiftThanks(msg, cumulative = false) {
    const nickname = cleanText(msg.nn, 20) || "用户" + String(msg.uid || "").slice(-4);
    const giftName = cleanText(msg.gift_name, 20) || "礼物";
    const count = positiveInt(msg.gfcnt, 1);
    const verb = cumulative ? "累计赠送" : "赠送";
    return `感谢 ${nickname} ${verb} ${giftName} ×${count}！`;
}

function getWelcomeBlacklistHit(msg, blacklist) {
    // 贵族资格只看 nl 等级；昵称黑名单独立生效。
    // nl_name 不参与判断，也不因为等级高就绕过昵称黑名单。
    const rawNickname = String(msg.nn == null ? "" : msg.nn).trim();
    const nickname = rawNickname.toLowerCase();
    for (const word of blacklist) {
        if (nickname.includes(String(word).toLowerCase())) {
            return "昵称=" + cleanText(rawNickname, 20) + " 命中=" + cleanText(word, 20);
        }
    }
    return "";
}

function giftThankEnabled(value) {
    return value !== "0";
}

class WelcomeGate {
    constructor(options) {
        const opt = options || {};
        this.dedupeWindowMs = positiveInt(opt.dedupeWindowMs, 10 * 1000);
        this.giftDedupeWindowMs = positiveInt(opt.giftDedupeWindowMs, 5000);
        this.giftThankCooldownMs = nonNegativeInt(opt.giftThankCooldownMs, 15000);
        this.giftComboWindowMs = positiveInt(opt.giftComboWindowMs, 5000);
        this.giftThankMinCents = moneyToCents(opt.giftThankMinTotal, 5200);
        this.giftThankMinTotal = this.giftThankMinCents / 100;
        this.minNobleLevel = positiveInt(opt.minNobleLevel, 4);
        this.maxQueue = positiveInt(opt.maxQueue, 20);
        this.blacklist = Array.isArray(opt.blacklist) ? opt.blacklist : [];
        this.skipSelf = opt.skipSelf === true;
        this.selfUid = opt.selfUid == null ? "" : String(opt.selfUid);
        this.isSenderReady = typeof opt.isSenderReady === "function" ? opt.isSenderReady : () => true;
        this.onGiftSettled = typeof opt.onGiftSettled === "function" ? opt.onGiftSettled : () => {};
        this.onQueue = typeof opt.onQueue === "function" ? opt.onQueue : () => {};

        this.lastWelcomeByUid = new Map();
        this.lastGiftEventById = new Map();
        this.lastGuardOpen = new Map();
        this.serverGiftSequences = new Map();
        this.lastGiftThankByUserGift = new Map();
        this.giftCombos = new Map();
        this.queue = [];
        this.stats = {
            enterEvents: 0,
            nobleEnter: 0,
            selfSkipped: 0,
            welcomeBlacklistSkipped: 0,
            welcomeQueued: 0,
            duplicateSkipped: 0,
            giftEvents: 0,
            giftBelowThreshold: 0,
            giftDuplicateSkipped: 0,
            giftCooldownSkipped: 0,
            giftComboMerged: 0,
            giftQueued: 0,
            guardQueued: 0,
            queued: 0,
            notLoggedInSkipped: 0,
            giftNotLoggedInSkipped: 0,
            queueDropped: 0
        };
        // 让测试可以手动推进时间
        this._now = typeof opt.now === "function" ? opt.now : () => Date.now();
        this._setTimer = typeof opt.setTimer === "function" ? opt.setTimer : (fn, ms) => setTimeout(fn, ms);
        this._clearTimer = typeof opt.clearTimer === "function" ? opt.clearTimer : (timer) => clearTimeout(timer);
    }

    push(item) {
        if (this.queue.length >= this.maxQueue) {
            this.stats.queueDropped += 1;
            return false;
        }
        this.queue.push(item);
        this.stats.queued += 1;
        this.onQueue(item);
        return true;
    }

    shift() {
        return this.queue.shift();
    }

    handleEnter(msg) {
        this.stats.enterEvents += 1;

        const level = Number(msg.nl) || 0;
        if (level < this.minNobleLevel) return null;
        this.stats.nobleEnter += 1;

        const blacklistHit = getWelcomeBlacklistHit(msg, this.blacklist);
        if (blacklistHit) {
            this.stats.welcomeBlacklistSkipped += 1;
            return { action: "blacklist", detail: blacklistHit, uid: msg.uid };
        }

        if (this.skipSelf && this.selfUid && String(msg.uid == null ? "" : msg.uid) === this.selfUid) {
            this.stats.selfSkipped += 1;
            return null;
        }

        if (!this.isSenderReady()) {
            this.stats.notLoggedInSkipped += 1;
            return { action: "notLoggedIn", uid: msg.uid };
        }

        const uidKey = String(msg.uid == null ? "" : msg.uid) || "nick:" + cleanText(msg.nn, 40);
        const now = this._now();
        const lastAt = this.lastWelcomeByUid.get(uidKey);
        if (lastAt != null && now - lastAt < this.dedupeWindowMs) {
            this.stats.duplicateSkipped += 1;
            return { action: "duplicate", uid: msg.uid };
        }

        const item = {
            kind: "welcome",
            text: buildWelcome(msg),
            detail: "uid=" + msg.uid + " level=" + level,
            uid: msg.uid,
            level,
            nickname: cleanText(msg.nn, 20)
        };
        if (!this.push(item)) {
            return { action: "queueFull", uid: msg.uid };
        }
        this.lastWelcomeByUid.set(uidKey, now);
        this.stats.welcomeQueued += 1;
        this.pruneDedupe(now);
        return { action: "welcomeQueued", item: item };
    }

    // 守护开通、续费、升级不计价，不进连击窗口；仍走统一登录检查、限速和队列。
    handleGuardOpen(msg) {
        const nickname = cleanText(msg.nn, 20);
        if (!nickname || !msg.id) return { action: 'invalid' };
        if (!this.isSenderReady()) {
            this.stats.giftNotLoggedInSkipped += 1;
            return { action: 'notLoggedIn' };
        }
        const now = this._now();
        for (const [key, at] of this.lastGuardOpen) {
            if (now - at < this.giftDedupeWindowMs) break;
            this.lastGuardOpen.delete(key);
        }
        if (this.lastGuardOpen.has(msg.id)) {
            this.stats.giftDuplicateSkipped += 1;
            return { action: 'duplicate' };
        }
        const action = msg.action || '开通';
        const quantity = msg.count > 0 ? ' ×' + msg.count : '';
        const item = {
            kind: 'guard', uid: msg.uid, count: msg.count,
            text: '感谢 ' + nickname + ' ' + action + msg.name + quantity + '！',
            detail: '守护' + action + ' uri=1020001'
        };
        if (!this.push(item)) return { action: 'queueFull' };
        this.lastGuardOpen.set(msg.id, now);
        this.stats.guardQueued += 1;
        return { action: 'guardQueued', item };
    }

    handleGift(msg) {
        this.stats.giftEvents += 1;
        const now = this._now();
        const id = String(msg.id || "");
        const baseKey = String(msg.uid ?? "") + "|" + String(msg.gfid);
        const sequence = String(msg.combo_seq ?? "");
        const times = Number(msg.combo_times);
        // 序列号保持为字符串，避免 64 位 ID 转成 Number 后丢失精度。
        const serverCombo = /^[1-9]\d*$/.test(sequence) && Number.isSafeInteger(times) && times > 0;
        const key = serverCombo ? baseKey + "|seq:" + sequence : baseKey;
        const totalCents = moneyToCents(msg.price_total, null);
        const payId = String(msg.pay_id || "").trim();
        const count = positiveInt(msg.gfcnt, 1);
        const groupTotal = positiveInt(msg.group_total, 0);
        const unitCents = moneyToCents(msg.price_big, null);
        if (totalCents == null && unitCents == null) return { action: "unknownPrice" };

        // 重放不进入合并，也不延长静默窗口。按插入顺序清理过期 ID。
        const dedupeWindow = Math.max(this.giftDedupeWindowMs, this.giftComboWindowMs);
        for (const [seenId, at] of this.lastGiftEventById) {
            if (now - at < dedupeWindow) break;
            this.lastGiftEventById.delete(seenId);
        }
        if (id && this.lastGiftEventById.has(id)) {
            this.stats.giftDuplicateSkipped += 1;
            return { action: "duplicate" };
        }
        if (id) this.lastGiftEventById.set(id, now);

        let combo = this.giftCombos.get(key);
        if (combo && now >= combo.deadline) {
            this._clearTimer(combo.timer);
            this.settleGiftCombo(key);
            combo = null;
        }
        if (!combo) {
            const previous = serverCombo ? this.serverGiftSequences.get(key) : null;
            combo = {
                serverCombo, merged: 0, timer: null, payId: "",
                highestTimes: previous?.highestTimes ?? 0,
                lastQueuedTimes: previous?.lastQueuedTimes ?? 0,
                count: previous?.count ?? 0, amountCents: previous?.amountCents ?? 0,
                progress: serverCombo ? null : new Map()
            };
        }
        if (serverCombo) {
            // 同序列以虎牙累计次数为准，不按支付单拆分，也不累加快照。
            if (times <= combo.highestTimes) {
                this.stats.giftDuplicateSkipped += 1;
                return { action: "duplicate" };
            }
            const fullCount = count * times;
            const fullCents = (totalCents ?? count * unitCents) * times;
            if (!Number.isSafeInteger(fullCount) || !Number.isSafeInteger(fullCents) ||
                fullCount <= combo.count || fullCents < combo.amountCents) {
                return { action: "invalidProgress" };
            }
            combo.highestTimes = times;
            combo.count = fullCount;
            combo.amountCents = fullCents;
        } else if (groupTotal > 0) {
            // 显式累计值不是增量。总感谢仍按用户和礼物合并，累计流按支付单区分。
            // 累计帧缺单时接续最近的流；首个有单累计帧也可接续已有的无单流。
            const streamKey = payId || combo.lastProgressKey || "";
            if (payId && combo.progress.size === 1 && combo.progress.has("")) {
                combo.progress.set(payId, combo.progress.get(""));
                combo.progress.delete("");
            }
            combo.lastProgressKey = streamKey;
            const previous = combo.progress.get(streamKey) || { count: 0, cents: 0 };
            if (groupTotal >= previous.count) {
                const cents = Math.max(previous.cents, groupTotal * (unitCents ?? 0), totalCents ?? 0);
                combo.count += groupTotal - previous.count;
                combo.amountCents += cents - previous.cents;
                combo.progress.set(streamKey, { count: groupTotal, cents });
            }
        } else {
            combo.count += count;
            combo.amountCents += totalCents ?? count * unitCents;
        }
        // 只有有效进度才能更新待结算消息、创建窗口或延后结算。
        combo.msg = msg;
        if (!serverCombo && payId) combo.payId = payId;
        if (combo.merged === 0) this.giftCombos.set(key, combo);
        combo.merged += 1;
        this.stats.giftComboMerged += 1;
        this.scheduleGiftComboSettle(key);
        return { action: "combo", key, count: combo.count, amount: combo.amountCents / 100, merged: combo.merged };
    }

    scheduleGiftComboSettle(groupKey) {
        const combo = this.giftCombos.get(groupKey);
        if (!combo) return;
        // 连击每来一条就重排一次：旧定时器作废，截止时间顺延一个静默窗口。
        if (combo.timer != null) {
            this._clearTimer(combo.timer);
            combo.timer = null;
        }
        combo.deadline = this._now() + this.giftComboWindowMs;
        combo.timer = this._setTimer(() => this.settleGiftCombo(groupKey), this.giftComboWindowMs);
    }

    settleGiftCombo(groupKey) {
        const combo = this.giftCombos.get(groupKey);
        if (!combo) return null;
        combo.timer = null;
        // 结算前又收到新的连击消息：顺延到新的静默截止时间，不提前结算。
        if (this._now() < combo.deadline) {
            this.scheduleGiftComboSettle(groupKey);
            return null;
        }
        this.giftCombos.delete(groupKey);
        // 结算信息交给上层打一条汇总日志：连击期间不再逐条打印，
        // 长按连送几百次也只留一行，同时能看出真实合并了多少条事件。
        const summary = {
            uid: combo.msg.uid,
            nickname: cleanText(combo.msg && combo.msg.nn, 20),
            giftName: cleanText(combo.msg && combo.msg.gift_name, 20),
            count: combo.count,
            amount: combo.amountCents / 100,
            merged: combo.merged
        };
        let result;
        if (!this.isSenderReady()) {
            this.stats.giftNotLoggedInSkipped += 1;
            result = { action: "notLoggedIn" };
        } else {
            result = this.enqueueGiftThanks(combo);
        }
        result.summary = summary;
        if (combo.serverCombo) {
            // 收到进度不等于感谢已入队。未达门槛、未登录或队列满都不算首次感谢。
            this.serverGiftSequences.delete(groupKey);
            this.serverGiftSequences.set(groupKey, {
                highestTimes: combo.highestTimes,
                lastQueuedTimes: result.action === "giftQueued" ? combo.highestTimes : combo.lastQueuedTimes,
                count: combo.count,
                amountCents: combo.amountCents
            });
            while (this.serverGiftSequences.size > 5000) {
                this.serverGiftSequences.delete(this.serverGiftSequences.keys().next().value);
            }
        }
        this.onGiftSettled(result);
        return result;
    }

    enqueueGiftThanks({ msg, amountCents, count: giftCount, payId, serverCombo, lastQueuedTimes }) {
        const total = amountCents / 100;
        if (!Number.isSafeInteger(amountCents) || amountCents < this.giftThankMinCents) {
            this.stats.giftBelowThreshold += 1;
            return { action: "belowThreshold", total };
        }
        const now = this._now();

        // 有序列的礼物已按服务端进度去重，支付单缺失或不变也不应误拦续送。
        let cooldownKey;
        if (!serverCombo && this.giftThankCooldownMs > 0) {
            cooldownKey = [String(msg.uid ?? ""), String(msg.gfid ?? ""), payId].filter(Boolean).join("|");
            const cooldownAt = this.lastGiftThankByUserGift.get(cooldownKey);
            if (cooldownAt != null && now - cooldownAt < this.giftThankCooldownMs) {
                this.stats.giftCooldownSkipped += 1;
                return { action: "cooldown", total: total };
            }
        }

        const thanksMsg = Object.assign({}, msg, { gfcnt: giftCount });
        const item = {
            kind: "gift",
            text: buildGiftThanks(thanksMsg, serverCombo && lastQueuedTimes > 0),
            detail: "uid=" + msg.uid + " gift=" + (cleanText(msg.gift_name, 20) || "礼物") +
                " x" + giftCount + " total=" + formatMoney(total),
            uid: msg.uid,
            total: total,
            count: giftCount
        };
        if (!this.push(item)) {
            return { action: "queueFull", total: total };
        }
        if (cooldownKey !== undefined) {
            this.lastGiftThankByUserGift.set(cooldownKey, now);
            this.pruneGiftCooldown(now);
        }
        this.stats.giftQueued += 1;
        this.pruneDedupe(now);
        return { action: "giftQueued", item: item };
    }

    pruneDedupe(now) {
        if (this.lastWelcomeByUid.size < 1000) return;
        for (const [uid, at] of this.lastWelcomeByUid) {
            if (now - at >= this.dedupeWindowMs) this.lastWelcomeByUid.delete(uid);
        }
    }

    pruneGiftCooldown(now) {
        if (this.lastGiftThankByUserGift.size < 1000) return;
        for (const [key, at] of this.lastGiftThankByUserGift) {
            if (now - at >= this.giftThankCooldownMs) this.lastGiftThankByUserGift.delete(key);
        }
    }

    clearGiftCombos() {
        for (const combo of this.giftCombos.values()) {
            if (combo.timer != null) this._clearTimer(combo.timer);
        }
        this.giftCombos.clear();
    }
}

module.exports = {
    WelcomeGate,
    buildWelcome,
    buildGiftThanks,
    getWelcomeBlacklistHit,
    cleanText,
    formatMoney,
    positiveInt,
    nonNegativeInt,
    nonNegativeNumber,
    giftThankEnabled
};
