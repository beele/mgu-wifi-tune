// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * moal.js - NXP 88W9098 (moal) IOCTL wrapper and /proc/mwlan counter parsers.
 * Drives mgu-wifi-ioctl (SIOCDEVPRIVATE+1 = 0x89F1) and reads live driver stats.
 * Node 8 compatible; zero external dependencies.
 */
var cp = require('child_process');
var fs = require('fs');
var path = require('path');

var IOCTL_TIMEOUT_MS = 3000;

function readFileSafe(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8');
    } catch (e) {
        return null;
    }
}

/* Check whether this head unit has NXP moal (/proc/mwlan) and whether iface exists. */
function probeHardware(iface, opts) {
    var o = opts || {};
    var procMwlan = o.procMwlan || '/proc/mwlan';
    var sysNet = o.sysNet || '/sys/class/net';
    if (!fs.existsSync(procMwlan)) {
        return { supported: false, present: false, reason: 'no NXP moal driver' };
    }
    var ifaceDir = path.join(sysNet, iface);
    if (!fs.existsSync(ifaceDir)) {
        return { supported: true, present: false, reason: iface + ' not present' };
    }
    var ifindexRaw = readFileSafe(path.join(ifaceDir, 'ifindex'));
    var operstate = (readFileSafe(path.join(ifaceDir, 'operstate')) || '').trim() || null;
    var ifindex = ifindexRaw !== null ? parseInt(ifindexRaw.trim(), 10) : null;
    return {
        supported: true,
        present: true,
        ifindex: isFinite(ifindex) ? ifindex : null,
        operstate: operstate
    };
}

function defaultExec(bin, args) {
    return cp.execFileSync(bin, args, {
        encoding: 'utf8',
        timeout: IOCTL_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'pipe']
    });
}

/* Parse "0:20 65535 64 16 0 0" -> { rc: 0, bytes: 20, vals: [65535, 64, 16, 0, 0] } */
function parseGetOutput(text) {
    var line = String(text || '').trim().split(/\r?\n/)[0] || '';
    var m = /^(-?\d+):(\d+)(.*)$/.exec(line);
    if (!m) return null;
    var rc = parseInt(m[1], 10);
    var bytes = parseInt(m[2], 10);
    var rest = m[3].trim();
    var vals = rest ? rest.split(/\s+/).map(function (x) { return parseInt(x, 10); }) : [];
    return { rc: rc, bytes: bytes, vals: vals };
}

/* Parse "0:18" -> { rc: 0, bytes: 18 } */
function parseSetOutput(text) {
    var line = String(text || '').trim().split(/\r?\n/)[0] || '';
    var m = /^(-?\d+):(\d+)$/.exec(line);
    if (!m) return null;
    return { rc: parseInt(m[1], 10), bytes: parseInt(m[2], 10) };
}

/* Build the 3 exact MRVL_CMD strings for the requested settings.
 * CRITICAL: NO space between MRVL_CMD<cmd> and first argument! */
function buildSetCommands(cfg) {
    var tcpackenh = cfg.disable_tcp_ack_drop ? 0 : 1;
    var amsdu = cfg.disable_amsdu ? 0 : 1;
    var rxwin = cfg.rx_win_size;
    return [
        { name: 'tcpackenh', cmd: 'MRVL_CMDtcpackenh' + tcpackenh },
        { name: 'addbapara', cmd: 'MRVL_CMDaddbapara65535 64 ' + rxwin + ' ' + amsdu + ' ' + amsdu },
        { name: 'amsduaggrctrl', cmd: 'MRVL_CMDamsduaggrctrl' + amsdu }
    ];
}

function readParams(iface, opts) {
    var o = opts || {};
    var bin = o.ioctlBin;
    var exec = o.exec || defaultExec;
    var out = {
        ok: true,
        tcpackenh: null,
        addbapara: null,
        amsduaggrctrl: null,
        error: null
    };
    try {
        var t = parseGetOutput(exec(bin, ['get', iface, 'tcpackenh']));
        if (!t || t.rc < 0 || t.vals.length < 1) {
            throw new Error('tcpackenh readback failed');
        }
        out.tcpackenh = t.vals[0];

        var b = parseGetOutput(exec(bin, ['get', iface, 'addbapara']));
        if (!b || b.rc < 0 || b.vals.length < 5) {
            throw new Error('addbapara readback failed');
        }
        out.addbapara = {
            timeout: b.vals[0],
            txwin: b.vals[1],
            rxwin: b.vals[2],
            txamsdu: b.vals[3],
            rxamsdu: b.vals[4]
        };

        var a = parseGetOutput(exec(bin, ['get', iface, 'amsduaggrctrl']));
        if (!a || a.rc < 0 || a.vals.length < 1) {
            throw new Error('amsduaggrctrl readback failed');
        }
        out.amsduaggrctrl = {
            enabled: a.vals[0],
            maxSize: a.vals.length > 1 ? a.vals[1] : null
        };
    } catch (e) {
        out.ok = false;
        out.error = e && e.message ? e.message : String(e);
    }
    return out;
}

function applySettings(iface, cfg, opts) {
    var o = opts || {};
    var bin = o.ioctlBin;
    var exec = o.exec || defaultExec;
    var cmds = buildSetCommands(cfg);
    var i;
    for (i = 0; i < cmds.length; i += 1) {
        try {
            var res = parseSetOutput(exec(bin, ['set', iface, cmds[i].cmd]));
            if (!res || res.rc < 0) {
                return { ok: false, error: cmds[i].name + ' ioctl failed' + (res ? ' (rc=' + res.rc + ')' : '') };
            }
        } catch (e) {
            return { ok: false, error: cmds[i].name + ': ' + (e && e.message ? e.message : String(e)) };
        }
    }
    var live = readParams(iface, o);
    if (!live.ok) {
        return { ok: false, error: live.error, live: live };
    }
    return { ok: true, live: live };
}

function paramsMatchConfig(live, cfg) {
    if (!live || !live.ok || !live.addbapara || !live.amsduaggrctrl) return false;
    var wantTcpAck = cfg.disable_tcp_ack_drop ? 0 : 1;
    var wantAmsdu = cfg.disable_amsdu ? 0 : 1;
    return live.tcpackenh === wantTcpAck &&
        live.addbapara.rxwin === cfg.rx_win_size &&
        live.addbapara.txamsdu === wantAmsdu &&
        live.addbapara.rxamsdu === wantAmsdu &&
        live.amsduaggrctrl.enabled === wantAmsdu;
}

/* Match "key = 12345" or "key: 12345" or "key=12345" case-insensitively. */
function extractInt(text, patterns) {
    var i;
    for (i = 0; i < patterns.length; i += 1) {
        var m = patterns[i].exec(text);
        if (m) {
            var n = parseInt(m[1], 10);
            if (isFinite(n)) return n;
        }
    }
    return null;
}

/* Parse /proc/mwlan/adapter0/<iface>/debug for TCP ACK drop counters and active RX BA table. */
function parseDebug(text) {
    var s = String(text || '');
    var out = {
        tcpAckDropCnt: extractInt(s, [/\btcp_ack_drop_cnt\s*[=:]\s*(\d+)/i]),
        tcpAckCnt: extractInt(s, [/\btcp_ack_cnt\s*[=:]\s*(\d+)/i]),
        rxBa: null,
        txBaStreams: 0
    };

    var lines = s.split(/\r?\n/);
    var section = null;
    var rxStreams = 0;
    var rxWinSize = null;
    var rxAmsdu = null;

    lines.forEach(function (line) {
        if (/Rx\s+reorder\s+table/i.test(line)) {
            section = 'rx';
            return;
        }
        if (/Tx\s+BA\s+stream\s+table/i.test(line)) {
            section = 'tx';
            return;
        }
        if (section === 'rx' && /\btid\s*[=:]/i.test(line)) {
            rxStreams += 1;
            var wm = /win_size\s*[=:]\s*(\d+)/i.exec(line);
            var am = /amsdu\s*[=:]\s*(\d+)/i.exec(line);
            var tidm = /\btid\s*[=:]\s*(\d+)/i.exec(line);
            var isTid0 = tidm && parseInt(tidm[1], 10) === 0;
            if (wm && (rxWinSize === null || isTid0)) rxWinSize = parseInt(wm[1], 10);
            if (am && (rxAmsdu === null || isTid0)) rxAmsdu = parseInt(am[1], 10);
            return;
        }
        if (section === 'tx' && /\btid\s*[=:]/i.test(line)) {
            out.txBaStreams += 1;
            return;
        }
        if (/^[A-Za-z0-9_]+\s*=/.test(line.trim())) {
            section = null;
        }
    });

    if (rxStreams > 0) {
        out.rxBa = {
            streams: rxStreams,
            winSize: rxWinSize,
            amsdu: rxAmsdu
        };
    }
    return out;
}

/* Parse /proc/mwlan/adapter0/<iface>/log for PHY/A-MPDU counters. */
function parseLog(text) {
    var s = String(text || '');
    return {
        delimCrc: extractInt(s, [
            /\b(?:rx_?)?ampdu_?delim_?crc(?:_?err(?:or)?s?)?\s*[=:]\s*(\d+)/i,
            /A-?MPDU\s+Delimiter\s+CRC(?:\s+err(?:or)?s?)?\s*[=:]\s*(\d+)/i,
            /\bdelim_?crc(?:_?err(?:or)?s?)?\s*[=:]\s*(\d+)/i
        ]),
        fcsErrors: extractInt(s, [
            /\bfcs_?err(?:or)?(?:_?c(?:ou)?nt|s)?\s*[=:]\s*(\d+)/i,
            /\bFCS\s+err(?:or)?s?\s*[=:]\s*(\d+)/i
        ]),
        rxAmpdu: extractInt(s, [
            /\brx_?ampdu(?:_?cnt|_?pkts?)?\s*[=:]\s*(\d+)/i,
            /\bampdu_?rx(?:_?cnt)?\s*[=:]\s*(\d+)/i
        ]),
        txRetries: extractInt(s, [
            /\bretry(?:_?cnt)?\s*[=:]\s*(\d+)/i,
            /\btx_?retr(?:y|ies)(?:_?cnt)?\s*[=:]\s*(\d+)/i
        ]),
        txFailed: extractInt(s, [
            /\bfailed(?:_?cnt)?\s*[=:]\s*(\d+)/i,
            /\btx_?fail(?:ed)?(?:_?cnt)?\s*[=:]\s*(\d+)/i
        ])
    };
}

/* Parse /proc/net/dev for one interface's RX/TX bytes & packets. */
function parseNetDev(text, iface) {
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i += 1) {
        var colon = lines[i].indexOf(':');
        if (colon < 0) continue;
        var name = lines[i].slice(0, colon).trim();
        if (name !== iface) continue;
        var f = lines[i].slice(colon + 1).trim().split(/\s+/).map(Number);
        if (f.length >= 10 && isFinite(f[0]) && isFinite(f[8])) {
            return {
                rxBytes: f[0],
                rxPackets: f[1],
                txBytes: f[8],
                txPackets: f[9]
            };
        }
    }
    return null;
}

function readCounters(iface, opts) {
    var o = opts || {};
    var procMwlan = o.procMwlan || '/proc/mwlan';
    var adapter = o.adapter || 'adapter0';
    var procNetDev = o.procNetDev || '/proc/net/dev';
    var dir = path.join(procMwlan, adapter, iface);
    var debugText = readFileSafe(path.join(dir, 'debug'));
    var logText = readFileSafe(path.join(dir, 'log'));
    var netText = readFileSafe(procNetDev);
    return {
        debug: debugText !== null ? parseDebug(debugText) : null,
        log: logText !== null ? parseLog(logText) : null,
        net: netText !== null ? parseNetDev(netText, iface) : null
    };
}

module.exports = {
    probeHardware: probeHardware,
    parseGetOutput: parseGetOutput,
    parseSetOutput: parseSetOutput,
    buildSetCommands: buildSetCommands,
    readParams: readParams,
    applySettings: applySettings,
    paramsMatchConfig: paramsMatchConfig,
    parseDebug: parseDebug,
    parseLog: parseLog,
    parseNetDev: parseNetDev,
    readCounters: readCounters
};
