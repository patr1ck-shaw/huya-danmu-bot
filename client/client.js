const ws = require('ws');
const md5 = require('md5');
const events = require('events');
const to_arraybuffer = require('to-arraybuffer');
const { Taf, TafMx, HUYA, List } = require('../util/lib');
const log = require('../util/log4jsUtil');
const { collectRows, isKnownPrice, mergeCatalog } = require('../lib/gift-catalog');
const { loadRoomInfo, RoomInfoError } = require('../lib/room-info');
const timeout = 300 * 1000;
const ping_interval = 30 * 1000;
const heartbeat_interval = 60 * 1000;
const fresh_gift_interval = 5 * 60 * 1000;

// 单个模板只覆盖部分礼物。冲突字段按此顺序选择：MIRROR > HUYAAPP > PC。
const GIFT_LIST_TEMPLATES = [
    HUYA.EClientTemplateType.TPL_MIRROR,
    HUYA.EClientTemplateType.TPL_HUYAAPP,
    HUYA.EClientTemplateType.TPL_PC
];
const GIFT_LIST_RESPONSE_TIMEOUT_MS = 5000;
const GIFT_LIST_RETRY_INTERVAL_MS = 60 * 1000;
const MAX_PENDING_GIFT_MSGS = 200;

// 守护开通、续费、升级只认 1020001，跳过目录占位礼物，避免重复感谢。
const GUARD_GIFT_IDS = new Set([21111, 21113, 21115, 21117, 21119, 21121]);

// AI 礼物由“基础价格档位”+“每日变化的作品 ID”两类 6501 事件组成。
// 只固定四个基础档位用于查价；300xxxxx 是作品事件，不能单独计价。
const AI_PRICE_GIFT_PRICES = {
    "30273": 52,
    "30281": 131.4,
    "30283": 520,
    "30285": 1000
};
const AI_PRICE_GIFT_IDS = new Set(Object.keys(AI_PRICE_GIFT_PRICES));
const AI_DYNAMIC_GIFT_ID_RE = /^300\d{5,}$/;

class client extends events{
    constructor() {
        super();
        this.isRun = true;
        this.isLogin = false;
        this.url = "";
        this.platform_id = "";
        this.room_id = "";
        this.nickname = "";
        this.clientName = "";
        this.cookies = "";
        this._client = null;
        this._gift_info = Object.create(null);
        this._gift_list_batch = null;
        this._gift_request_id = 0;
        this._gift_event_seq = 0;
        this._pending_gift_msgs = [];
        this._pending_gift_timer = null;
        this._unknown_gift_log_at = new Map();
        this._itemParseWarnAt = new Map();
        this.startTime = Date.now();
        this._chat_list = new List();
        this.bar_list = new Array();
        this._emitter = new events.EventEmitter();
        this._emitter.on('1020001', (msg, frameId) => this._handle_guard_notice(msg, frameId));
    }

    exit(){
        this.isRun = false;
        this.isLogin = false;
        this._roomLookup?.abort();
        // 先停掉所有业务定时器，避免 close 握手期间继续刷新目录或处理礼物。
        clearInterval(this._ping_timer);
        clearInterval(this._heartbeat_timer);
        clearInterval(this._fresh_gift_list_timer);
        clearTimeout(this._gift_list_batch?.timer);
        this._gift_list_batch = null;
        clearTimeout(this._pending_gift_timer);
        this._pending_gift_timer = null;
        this._pending_gift_msgs.length = 0;
        const socket = this._client;
        socket?.close?.();
    }

    loginSuccess(){
        log.info(this.getInfo()+"登录成功");
    }

    getInfo() {
        let info = this.clientName+";平台="+this.platform_id+";房间="+this.room_id+";";
        if(this.nickname){
            info += "账号="+this.nickname+";";
        }
        return info;
    }

    loginFail(){
        log.info(this.getInfo()+"登录失败");
    }

    async start(){
        if (this._starting || this._client) return false;
        this._starting = true;
        this.isRun = true;
        const lookup = new AbortController();
        this._roomLookup = lookup;
        try {
            this._info = await this._get_chat_info(lookup.signal);
            if (lookup.signal.aborted) return false;
            this._main_user_id = new HUYA.UserId();
            this._main_user_id.lUid = this._info.yyuid;
            this._main_user_id.sHuYaUA = "webh5&1.0.0&websocket";
            this.startTime = Date.now();
            this._start_ws();
            return true;
        } catch (err) {
            if (lookup.signal.aborted) return false;
            this.isRun = false;
            this.isLogin = false;
            const reason = err instanceof RoomInfoError ? err : {
                code: 'WS_INIT', message: '无法初始化 WebSocket 连接'
            };
            log.error(`${this.getInfo()}启动失败 [${reason.code}] ${reason.message}`);
            this.emit('close', reason);
            return false;
        } finally {
            this._roomLookup = null;
            this._starting = false;
        }
    }

    _start_ws() {
        let self = this;
        this._client = new ws(this.url || 'wss://cdnws.api.huya.com', {
            perMessageDeflate: false,
            handshakeTimeout: timeout
        });
        this._client.on('open', () => {
            if (process.env.HUYA_DEBUG) console.log('[debug] ws open');
            clearInterval(this._ping_timer);
            clearInterval(this._heartbeat_timer);
            clearInterval(this._fresh_gift_list_timer);
            if(this.clientName == "接收线程"){
                this._get_gift_list();
                this._get_chat_list();
                this._fresh_gift_list_timer = setInterval(this._get_gift_list.bind(this), fresh_gift_interval)
            }else{
                this._login();
            }
            this.sendPingReq();
            this._ping_timer = setInterval(this.sendPingReq.bind(this), ping_interval)
            this._connect()
        })
        this._client.on('error', err => {
            log.error(this.getInfo()+"房间出错", err)
            // this.emit('error', err)
        })
        this._client.on('unexpected-response', (req, res) => {
            if (process.env.HUYA_DEBUG) console.log('[debug] unexpected-response', res.statusCode, res.statusMessage);
        })
        this._client.on('close', async (code, reason) => {
            if (process.env.HUYA_DEBUG) console.log('[debug] ws close', code, reason && reason.toString());
            if(this.isRun){
                log.info(this.getInfo()+"线程非正常关闭");
            }else{
                log.info(this.getInfo()+"线程关闭");
            }
            this.isRun = false;
            this.isLogin = false;
            this._stop();
            this.emit('close');
        })
        this._client.on('message', data => {
            if (process.env.HUYA_DEBUG) {
                try {
                    const dbg = new Taf.JceInputStream(to_arraybuffer(data));
                    const dbgCmd = new HUYA.WebSocketCommand();
                    dbgCmd.readFrom(dbg);
                    console.log('[debug] frame len=', data.length, 'iCmdType=', dbgCmd.iCmdType);
                } catch (e) {
                    console.log('[debug] frame len=', data.length, 'parse-error=', e.message);
                }
            }
            this._on_mes(data);
        })
        this._emitter.on("8006", msg => {
            const msg_obj = {
                type: 'online',
                time: new Date().getTime(),
                count: msg.iAttendeeCount
            }
            this.emit('message', msg_obj)
        })
        //弹幕
        this._emitter.on("1400", msg => {
            let nl = 0;
            if(msg.vDecorationPrefix && msg.vDecorationPrefix.value){
                for(let item of msg.vDecorationPrefix.value){
                    if(item.iAppId == "10200"){
                        let nobleBase = new HUYA.NobleBase();
                        nobleBase.readFrom(new Taf.JceInputStream(item.vData.buffer));
                        nl = nobleBase.iLevel;
                    }
                }
            }
            let id = md5(JSON.stringify(msg));
            const msg_obj = {
                id: id,
                type: 'chatmsg',
                room_id: self.room_id,
                timestamp: new Date().getTime()+"",
                uid: msg.tUserInfo.lUid+"",
                nn: msg.tUserInfo.sNickName,
                ic: msg.tUserInfo.ic,
                nl: nl,
                txt: msg.sContent
            };
            this.emit('message', msg_obj)
        });
        //送礼
        this._emitter.on("6501", (msg, frameId) => {
            // 礼物元数据可能还没加载完成，先缓存，等 getPropsList 回来再处理。
            this._handle_gift_msg(msg, frameId);
        });
        //贵族进场
        this._emitter.on("6110", msg => {
            let id = md5(JSON.stringify(msg));
            let msg_obj = {
                id: id,
                type: 'enter',
                room_id: self.room_id,
                timestamp: new Date().getTime()+"",
                uid: msg.lUid+"",
                nn: msg.sNickName,
                ic: msg.sLogoURL,
                nl: msg.tNobleInfo.iNobleLevel,
                nl_name: msg.tNobleInfo.sNobleName
            };
            this.emit('message', msg_obj)
        });
        //贵宾变化
        this._emitter.on("6210", msg => {
            if(msg.iCount === msg.iTotal
                && msg.iCount === msg.vVipBarItem.value.length
                && msg.vVipBarItem.value.length > 0
                && this.bar_list.length > 0
                && this.bar_list.length <= 100){
                //没有分页的贵宾数据，进行对比
                for(let i of msg.vVipBarItem.value){
                    if(i.tNobleInfo.iNobleLevel != 0){
                        continue;
                    }
                    let flag = true;
                    for(let j of this.bar_list){
                        if(i.lUid === j.lUid){
                            flag = false;
                            break;
                        }
                    }
                    if(flag){
                        let id = md5(JSON.stringify(msg));
                        let msg_obj = {
                            id: id,
                            type: 'enter',
                            room_id: self.room_id,
                            timestamp: new Date().getTime()+"",
                            uid: i.lUid+"",
                            nn: i.sNickName,
                            ic: i.sLogo,
                            nl: i.tNobleInfo.iNobleLevel,
                            nl_name: i.tNobleInfo.sNobleName
                        };
                        this.emit('message', msg_obj);
                        break;
                    }
                }
            }
            this.bar_list = msg.vVipBarItem.value;
        });
        this._emitter.on("sendMessage", msg => this._handle_send_response(msg));
        this._emitter.on("getSequence", msg => {
            this.emit('getSequence', msg);
        });
        this._emitter.on("consumeGift", msg => {
            log.info("送礼响应状态:", msg.iPayRespCode);
        });
    }

    _handle_send_response(msg) {
        const status = msg?.iStatus;
        const ok = status === 0 || status === '0';
        const toast = String(msg?.sToast ?? '').trim();
        // 普通成功回执不刷屏；平台提示和异常状态仍需保留，便于排查未显示的弹幕。
        if (ok && !toast && process.env.HUYA_DEBUG !== '1') return;
        const message = this.getInfo() + '虎牙发送响应 status=' + (status ?? '未知') + (toast ? ' 提示=' + toast : '');
        if (ok) log.info(message);
        else log.error(message);
    }

    _build_gift_msg(msg, gift, frameId) {
        let nl = 0;
        if (msg.vDecorationPrefix && msg.vDecorationPrefix.value) {
            for (let item of msg.vDecorationPrefix.value) {
                if (item.iAppId == "10200") {
                    let nobleBase = new HUYA.NobleBase();
                    nobleBase.readFrom(new Taf.JceInputStream(item.vData.buffer));
                    nl = nobleBase.iLevel;
                }
            }
        }
        const frameKey = String(frameId ?? '');
        // 无服务端帧 ID 时无法判断是否重放，不用内容相同来推断是同一笔。
        const id = /^[1-9]\d*$/.test(frameKey)
            ? 'ws:' + frameKey
            : 'local:' + (++this._gift_event_seq);
        // 连击进度：虎牙会在连击过程中推送“本组累计数量”（如 10→20→30），
        // 这类中间消息不能被当成多笔独立送礼反复感谢。
        // 帧 ID 用于事件去重；支付单用于区分累计流。
        const payId = typeof msg.strPayId === 'string' ? msg.strPayId.trim() : '';
        const groupTotal = Number(msg.iItemCountByGroup) || 0;
        // 连击增量消息会重复同一份 strPayId，也可能逐步增加 iItemCountByGroup；
        // 所以分组键只用 支付单/用户/礼物 三个稳定字段，不能把数量加进去。
        const groupKey = payId + "|" + String(msg.lSenderUid) + "|" + String(msg.iItemType);
        return {
            id: id,
            type: 'dgb',
            room_id: this.room_id,
            timestamp: new Date().getTime() + "",
            uid: msg.lSenderUid + "",
            nn: msg.sSenderNick,
            ic: msg.iSenderIcon,
            nl: nl,
            gfid: msg.iItemType,
            gfcnt: msg.iItemCount,
            gift_name: gift.name,
            gift_icon: gift.icon,
            price_big: gift.price,
            price_total: msg.iItemCount * gift.price,
            pay_id: payId,
            combo_status: msg.iComboStatus,
            combo_seq: msg.lComboSeqId == null ? '' : String(msg.lComboSeqId),
            combo_times: msg.iItemGroup,
            group_total: groupTotal,
            group_uid: String(msg.lSenderUid) + "|" + String(msg.iItemType),
            group_key: groupKey
        };
    }

    _emit_gift_msg(msg, gift, frameId) {
        this.emit('message', this._build_gift_msg(msg, gift, frameId));
    }

    _resolve_gift(msg) {
        const gfid = String(msg.iItemType);
        const messageName = typeof msg.sPropsName === 'string' ? msg.sPropsName.trim() : '';
        const catalogGift = this._gift_info[gfid];

        // AI 基础档位的价格不随每日变化的作品 ID 变化；优先使用广播包里的
        // 作品名，目录只作为名称/图标回退。目录缺失时使用已验证的档位价。
        if (AI_PRICE_GIFT_IDS.has(gfid)) {
            const price = AI_PRICE_GIFT_PRICES[gfid];
            if (Number.isFinite(price) && price > 0) {
                return {
                    name: messageName || (catalogGift && catalogGift.name) || "AI礼物",
                    price: price,
                    icon: (catalogGift && catalogGift.icon) || null
                };
            }
        }

        // 普通礼物优先取目录名称和价格。
        const price = catalogGift?.price;
        if (!isKnownPrice(price)) return null;
        return {
            name: catalogGift?.name || messageName || ("礼物" + gfid),
            price,
            icon: catalogGift?.icon || null
        };
    }

    _handle_guard_notice(msg, frameId) {
        // 只处理 ENT_NEW，不把进场或残缺通知当作消费。续费和升级均感谢，
        // 对非首次开通按等级变化选用文案，不把未经验证的 iOpType 当作操作枚举。
        if (this.clientName !== '接收线程' || msg.eNoticeType !== 0 ||
            msg.iLastLevel < 0 || msg.iLevel <= 0 || msg.iLevel < msg.iLastLevel) return;
        const action = msg.iLastLevel === 0 ? '开通' : msg.iLevel > msg.iLastLevel ? '升级' : '续费';
        if (msg.iOpenDays <= 0 && action !== '升级') return;
        if (!this._info?.yyuid || String(msg.lUid) !== String(this._info.yyuid)) return;
        const uid = String(msg.lGuardianUid);
        const nn = msg.sGuardianNick.trim();
        if (!/^[1-9]\d*$/.test(uid) || uid === String(msg.lUid) || !nn) return;
        const name = /^(初爱|超级|至尊)守护$/.test(msg.sGuardName) ? msg.sGuardName : '守护';
        const count = Math.max(0, Math.floor(msg.iOpenDays / 30));
        const eventId = Number(msg.lEndTime) > 0 ? 'end:' + msg.lEndTime :
            (frameId && String(frameId) !== '0' ? 'frame:' + frameId : 'days:' + msg.iOpenDays);
        this.emit('message', {
            type: 'guardOpen', uid, nn, name, count, action,
            id: [uid, name, action, msg.iLevel, eventId].join('|')
        });
    }

    _handle_gift_msg(msg, frameId) {
        if (GUARD_GIFT_IDS.has(Number(msg.iItemType))) return;
        // 300xxxxx 是 AI 每日作品事件，不携带价格，不能单独生成感谢。
        // 价格和数量只从 30273/30281/30283/30285 基础档位事件读取，
        // 因而无论两类事件谁先到，都不会重复计费或触发两次感谢。
        if (AI_DYNAMIC_GIFT_ID_RE.test(String(msg.iItemType))) {
            if (process.env.HUYA_DEBUG) {
                console.log('[debug] 忽略 AI 动态作品事件 gfid=' + msg.iItemType +
                    ' name=' + (msg.sPropsName || '?'));
            }
            return;
        }

        const gift = this._resolve_gift(msg);
        if (gift) {
            this._emit_gift_msg(msg, gift, frameId);
            return;
        }
        // 名称不代表已知价格；不发 0 价给感谢 gate。每条最多等 5 秒，队列最多 200 条。
        if (this._pending_gift_msgs.length >= MAX_PENDING_GIFT_MSGS) {
            this._log_unknown_gift(msg);
            return;
        }
        const now = Date.now();
        this._pending_gift_msgs.push({ msg, frameId, expiresAt: now + GIFT_LIST_RESPONSE_TIMEOUT_MS });
        // 允许新礼物触发提前查询，但每分钟至多一次，不让未知消息造成持续刷新。
        if (this._client?.readyState === ws.OPEN &&
            now - (this._gift_list_started_at ?? -Infinity) >= GIFT_LIST_RETRY_INTERVAL_MS) {
            this._get_gift_list(now);
        }
        this._schedule_pending_gift_flush();
    }

    _log_unknown_gift(msg) {
        const gfid = String(msg.iItemType);
        const now = Date.now();
        const last = this._unknown_gift_log_at.get(gfid) || 0;
        if (now - last < 60 * 1000) return;
        this._unknown_gift_log_at.set(gfid, now);
        log.error("不识别的礼物 gfid=" + gfid + " name=" + (msg.sPropsName || "?") + " count=" + msg.iItemCount + " room=" + this.room_id);
    }

    _schedule_pending_gift_flush() {
        if (this._pending_gift_timer || !this._pending_gift_msgs.length) return;
        const delay = Math.max(0, this._pending_gift_msgs[0].expiresAt - Date.now());
        this._pending_gift_timer = setTimeout(() => this._flush_pending_gift_msgs(), delay);
        this._pending_gift_timer.unref?.();
    }

    _flush_pending_gift_msgs(now = Date.now()) {
        if (!this.isRun) {
            this._pending_gift_msgs.length = 0;
            this._pending_gift_timer = null;
            return;
        }
        clearTimeout(this._pending_gift_timer);
        this._pending_gift_timer = null;
        // 若两个计时器在同一时刻到期，先提交目录快照，再尝试解出等待中的礼物。
        const batch = this._gift_list_batch;
        if (batch && now >= batch.expiresAt) {
            this._publish_gift_list(batch);
            return;
        }
        const pending = this._pending_gift_msgs.splice(0);
        for (const entry of pending) {
            const { msg, frameId, expiresAt } = entry;
            const gift = this._resolve_gift(msg);
            if (gift && now <= expiresAt) {
                this._emit_gift_msg(msg, gift, frameId);
            } else if (now < expiresAt) {
                this._pending_gift_msgs.push(entry);
            } else {
                this._log_unknown_gift(msg);
            }
        }
        this._schedule_pending_gift_flush();
    }

    _publish_gift_list(batch) {
        if (this._gift_list_batch !== batch) return;
        clearTimeout(batch.timer);
        this._gift_list_batch = null;
        const ranked = GIFT_LIST_TEMPLATES.map(template => batch.replies.get(template) || new Map());
        if (batch.replies.size || batch.anonymous.size) {
            this._gift_info = mergeCatalog(this._gift_info, ranked, batch.anonymous);
        }
        this._flush_pending_gift_msgs(Math.min(Date.now(), batch.expiresAt));
    }

    _receive_gift_list(msg, requestId) {
        const batch = this._gift_list_batch;
        const items = msg?.vPropsItemList?.value;
        if (!batch || !Array.isArray(items)) return;
        if (Date.now() >= batch.expiresAt) {
            this._publish_gift_list(batch);
            return;
        }
        if (requestId === 0) {
            // 尚未验证线上是否回显 ID。旧网关若回 0，不能判断模板或辨别跨批迟到；
            // 仅作为本窗口的低优先级补缺数据，既不覆盖缓存，也不计入完成度。
            collectRows(batch.anonymous, items);
            return;
        }
        const template = batch.requests.get(requestId);
        if (template === undefined || batch.replies.has(template)) return;
        const rows = new Map();
        collectRows(rows, items);
        batch.replies.set(template, rows);
        if (batch.replies.size === GIFT_LIST_TEMPLATES.length) this._publish_gift_list(batch);
    }

    _get_gift_list(now = Date.now()) {
        if (this._gift_list_batch) return;
        this._gift_list_started_at = now;
        const batch = {
            requests: new Map(),
            replies: new Map(),
            anonymous: new Map(),
            expiresAt: now + GIFT_LIST_RESPONSE_TIMEOUT_MS
        };
        this._gift_list_batch = batch;
        batch.timer = setTimeout(() => this._publish_gift_list(batch), GIFT_LIST_RESPONSE_TIMEOUT_MS);
        batch.timer.unref?.();
        for (const templateType of GIFT_LIST_TEMPLATES) {
            // Taf.Wup 的无参 setRequestId 不会生成可用的全局序列；显式设置正的 Int32。
            this._gift_request_id = this._gift_request_id % 0x7fffffff + 1;
            batch.requests.set(this._gift_request_id, templateType);
            const prop_req = new HUYA.GetPropsListReq();
            prop_req.tUserId = this._main_user_id;
            prop_req.iTemplateType = templateType;
            prop_req.lPresenterUid = (this._info && this._info.yyuid) || 0;
            this._send_wup("PropsUIServer", "getPropsList", prop_req, this._gift_request_id);
        }
    }

    _send_command(command) {
        const socket = this._client;
        if (!this.isRun || !socket || socket.readyState !== ws.OPEN) {
            const err = new Error('WebSocket is not open');
            err.code = 'WS_NOT_OPEN';
            if (this.listenerCount('error') > 0) this.emit('error', err);
            else log.error(this.getInfo() + '发送命令跳过 [WS_NOT_OPEN]');
            return false;
        }
        try {
            const stream = new Taf.JceOutputStream();
            command.writeTo(stream);
            socket.send(stream.getBuffer());
            return true;
        } catch (err) {
            if (this.listenerCount('error') > 0) this.emit('error', err);
            else log.error(this.getInfo() + '发送命令失败', err?.message || err);
            return false;
        }
    }

    _get_chat_list() {
        const request = new HUYA.WSRegisterGroupReq();
        request.vGroupId.value.push("live:" + this._info.yyuid);
        request.vGroupId.value.push("chat:" + this._info.yyuid);
        const payload = new Taf.JceOutputStream();
        request.writeTo(payload);
        if (process.env.HUYA_DEBUG) console.log('[debug] register groups=', request.vGroupId.value, 'bytes=', payload.getBuffer().length);
        const command = new HUYA.WebSocketCommand();
        command.iCmdType = HUYA.EWebSocketCommandType.EWSCmdC2S_RegisterGroupReq;
        command.vData = payload.getBinBuffer();
        return this._send_command(command);
    }

    _login(){
        const request = new HUYA.WSVerifyCookieReq();
        request.lUid = parseInt(this._get_cookie_value("yyuid"));
        request.sUA = "webh5&2004231432&websocket";
        request.sCookie = this._cookie_convert();
        request.sGuid = "";
        const payload = new Taf.JceOutputStream();
        request.writeTo(payload);
        const command = new HUYA.WebSocketCommand();
        command.iCmdType = HUYA.EWebSocketCommandType.EWSCmdC2S_VerifyCookieReq;
        command.vData = payload.getBinBuffer();
        return this._send_command(command);
    }

    _get_chat_info(signal) {
        return loadRoomInfo(this.room_id, { signal });
    }

    _on_mes(data) {
        if (!this.isRun) return;
        try {
            data = to_arraybuffer(data);
            let stream = new Taf.JceInputStream(data);
            let command = new HUYA.WebSocketCommand();
            command.readFrom(stream);
            switch (command.iCmdType) {
                case HUYA.EWebSocketCommandType.EWSCmd_WupRsp:
                    try{
                        let wup = new Taf.Wup()
                        wup.decode(command.vData.buffer)
                        // OnUserHeartBeat 等空响应方法不带 tRsp，属正常情况，不能记 error。
                        // 未登记到 WupMapping 的方法名也无法构造结构体，直接跳过。
                        const mapCls = TafMx.WupMapping[wup.sFuncName]
                        if (!mapCls) {
                            if (process.env.HUYA_DEBUG) console.log('[debug] 未登记的 wup 响应:', wup.sFuncName)
                            break
                        }
                        // Taf.Map 的 size 是方法，不是数值属性；兼容不同实现的 size 属性。
                        const responseSize = typeof wup.newdata?.size === 'function'
                            ? wup.newdata.size()
                            : Number(wup.newdata?.size || 0);
                        if (!wup.newdata || responseSize === 0) {
                            if (process.env.HUYA_DEBUG) console.log('[debug] 空 wup 响应:', wup.sFuncName)
                            break
                        }
                        // 正常 WUP 响应统一把结构体放在 tRsp；没有该字段的 ACK/空响应不应当读结构体。
                        if (!wup.newdata.get('tRsp')) {
                            if (process.env.HUYA_DEBUG) console.log('[debug] wup 响应无 tRsp:', wup.sFuncName)
                            break
                        }
                        const isGiftList = wup.sFuncName === 'getPropsList';
                        let map = new mapCls()
                        wup.readStruct('tRsp', map, mapCls)
                        if (isGiftList) {
                            this._receive_gift_list(map, wup.getRequestId());
                        } else {
                            this._emitter.emit(wup.sFuncName, map)
                        }
                        } catch (e) {
                            const method = wup?.sFuncName || 'unknown';
                            const message = e?.message || String(e);
                            const now = Date.now();
                            const key = method + ':' + message;
                            const lastWarn = this._itemParseWarnAt.get(key) || 0;
                            if (now - lastWarn >= 60 * 1000) {
                                this._itemParseWarnAt.set(key, now);
                                log.error(`返回方法处理异常 method=${method}: ${message}`);
                            }
                        }
                    break
                case HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq:
                    stream = new Taf.JceInputStream(command.vData.buffer);
                    let msg = new HUYA.WSPushMessage();
                    msg.readFrom(stream);
                    if (process.env.HUYA_DEBUG) console.log('[debug] cmd7 uri=', msg.iUri, typeof msg.iUri, 'msgBytes=', msg.sMsg && msg.sMsg.buffer && msg.sMsg.buffer.length);
                    stream = new Taf.JceInputStream(msg.sMsg.buffer);
                    if (TafMx.UriMapping[msg.iUri]) {
                        let map = new (TafMx.UriMapping[msg.iUri])();
                        map.readFrom(stream);
                        this._emitter.emit(msg.iUri, map)
                    }
                    break
                case HUYA.EWebSocketCommandType.EWSCmdS2C_MsgPushReq_V2:
                    stream = new Taf.JceInputStream(command.vData.buffer);
                    let msgV2 = new HUYA.WSPushMessage_V2();
                    msgV2.readFrom(stream);
                    for (let item of msgV2.vMsgItem.value) {
                        if (process.env.HUYA_DEBUG) console.log('[debug] cmd22 group=', msgV2.sGroupId, 'uri=', item.iUri, typeof item.iUri, 'msgBytes=', item.sMsg && item.sMsg.buffer && item.sMsg.buffer.length, 'mapped=', !!TafMx.UriMapping[item.iUri]);
                        if (TafMx.UriMapping[item.iUri] && this._emitter.listenerCount(item.iUri) > 0) {
                            try {
                                let itemStream = new Taf.JceInputStream(item.sMsg.buffer);
                                let map = new (TafMx.UriMapping[item.iUri])();
                                map.readFrom(itemStream);
                                this._emitter.emit(item.iUri, map, item.lMsgId);
                            } catch (e) {
                                // 一条消息解析失败（如 6220 榜单结构变化）不能中断同一包里的礼物/进场消息。
                                const now = Date.now();
                                const lastWarn = this._itemParseWarnAt.get(item.iUri) || 0;
                                if (now - lastWarn >= 60 * 1000) {
                                    this._itemParseWarnAt.set(item.iUri, now);
                                    log.error("消息项解析失败 uri=" + item.iUri + "，已继续处理后续消息: " + (e && e.message ? e.message : e));
                                }
                            }
                        }
                    }
                    break;
                case HUYA.EWebSocketCommandType.EWSCmdS2C_VerifyCookieRsp:
                    stream = new Taf.JceInputStream(command.vData.buffer);
                    let g = new HUYA.WSVerifyCookieRsp;
                    g.readFrom(stream);
                    this.isLogin = g.iValidate == 0;
                    if(this.isLogin){
                        log.info(this.getInfo()+"登录成功");
                        this.emit("loginSuccess");
                        this._heartbeat();
                        clearInterval(this._heartbeat_timer);
                        this._heartbeat_timer = setInterval(this._heartbeat.bind(this), heartbeat_interval)
                    }else{
                        log.info(this.getInfo()+"登录失败");
                        this.emit("loginFail");
                        this.isRun = false;
                        this.exit();
                    }
                    break;
                default:
                    break
            }
        } catch (e) {
            log.error("接收信息出错", e);
        }
    }

    _heartbeat() {
        if(!this.isRun){
            this.exit();
            return;
        }
        let heart_beat_req = new HUYA.UserHeartBeatReq()
        // let user_id = new HUYA.UserId()
        // user_id.sHuYaUA = "webh5&1.0.0&websocket"
        heart_beat_req.tId = this.getUserId();
        heart_beat_req.lTid = this._info.topsid
        heart_beat_req.lSid = this._info.subsid
        heart_beat_req.lPid = this._info.yyuid
        heart_beat_req.eLineType = 1;
        heart_beat_req.lShortTid = 0;
        heart_beat_req.bWatchVideo = true;
        heart_beat_req.eLineType = HUYA.EStreamLineType.STREAM_LINE_AL;
        heart_beat_req.iFps = 0;
        heart_beat_req.iAttendee = 0;
        heart_beat_req.iLastHeartElapseTime = 0;
        this._send_wup("onlineui", "OnUserHeartBeat", heart_beat_req)
    }

    _send_wup(action, callback, req, requestId) {
        try {
            let wup = new Taf.Wup()
            wup.setServant(action)
            wup.setFunc(callback)
            if (requestId !== undefined) wup.setRequestId(requestId)
            wup.writeStruct("tReq", req)
            let command = new HUYA.WebSocketCommand()
            command.iCmdType = HUYA.EWebSocketCommandType.EWSCmd_WupReq
            command.vData = wup.encode()
            let stream = new Taf.JceOutputStream()
            command.writeTo(stream)
            const socket = this._client;
            if (!socket || socket.readyState !== ws.OPEN) {
                const err = new Error('WebSocket is not open');
                err.code = 'WS_NOT_OPEN';
                if (this.listenerCount('error') > 0) this.emit('error', err);
                else log.error(this.getInfo() + '发送跳过 [WS_NOT_OPEN]');
                return false;
            }
            socket.send(stream.getBuffer());
            return true;
        } catch (err) {
            if (this.listenerCount('error') > 0) this.emit('error', err);
            else log.error(this.getInfo() + '发送失败', err && err.message ? err.message : err);
            return false;
        }
    }

    _connect(){
    }

    _stop() {
        this._starting = false
        this._emitter.removeAllListeners()
        clearInterval(this._ping_timer)
        clearInterval(this._heartbeat_timer)
        clearInterval(this._fresh_gift_list_timer)
        clearTimeout(this._gift_list_batch?.timer)
        this._gift_list_batch = null
        this._gift_list_started_at = null
        clearTimeout(this._pending_gift_timer)
        this._pending_gift_timer = null
        this._pending_gift_msgs.length = 0
        const socket = this._client;
        this._client = null;
        socket?.terminate();
    }

    getUserId(){
        let userId = new HUYA.UserId();
        userId.lUid = parseInt(this._get_cookie_value("yyuid")),
            userId.sGuid = this._info.sGuid,
            userId.sToken = "",
            userId.sHuYaUA = "webh5&2004231432&websocket",
            userId.sCookie = this._cookie_convert(),
            userId.sDeviceInfo = "Chrome";
        return userId;
    }

    sendMsg(content){
        const socket = this._client;
        if (!socket || socket.readyState !== ws.OPEN || !this._info) {
            const err = new Error('WebSocket is not open');
            err.code = 'WS_NOT_OPEN';
            if (this.listenerCount('error') > 0) this.emit('error', err);
            else log.error(this.getInfo() + '发送弹幕跳过 [WS_NOT_OPEN]');
            return false;
        }
        var n = new HUYA.SendMessageReq;
        if (n.tUserId = this.getUserId(),
            n.lTid = this._info.yyuid,
            n.lSid = this._info.yyuid,
            n.lPid = this._info.yyuid,
            n.sContent = content,
            n.tBulletFormat = new HUYA.BulletFormat) {
            var a = new HUYA.MessageTagInfo;
            a.iAppId = 1,
                a.sTag = "",
                n.vTagInfo.value.push(a)
        }
        let wup = new Taf.Wup()
        wup.setServant("liveui")
        wup.setFunc("sendMessage")
        wup.writeStruct("tReq", n)
        let command = new HUYA.WebSocketCommand()
        command.iCmdType = HUYA.EWebSocketCommandType.EWSCmd_WupReq
        command.vData = wup.encode()
        let stream = new Taf.JceOutputStream()
        command.writeTo(stream)
        socket.send(stream.getBuffer());
        return true;
    }

    _get_cookie_value(name){
        for(let item of this.cookies){
            if(item.name == name){
                return item.value.trim();
            }
        }
        return '';
    }

    _cookie_convert(){
        let cookieStr = "";
        for(let item of this.cookies){
            if(!item.name || !item.value || item.name == 'undefined' || item.value == 'undefined'){
                continue;
            }
            if(cookieStr){
                cookieStr += "; "
            }
            cookieStr += item.name + "=" + item.value.trim();
        }
        return cookieStr;
    }

    sendDoLaunch() {
        let e = new HUYA.LiveLaunchReq;
        e.tId = this.getUserId();
        e.tLiveUB.eSource = HUYA.ELiveSource.WEB_HUYA;
        e.bSupportDomain = 1;
        this._send_wup('liveui', 'doLaunch', e);
    }

    sendPingReq() {
        if(!this.isRun){
            this.exit();
            return;
        }
        let currTime = Date.now();
        if(currTime - this.startTime > 30*1000 && !this.isLogin){
            log.info(this.getInfo()+"登录超时");
            this.exit();
            return;
        }
        let i = new HUYA.VideoGatewayProxy2VGPingReq();
        i.lLocalTime = .001 * currTime >> 0;
        this._send_wup('videogateway', 'videoGatewayProxy2VGPing', i);
    }


    getSequence() {
        let i = new HUYA.GetSequenceReq;
        i.tId = this.getUserId(),
            i.iSeqNum = 1,
            i.iFromType = 5,
            i.iBusinessType = 1;
        let r = [this._get_cookie_value("yyuid"), i.iSeqNum, i.iFromType, i.iBusinessType, "AzCXiouW6aLc4AsVGKAOOLlNLawNQsuV"].join("");
        i.sSgin = md5(r);
        this._send_wup("sequenceui", "getSequence", i);
    }

    consumeGift(sPayId, iItemType, iItemCount) {
        var l = "<expand><prop nobel_level='{0}'/></expand>";
        l = l.replace("{0}", 0);//e.nobleInfo ? e.nobleInfo.iNobleLevel : 0
        var f = new HUYA.ConsumeGiftReq;
        f.lSid = this._info.topsid,
        f.lSubSid = this._info.subsid,
        f.sSenderNick = this.nickname,
        f.sPresenterNick = this._info.anthor_nick,
        f.tId = this.getUserId(),
        f.tId.sToken = this._get_cookie_value("udb_n"),
        f.tId.iTokenType = 3,
        f.iShowFreeitemInfo = 0,
        f.iItemType = iItemType,
        f.iItemCount = iItemCount,
        f.lPresenterUid = this._info.yyuid,
        f.sPayId = sPayId;
        f.sSendContent = "";
        var w = function() {
            var t = "1111";
            t || (t = "1111");
            var e = t.split("")
                , i = e[2];
            return e[2] = e[3],
                e[3] = i,
                e.reverse(),
                t = e.join(""),
            parseInt(t + "0", 2) + 1
        }();
        w += 64,
            f.iPayPloy = w,
            f.iFromType = 5,
            f.sExpand = l,
            f.iTemplateType = 5,
            f.sPassport = this._get_cookie_value("username"),
            f.iEventType = 0;
        var I = "";
        f.sSign = md5(f.tId.lUid + f.lSid + f.lSubSid + f.iShowFreeitemInfo + f.iItemType + f.iItemCount + f.lPresenterUid + f.sPayId + f.iPayPloy + f.iFromType + f.iTemplateType + f.sPassport + f.iEventType + I),
        f.iUseType = 0;
        this._send_wup("PropsUIServer", "consumeGift", f)
    }


}

module.exports = client;