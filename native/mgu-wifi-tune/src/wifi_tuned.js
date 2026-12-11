#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * wifi_tuned.js - root daemon & activate/deactivate CLI for mgu-wifi-tune.
 *
 * Applies NXP 88W9098 (moal) RAM-only Wi-Fi tweaks to p2p-wfd0-0 on boot and
 * whenever the interface is created/recreated (watched via NETLINK_ROUTE),
 * persists configuration in /var/opt/mgu-wifi-tune/mgu-wifi-tune.conf, and
 * serves live status/controls to the mgu_wifi_tune iDrive 7 app over
 * /dev/shm/mgu-wifi-tune/ctl.sock (root:tm_oap_app, 0660).
 *
 * Node 8 compatible; zero external dependencies.
 */
var cp = require('child_process');
var fs = require('fs');
var net = require('net');
var path = require('path');
var config = require('./config.js');
var moal = require('./moal.js');

var DEFAULT_CONF_PATH = '/var/opt/mgu-wifi-tune/mgu-wifi-tune.conf';
var DEFAULT_SOCK_PATH = '/dev/shm/mgu-wifi-tune/ctl.sock';
var DEFAULT_SOCK_GROUP = 'tm_oap_app';
var IDLE_POLL_MS = 15000;
var CLIENT_POLL_MS = 2000;
var WATCH_DEBOUNCE_MS = 250;
var WATCH_RESTART_MS = 5000;

function log(msg) {
    process.stdout.write('mgu-wifi-tune: ' + msg + '\n');
}

function groupId(name) {
    try {
        var lines = fs.readFileSync('/etc/group', 'utf8').split(/\r?\n/);
        for (var i = 0; i < lines.length; i += 1) {
            var parts = lines[i].split(':');
            if (parts[0] === name && parts.length >= 3) {
                var gid = parseInt(parts[2], 10);
                if (isFinite(gid)) return gid;
            }
        }
    } catch (e) {
        /* non-Linux or unreadable */
    }
    return -1;
}

function resolvePaths(env) {
    var e = env || process.env;
    var baseDir = path.dirname(__filename);
    var parentDir = path.dirname(baseDir);
    var candidates = [
        e.MGU_WT_IOCTL_BIN,
        path.join(baseDir, 'mgu-wifi-ioctl'),
        path.join(parentDir, 'build', 'target', 'mgu-wifi-ioctl')
    ].filter(Boolean);
    var ioctlBin = candidates[0];
    for (var i = 0; i < candidates.length; i += 1) {
        if (fs.existsSync(candidates[i])) {
            ioctlBin = candidates[i];
            break;
        }
    }
    var defaultShipped = fs.existsSync(path.join(baseDir, 'mgu-wifi-tune.conf'))
        ? path.join(baseDir, 'mgu-wifi-tune.conf')
        : path.join(parentDir, 'mgu-wifi-tune.conf');
    return {
        confPath: e.MGU_WT_CONF || DEFAULT_CONF_PATH,
        shippedConf: e.MGU_WT_SHIPPED_CONF || defaultShipped,
        sockPath: e.MGU_WT_SOCK || DEFAULT_SOCK_PATH,
        sockGroup: e.MGU_WT_SOCK_GROUP !== undefined ? e.MGU_WT_SOCK_GROUP : DEFAULT_SOCK_GROUP,
        ioctlBin: ioctlBin,
        procMwlan: e.MGU_WT_PROC_MWLAN || '/proc/mwlan',
        sysNet: e.MGU_WT_SYS_NET || '/sys/class/net',
        procNetDev: e.MGU_WT_PROC_NET_DEV || '/proc/net/dev',
        noWatch: e.MGU_WT_NO_WATCH === '1',
        clientPollMs: parseInt(e.MGU_WT_CLIENT_POLL_MS, 10) || CLIENT_POLL_MS,
        idlePollMs: parseInt(e.MGU_WT_IDLE_POLL_MS, 10) || IDLE_POLL_MS
    };
}

function createDaemon(opts) {
    var o = Object.assign({}, resolvePaths(), opts || {});
    var moalOpts = {
        ioctlBin: o.ioctlBin,
        procMwlan: o.procMwlan,
        sysNet: o.sysNet,
        procNetDev: o.procNetDev,
        exec: o.exec
    };

    var cfg = config.load(o.confPath, o.shippedConf);
    var clients = new Set();
    var server = null;
    var watcher = null;
    var watchRestartTimer = null;
    var debounceTimer = null;
    var pollTimer = null;
    var stopped = false;

    var appliedIfindex = null;
    var lastError = null;
    var lastNet = null;
    var rxRateBps = null;
    var txRateBps = null;
    var rxBaChangedLive = false;
    var lastStatus = null;

    function nowMs() {
        return o.now ? o.now() : Date.now();
    }

    function send(sock, obj) {
        if (!sock.destroyed) {
            try {
                sock.write(JSON.stringify(obj) + '\n');
            } catch (e) {
                /* closed */
            }
        }
    }

    function broadcast(obj) {
        clients.forEach(function (s) { send(s, obj); });
    }

    function updateNetRates(netCounters) {
        var now = nowMs();
        if (!netCounters) {
            lastNet = null;
            rxRateBps = null;
            txRateBps = null;
            return;
        }
        if (lastNet && now > lastNet.at &&
            netCounters.rxBytes >= lastNet.rxBytes &&
            netCounters.txBytes >= lastNet.txBytes) {
            var dt = (now - lastNet.at) / 1000;
            rxRateBps = Math.round((netCounters.rxBytes - lastNet.rxBytes) / dt);
            txRateBps = Math.round((netCounters.txBytes - lastNet.txBytes) / dt);
        } else if (!lastNet) {
            rxRateBps = null;
            txRateBps = null;
        }
        lastNet = { at: now, rxBytes: netCounters.rxBytes, txBytes: netCounters.txBytes };
    }

    function computeRxBaHint(counters) {
        var rxBa = counters && counters.debug && counters.debug.rxBa;
        var wantAmsdu = cfg.disable_amsdu ? 0 : 1;
        if (rxBa) {
            var mismatch = (rxBa.winSize !== null && rxBa.winSize !== cfg.rx_win_size) ||
                (rxBa.amsdu !== null && rxBa.amsdu !== wantAmsdu);
            if (!mismatch) {
                rxBaChangedLive = false;
                return false;
            }
            return true;
        }
        return rxBaChangedLive;
    }

    function buildStatus(includeCounters) {
        var hw = moal.probeHardware(cfg.interface, moalOpts);
        var state = 'waiting';
        var reason = null;
        var live = null;
        var counters = null;

        if (!hw.supported) {
            state = 'unsupported';
            reason = hw.reason;
            appliedIfindex = null;
            rxBaChangedLive = false;
        } else if (!hw.present) {
            state = 'waiting';
            reason = hw.reason;
            appliedIfindex = null;
            rxBaChangedLive = false;
        } else {
            live = moal.readParams(cfg.interface, moalOpts);
            if (includeCounters) {
                counters = moal.readCounters(cfg.interface, moalOpts);
                updateNetRates(counters.net);
            }
            if (!live.ok) {
                state = 'error';
                reason = live.error;
            } else if (lastError) {
                state = 'error';
                reason = lastError;
            } else if (config.isStock(cfg) && moal.paramsMatchConfig(live, cfg)) {
                state = 'stock';
            } else if (moal.paramsMatchConfig(live, cfg)) {
                state = 'active';
            } else {
                state = 'error';
                reason = 'driver parameters differ from config';
            }
        }

        var status = {
            ev: 'status',
            state: state,
            interface: cfg.interface,
            reason: reason,
            config: {
                disable_tcp_ack_drop: cfg.disable_tcp_ack_drop,
                rx_win_size: cfg.rx_win_size,
                disable_amsdu: cfg.disable_amsdu
            },
            live: live && live.ok ? {
                tcpackenh: live.tcpackenh,
                rx_win_size: live.addbapara.rxwin,
                tx_amsdu: live.addbapara.txamsdu,
                rx_amsdu: live.addbapara.rxamsdu,
                amsduaggrctrl: live.amsduaggrctrl.enabled
            } : null,
            counters: counters ? {
                tcpAckDropCnt: counters.debug ? counters.debug.tcpAckDropCnt : null,
                tcpAckCnt: counters.debug ? counters.debug.tcpAckCnt : null,
                rxBa: counters.debug ? counters.debug.rxBa : null,
                delimCrc: counters.log ? counters.log.delimCrc : null,
                fcsErrors: counters.log ? counters.log.fcsErrors : null,
                rxRateBps: rxRateBps,
                txRateBps: txRateBps
            } : null,
            rxBaHint: computeRxBaHint(counters)
        };
        lastStatus = status;
        return status;
    }

    function applyNow(why) {
        var hw = moal.probeHardware(cfg.interface, moalOpts);
        if (!hw.supported || !hw.present) {
            appliedIfindex = null;
            lastError = null;
            return { ok: true, skipped: true, reason: hw.reason };
        }
        var res = moal.applySettings(cfg.interface, cfg, moalOpts);
        if (!res.ok) {
            appliedIfindex = null;
            lastError = res.error;
            log('apply (' + why + ') failed on ' + cfg.interface + ': ' + res.error);
            return res;
        }
        lastError = null;
        if (moal.paramsMatchConfig(res.live, cfg)) {
            appliedIfindex = hw.ifindex;
        } else {
            appliedIfindex = null;
        }
        log('applied (' + why + ') on ' + cfg.interface + ': tcpackenh=' + (cfg.disable_tcp_ack_drop ? 0 : 1) +
            ' rxwin=' + cfg.rx_win_size + ' amsdu=' + (cfg.disable_amsdu ? 0 : 1));
        return res;
    }

    /* Check if interface appeared/recreated and apply tweaks if needed.
     * When idle (no UI connected) and appliedIfindex already matches the
     * current sysfs ifindex, this does zero process spawns and zero moal
     * firmware IOCTLs so Wireless AA traffic is never disturbed. */
    function reconcile(why, forceCheck) {
        var hw = moal.probeHardware(cfg.interface, moalOpts);
        if (!hw.supported || !hw.present) {
            if (appliedIfindex !== null) {
                log(cfg.interface + ' removed');
                appliedIfindex = null;
            }
            return;
        }
        var isNew = appliedIfindex === null || (hw.ifindex !== null && hw.ifindex !== appliedIfindex);
        if (!isNew && !forceCheck) {
            return;
        }
        if (isNew) {
            applyNow(why + (hw.ifindex !== null ? ' (ifindex ' + hw.ifindex + ')' : ''));
            return;
        }
        var live = moal.readParams(cfg.interface, moalOpts);
        if (!live.ok || !moal.paramsMatchConfig(live, cfg)) {
            applyNow(why);
        } else {
            appliedIfindex = hw.ifindex;
            lastError = null;
        }
    }

    function schedulePoll() {
        clearInterval(pollTimer);
        if (stopped) return;
        var hasClients = clients.size > 0;
        var interval = hasClients ? o.clientPollMs : o.idlePollMs;
        pollTimer = setInterval(function () {
            reconcile('poll', false);
            if (clients.size > 0) {
                broadcast(buildStatus(true));
            }
        }, interval);
        if (pollTimer.unref) pollTimer.unref();
    }

    function scheduleReconcile(why) {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(function () {
            reconcile(why, false);
            if (clients.size > 0) {
                broadcast(buildStatus(true));
            }
        }, WATCH_DEBOUNCE_MS);
    }

    function startWatcher() {
        if (stopped || o.noWatch || !fs.existsSync(o.ioctlBin)) return;
        try {
            watcher = cp.spawn(o.ioctlBin, ['watch'], { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (e) {
            log('netlink watcher unavailable: ' + e.message);
            return;
        }
        var buf = '';
        watcher.stdout.setEncoding('utf8');
        watcher.stdout.on('data', function (chunk) {
            buf += chunk;
            var nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                var line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                var parts = line.split(/\s+/);
                /* "<new|del> <ifindex> <flags_hex> <ifname>" */
                if (parts.length >= 4 && parts[3] === cfg.interface) {
                    var evIfindex = parseInt(parts[1], 10);
                    var evFlags = parseInt(parts[2], 16);
                    if (parts[0] === 'new') {
                        /* Ignore carrier/operstate churn once already applied for this ifindex,
                         * and wait for IFF_UP (0x1) before applying to a freshly created interface. */
                        if (appliedIfindex !== null && evIfindex === appliedIfindex) {
                            continue;
                        }
                        if (isFinite(evFlags) && (evFlags & 1) === 0) {
                            continue;
                        }
                        scheduleReconcile('netlink');
                    } else if (parts[0] === 'del') {
                        appliedIfindex = null;
                        if (clients.size > 0) broadcast(buildStatus(true));
                    }
                }
            }
        });
        watcher.on('error', function (e) {
            log('netlink watcher error: ' + e.message);
        });
        watcher.on('exit', function () {
            watcher = null;
            if (!stopped) {
                clearTimeout(watchRestartTimer);
                watchRestartTimer = setTimeout(startWatcher, WATCH_RESTART_MS);
                if (watchRestartTimer.unref) watchRestartTimer.unref();
            }
        });
    }

    function handleCommand(msg, sock) {
        if (!msg || typeof msg.cmd !== 'string') {
            send(sock, { ev: 'error', reason: 'missing cmd' });
            return;
        }
        if (msg.cmd === 'status') {
            send(sock, buildStatus(true));
            return;
        }
        if (msg.cmd === 'apply') {
            var r = applyNow('manual');
            send(sock, { ev: 'apply-reply', ok: !!r.ok, reason: r.error || r.reason || null });
            broadcast(buildStatus(true));
            return;
        }
        if (msg.cmd === 'reset') {
            var prevRxWin = cfg.rx_win_size;
            var prevAmsdu = cfg.disable_amsdu;
            var nextCfg = Object.assign({}, cfg, config.STOCK);
            try {
                cfg = config.save(o.confPath, nextCfg);
            } catch (e) {
                send(sock, { ev: 'reset-reply', ok: false, reason: e.message });
                return;
            }
            if (prevRxWin !== cfg.rx_win_size || prevAmsdu !== cfg.disable_amsdu) {
                rxBaChangedLive = true;
            }
            var rr = applyNow('reset');
            send(sock, { ev: 'reset-reply', ok: !!rr.ok, reason: rr.error || rr.reason || null });
            broadcast(buildStatus(true));
            return;
        }
        if (msg.cmd === 'set') {
            var check = config.validatePatch(msg);
            if (check.error) {
                send(sock, { ev: 'set-reply', ok: false, reason: check.error });
                return;
            }
            var oldRxWin = cfg.rx_win_size;
            var oldAmsdu = cfg.disable_amsdu;
            var merged = Object.assign({}, cfg, check.patch);
            try {
                cfg = config.save(o.confPath, merged);
            } catch (e) {
                send(sock, { ev: 'set-reply', ok: false, reason: e.message });
                return;
            }
            if (oldRxWin !== cfg.rx_win_size || oldAmsdu !== cfg.disable_amsdu) {
                rxBaChangedLive = true;
            }
            var sr = applyNow('set');
            send(sock, { ev: 'set-reply', ok: !!sr.ok, reason: sr.error || sr.reason || null });
            broadcast(buildStatus(true));
            return;
        }
        send(sock, { ev: 'error', reason: 'unknown command: ' + msg.cmd });
    }

    function onClient(sock) {
        clients.add(sock);
        schedulePoll();
        var buf = '';
        sock.setEncoding('utf8');
        sock.on('data', function (chunk) {
            buf += chunk;
            if (buf.length > 65536) {
                sock.destroy();
                return;
            }
            var nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                var line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                var msg = null;
                try {
                    msg = JSON.parse(line);
                } catch (e) {
                    send(sock, { ev: 'error', reason: 'invalid json' });
                }
                if (msg) handleCommand(msg, sock);
            }
        });
        sock.on('error', function () { /* ignore broken pipe */ });
        sock.on('close', function () {
            clients.delete(sock);
            schedulePoll();
        });
        send(sock, buildStatus(true));
    }

    function start(cb) {
        if (!fs.existsSync(o.confPath)) {
            try {
                cfg = config.save(o.confPath, cfg);
            } catch (e) {
                log('could not write initial config: ' + e.message);
            }
        }
        config.ensureDir(path.dirname(o.sockPath));
        try {
            if (fs.lstatSync(o.sockPath)) fs.unlinkSync(o.sockPath);
        } catch (e) {
            /* absent */
        }
        applyNow('startup');
        server = net.createServer(onClient);
        server.maxConnections = 8;
        server.on('error', function (e) {
            log('socket error: ' + e.message);
            if (cb) cb(e);
        });
        server.listen(o.sockPath, function () {
            if (process.getuid && process.getuid() === 0 && o.sockGroup) {
                var gid = groupId(o.sockGroup);
                if (gid >= 0) {
                    try { fs.chownSync(o.sockPath, 0, gid); } catch (e) { /* best effort */ }
                }
            }
            try { fs.chmodSync(o.sockPath, 0o660); } catch (e) { /* best effort */ }
            log('listening on ' + o.sockPath);
            startWatcher();
            schedulePoll();
            if (cb) cb(null);
        });
    }

    function stop(cb) {
        stopped = true;
        clearTimeout(debounceTimer);
        clearTimeout(watchRestartTimer);
        clearInterval(pollTimer);
        if (watcher) {
            try { watcher.kill('SIGTERM'); } catch (e) { /* gone */ }
            watcher = null;
        }
        clients.forEach(function (s) { s.destroy(); });
        clients.clear();
        if (server) {
            server.close(function () {
                try { fs.unlinkSync(o.sockPath); } catch (e) { /* gone */ }
                if (cb) cb();
            });
            server = null;
        } else if (cb) {
            cb();
        }
    }

    return {
        start: start,
        stop: stop,
        applyNow: applyNow,
        reconcile: reconcile,
        buildStatus: buildStatus,
        getConfig: function () { return Object.assign({}, cfg); },
        getLastStatus: function () { return lastStatus; }
    };
}

function runOneShot(mode, opts) {
    var o = Object.assign({}, resolvePaths(), opts || {});
    var moalOpts = {
        ioctlBin: o.ioctlBin,
        procMwlan: o.procMwlan,
        sysNet: o.sysNet,
        procNetDev: o.procNetDev,
        exec: o.exec
    };
    var cfg = config.load(o.confPath, o.shippedConf);
    if (mode === 'activate') {
        if (!fs.existsSync(o.confPath)) {
            config.save(o.confPath, cfg);
        }
        var hw = moal.probeHardware(cfg.interface, moalOpts);
        if (!hw.supported) {
            return { code: 0, out: { status: 'installed (' + hw.reason + ')' } };
        }
        if (!hw.present) {
            return { code: 0, out: { status: 'installed (will apply when ' + cfg.interface + ' starts)' } };
        }
        var res = moal.applySettings(cfg.interface, cfg, moalOpts);
        if (!res.ok) {
            return { code: 0, out: { status: 'installed (live apply deferred: ' + res.error + ')' } };
        }
        return { code: 0, out: { status: 'applied to ' + cfg.interface } };
    }
    if (mode === 'deactivate') {
        var hw2 = moal.probeHardware(cfg.interface, moalOpts);
        if (!hw2.supported || !hw2.present) {
            return { code: 0, out: { status: 'already stock (' + hw2.reason + ')' } };
        }
        var stockCfg = Object.assign({}, cfg, config.STOCK);
        var res2 = moal.applySettings(cfg.interface, stockCfg, moalOpts);
        if (!res2.ok) {
            /* Never block uninstall on a transient RAM ioctl failure. */
            return { code: 0, out: { status: 'uninstalled (live revert skipped: ' + res2.error + ')' } };
        }
        return { code: 0, out: { status: 'reverted ' + cfg.interface + ' to stock' } };
    }
    return { code: 2, out: { status: 'unknown mode: ' + mode } };
}

if (require.main === module) {
    var arg = process.argv[2];
    if (arg === 'activate' || arg === 'deactivate') {
        var r = runOneShot(arg);
        process.stdout.write(JSON.stringify(r.out) + '\n');
        process.exit(r.code);
    } else {
        var daemon = createDaemon();
        var quit = function () {
            daemon.stop(function () { process.exit(0); });
        };
        process.on('SIGTERM', quit);
        process.on('SIGINT', quit);
        daemon.start(function (err) {
            if (err) process.exit(1);
        });
    }
}

module.exports = {
    createDaemon: createDaemon,
    runOneShot: runOneShot,
    resolvePaths: resolvePaths,
    DEFAULT_CONF_PATH: DEFAULT_CONF_PATH,
    DEFAULT_SOCK_PATH: DEFAULT_SOCK_PATH
};
