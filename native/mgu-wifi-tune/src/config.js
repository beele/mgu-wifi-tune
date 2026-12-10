// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * config.js - parse, validate and atomically persist mgu-wifi-tune.conf.
 * Node 8 compatible; zero external dependencies.
 */
var fs = require('fs');
var path = require('path');

var IFACE_RE = /^[A-Za-z0-9_.-]{1,15}$/;
var RX_WIN_SIZES = [16, 32, 64];

var DEFAULTS = {
    interface: 'p2p-wfd0-0',
    disable_tcp_ack_drop: true,
    rx_win_size: 16,
    disable_amsdu: true
};

var STOCK = {
    disable_tcp_ack_drop: false,
    rx_win_size: 64,
    disable_amsdu: false
};

function parseBool(raw, fallback) {
    var s = String(raw || '').trim().toLowerCase();
    if (s === 'on' || s === 'true' || s === '1' || s === 'yes') return true;
    if (s === 'off' || s === 'false' || s === '0' || s === 'no') return false;
    return fallback;
}

function clone(obj) {
    return Object.assign({}, obj);
}

function parse(text) {
    var out = clone(DEFAULTS);
    String(text || '').split(/\r?\n/).forEach(function (line) {
        var trimmed = line.replace(/#.*$/, '').trim();
        if (!trimmed) return;
        var eq = trimmed.indexOf('=');
        if (eq < 0) return;
        var key = trimmed.slice(0, eq).trim().toLowerCase();
        var val = trimmed.slice(eq + 1).trim();
        if (key === 'interface' && IFACE_RE.test(val)) {
            out.interface = val;
        } else if (key === 'disable_tcp_ack_drop') {
            out.disable_tcp_ack_drop = parseBool(val, out.disable_tcp_ack_drop);
        } else if (key === 'rx_win_size') {
            var n = parseInt(val, 10);
            if (RX_WIN_SIZES.indexOf(n) >= 0) out.rx_win_size = n;
        } else if (key === 'disable_amsdu') {
            out.disable_amsdu = parseBool(val, out.disable_amsdu);
        }
    });
    return out;
}

function format(cfg) {
    var c = Object.assign({}, DEFAULTS, cfg || {});
    return [
        '# MGU Wi-Fi Tune configuration',
        '# Applied in RAM to the NXP 88W9098 (moal) P2P interface.',
        'interface = ' + c.interface,
        'disable_tcp_ack_drop = ' + (c.disable_tcp_ack_drop ? 'on' : 'off'),
        'rx_win_size = ' + c.rx_win_size,
        'disable_amsdu = ' + (c.disable_amsdu ? 'on' : 'off'),
        ''
    ].join('\n');
}

function validatePatch(patch) {
    if (!patch || typeof patch !== 'object') {
        return { error: 'invalid settings object' };
    }
    var out = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'interface')) {
        if (typeof patch.interface !== 'string' || !IFACE_RE.test(patch.interface)) {
            return { error: 'invalid interface name' };
        }
        out.interface = patch.interface;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'disable_tcp_ack_drop')) {
        if (typeof patch.disable_tcp_ack_drop !== 'boolean') {
            return { error: 'disable_tcp_ack_drop must be boolean' };
        }
        out.disable_tcp_ack_drop = patch.disable_tcp_ack_drop;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'rx_win_size')) {
        var n = Number(patch.rx_win_size);
        if (RX_WIN_SIZES.indexOf(n) < 0) {
            return { error: 'rx_win_size must be 16, 32 or 64' };
        }
        out.rx_win_size = n;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'disable_amsdu')) {
        if (typeof patch.disable_amsdu !== 'boolean') {
            return { error: 'disable_amsdu must be boolean' };
        }
        out.disable_amsdu = patch.disable_amsdu;
    }
    if (!Object.keys(out).length) {
        return { error: 'no recognised settings provided' };
    }
    return { patch: out };
}

function ensureDir(dir) {
    if (fs.existsSync(dir)) return;
    var parent = path.dirname(dir);
    if (parent && parent !== dir) ensureDir(parent);
    try {
        fs.mkdirSync(dir, 0o755);
    } catch (e) {
        if (e.code !== 'EEXIST') throw e;
    }
}

function load(filePath, fallbackPath) {
    var paths = [filePath];
    if (fallbackPath) paths.push(fallbackPath);
    for (var i = 0; i < paths.length; i += 1) {
        try {
            if (paths[i] && fs.existsSync(paths[i])) {
                return parse(fs.readFileSync(paths[i], 'utf8'));
            }
        } catch (e) {
            /* try next */
        }
    }
    return clone(DEFAULTS);
}

function save(filePath, cfg) {
    ensureDir(path.dirname(filePath));
    var tmp = filePath + '.tmp.' + process.pid;
    var text = format(cfg);
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    try { fs.chmodSync(tmp, 0o644); } catch (e) { /* best effort */ }
    fs.renameSync(tmp, filePath);
    return parse(text);
}

function isStock(cfg) {
    return !!cfg &&
        cfg.disable_tcp_ack_drop === false &&
        cfg.rx_win_size === 64 &&
        cfg.disable_amsdu === false;
}

module.exports = {
    DEFAULTS: DEFAULTS,
    STOCK: STOCK,
    RX_WIN_SIZES: RX_WIN_SIZES,
    parse: parse,
    format: format,
    validatePatch: validatePatch,
    load: load,
    save: save,
    ensureDir: ensureDir,
    isStock: isStock
};
