function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isKnownPrice(price) {
    // Taf 给缺失的 iPropsYb 字段也填 0，无法仅凭目录中的 0 判断是免费还是缺价。
    return Number.isFinite(price) && price > 0;
}

function giftRows(items) {
    const rows = new Map();
    for (const item of items) {
        if (!item || !Number.isInteger(item.iPropsId) || item.iPropsId <= 0) continue;
        const view = item.vPropView?.value?.[0];
        const identity = item.vPropsIdentity?.value?.[0];
        const row = {
            name: text(view?.name) || text(item.sPropsName),
            price: isKnownPrice(item.iPropsYb) ? item.iPropsYb / 100 : null,
            icon: text(identity?.sPropsWeb).split('&')[0]
        };
        const candidates = rows.get(item.iPropsId) || [];
        candidates.push(row);
        rows.set(item.iPropsId, candidates);
    }
    return rows;
}

// 同一优先级内若字段有冲突，不让先到或后到的数据凭顺序获胜。
function collectRows(target, items) {
    for (const [id, rows] of giftRows(items)) {
        const fields = target.get(id) || { name: new Set(), price: new Set(), icon: new Set() };
        for (const row of rows) {
            for (const key of Object.keys(fields)) {
                if (row[key]) fields[key].add(row[key]);
            }
        }
        target.set(id, fields);
    }
}

function unique(values) {
    if (values && values.size === 1) return values.values().next().value;
}

function mergeCatalog(previous, ranked, anonymous) {
    const next = Object.assign(Object.create(null), previous);
    const ids = new Set();
    for (const source of [...ranked, anonymous]) {
        for (const id of source.keys()) ids.add(id);
    }
    for (const id of ids) {
        const old = previous[id];
        const fallback = anonymous.get(id);
        const gift = {};
        for (const key of ['name', 'price', 'icon']) {
            let value;
            for (const source of ranked) {
                value = unique(source.get(id)?.[key]);
                if (value !== undefined) break;
            }
            const oldValue = key === 'price' && !isKnownPrice(old?.price) ? null : old?.[key];
            gift[key] = value ?? (oldValue || unique(fallback?.[key]) || (key === 'price' ? null : ''));
        }
        next[id] = gift;
    }
    return next;
}

module.exports = { collectRows, isKnownPrice, mergeCatalog };
