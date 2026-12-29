// 欢迎 / 礼物感谢的纯逻辑层：不联网、不读环境变量，方便直接单测。
// welcome-bot.js 只负责接线（连接虎牙、发送弹幕），这里负责判定与去重。

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// 0 合法的场景（冷却这类可关闭的开关）单独用一个不吞 0 的解析器。
function nonNegativeInt(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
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

function buildGiftThanks(msg) {
    const nickname = cleanText(msg.nn, 20) || "用户" + String(msg.uid || "").slice(-4);
    const giftName = cleanText(msg.gift_name, 20) || "礼物";
    const count = positiveInt(msg.gfcnt, 1);
    return "感谢 " + nickname + " 赠送 " + giftName + " ×" + count + "！";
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

class WelcomeGate {
    constructor(options) {
        const opt = options || {};
        this.dedupeWindowMs = positiveInt(opt.dedupeWindowMs, 5 * 60 * 1000);
        this.giftDedupeWindowMs = positiveInt(opt.giftDedupeWindowMs, 5000);
        this.giftThankCooldownMs = nonNegativeInt(opt.giftThankCooldownMs, 15000);
        this.giftComboWindowMs = positiveInt(opt.giftComboWindowMs, 5000);
        this.giftThankMinTotal = Number(opt.giftThankMinTotal) > 0 ? Number(opt.giftThankMinTotal) : 66;
        this.minNobleLevel = positiveInt(opt.minNobleLevel, 4);
        this.maxQueue = positiveInt(opt.maxQueue, 20);
        this.blacklist = Array.isArray(opt.blacklist) ? opt.blacklist : [];
        this.skipSelf = opt.skipSelf === true;
        this.selfUid = opt.selfUid == null ? "" : String(opt.selfUid);
        this.isSenderReady = typeof opt.isSenderReady === "function" ? opt.isSenderReady : () => true;
        this.onQueue = typeof opt.onQueue === "function" ? opt.onQueue : () => {};
        this.debug = opt.debug === true;

        this.lastWelcomeByUid = new Map();
        this.lastGiftThanksByKey = new Map();
        this.lastGiftThankByUserGift = new Map();
        this.giftCombos = new Map();
        this.giftComboGenerations = new Map();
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
            this.stats.queueDropped += 1;
            return { action: "queueFull", uid: msg.uid };
        }
        this.lastWelcomeByUid.set(uidKey, now);
        this.stats.welcomeQueued += 1;
        this.pruneDedupe(now);
        return { action: "welcomeQueued", item: item };
    }

    handleGift(msg) {
        this.stats.giftEvents += 1;

        const total = Math.round((Number(msg.price_total) || 0) * 100) / 100;
        // 连击中的单条消息可能只有 1 元、本组累计也还没过门槛；这类事件不能提前丢弃，
        // 必须先按支付单合并，等静默窗口结束后用本组最终数量再判断金额。
        const combo = this.beginGiftCombo(msg);
        if (combo) {
            const prevCount = Number(combo.combo.count) || 0;
            const msgCount = positiveInt(msg.gfcnt, 1);
            if (msgCount >= prevCount) {
                combo.combo.msg = msg;              // 用最新一条的昵称 / 作品名
                combo.combo.count = msgCount;       // 连击数量取本组最大值
                const unit = Number(msg.price_big) || Number(msg.price_total) || 0;
                if (unit > 0) combo.combo.amount = msgCount * unit;
            }
            // 不同礼物档位单价可能不同，取实际到手金额的较大者。
            const reported = Number(msg.price_total) || 0;
            if (reported > combo.combo.amount) combo.combo.amount = reported;
            combo.gen.at = this._now();
            this.stats.giftComboMerged += 1;
            this.scheduleGiftComboSettle(combo.key);
            return { action: "combo", total: total };
        }

        if (!Number.isFinite(total) || total < this.giftThankMinTotal) {
            this.stats.giftBelowThreshold += 1;
            return { action: "belowThreshold", total: total };
        }

        if (!this.isSenderReady()) {
            this.stats.giftNotLoggedInSkipped += 1;
            return { action: "notLoggedIn", total: total };
        }

        return this.enqueueGiftThanks(msg, total, positiveInt(msg.gfcnt, 1));
    }

    beginGiftCombo(msg) {
        const payId = String(msg.pay_id || "").trim();
        if (!payId) return null;
        const now = this._now();
        const key = payId + "|" + String(msg.uid == null ? "" : msg.uid) + "|" + String(msg.gfid);
        let gen = this.giftComboGenerations.get(key);
        if (!gen) {
            gen = { id: 1, at: now };
            this.giftComboGenerations.set(key, gen);
        }
        const groupKey = String(msg.group_key || key);
        const existing = this.giftCombos.get(groupKey);
        if (existing && existing.generationId === gen.id) {
            return { key: groupKey, combo: existing, gen: gen };
        }
        const fresh = {
            key: groupKey,
            uid: msg.uid,
            payId: payId,
            generationId: gen.id,
            msg: msg,
            count: positiveInt(msg.gfcnt, 1),
            amount: Number(msg.price_total) || 0,
            deadline: now + this.giftComboWindowMs,
            timer: null
        };
        this.giftCombos.set(groupKey, fresh);
        return { key: groupKey, combo: fresh, gen: gen };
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
        if (!this.isSenderReady()) {
            this.stats.giftNotLoggedInSkipped += 1;
            return null;
        }
        return this.enqueueGiftThanks(combo.msg, combo.amount, combo.count);
    }

    enqueueGiftThanks(msg, amount, count) {
        const total = Math.round((Number(amount == null ? msg.price_total : amount) || 0) * 100) / 100;
        const giftCount = positiveInt(count == null ? msg.gfcnt : count, 1);
        if (!Number.isFinite(total) || total < this.giftThankMinTotal) {
            this.stats.giftBelowThreshold += 1;
            return { action: "belowThreshold", total: total };
        }

        const giftKey = String(msg.id || "") || [msg.uid, msg.gfid, giftCount, total].join("|");
        const now = this._now();
        const lastAt = this.lastGiftThanksByKey.get(giftKey);
        if (lastAt != null && now - lastAt < this.giftDedupeWindowMs) {
            this.stats.giftDuplicateSkipped += 1;
            return { action: "duplicate", total: total };
        }

        // 连击合并已保证同一支付单只结算一次；这里的冷却只兜底
        // “同一用户同一礼物极短时间连续刷屏”，超过冷却的独立送礼会分别感谢。
        // 键里带上支付单：同一支付单的重复结算不会互相压制，跨支付单各自计时。
        // 没有 pay_id 时退化为 uid|gfid，保留旧的兜底行为。
        const cooldownKey = [
            String(msg.uid == null ? "" : msg.uid),
            String(msg.gfid == null ? "" : msg.gfid),
            String(msg.pay_id || "").trim()
        ].filter(Boolean).join("|");
        if (this.giftThankCooldownMs > 0) {
            const cooldownAt = this.lastGiftThankByUserGift.get(cooldownKey);
            if (cooldownAt != null && now - cooldownAt < this.giftThankCooldownMs) {
                this.stats.giftCooldownSkipped += 1;
                return { action: "cooldown", total: total };
            }
        }

        const thanksMsg = Object.assign({}, msg, { gfcnt: giftCount });
        const item = {
            kind: "gift",
            text: buildGiftThanks(thanksMsg),
            detail: "uid=" + msg.uid + " gift=" + (cleanText(msg.gift_name, 20) || "礼物") +
                " x" + giftCount + " total=" + formatMoney(total),
            uid: msg.uid,
            total: total,
            count: giftCount
        };
        if (!this.push(item)) {
            this.stats.queueDropped += 1;
            return { action: "queueFull", total: total };
        }
        this.lastGiftThanksByKey.set(giftKey, now);
        this.lastGiftThankByUserGift.set(cooldownKey, now);
        this.stats.giftQueued += 1;
        this.pruneDedupe(now);
        this.pruneGiftDedupe(now);
        this.pruneGiftCooldown(now);
        return { action: "giftQueued", item: item };
    }

    pruneDedupe(now) {
        if (this.lastWelcomeByUid.size < 1000) return;
        for (const [uid, at] of this.lastWelcomeByUid) {
            if (now - at >= this.dedupeWindowMs) this.lastWelcomeByUid.delete(uid);
        }
    }

    pruneGiftDedupe(now) {
        if (this.lastGiftThanksByKey.size < 1000) return;
        for (const [key, at] of this.lastGiftThanksByKey) {
            if (now - at >= this.giftDedupeWindowMs) this.lastGiftThanksByKey.delete(key);
        }
    }

    pruneGiftCooldown(now) {
        if (this.lastGiftThankByUserGift.size >= 1000) {
            for (const [key, at] of this.lastGiftThankByUserGift) {
                if (now - at >= this.giftThankCooldownMs) this.lastGiftThankByUserGift.delete(key);
            }
        }
        if (this.giftComboGenerations.size >= 1000) {
            const staleBefore = now - this.giftComboWindowMs * 4;
            for (const [key, gen] of this.giftComboGenerations) {
                if ((gen.at || 0) < staleBefore) this.giftComboGenerations.delete(key);
            }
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
    nonNegativeInt
};
