#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Unit tests for native/mgu-wifi-tune (config.js, moal.js, wifi_tuned.js).
 */
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const config = require('../src/config.js');
const moal = require('../src/moal.js');
const { createDaemon, runOneShot } = require('../src/wifi_tuned.js');

const ROOT = path.resolve(__dirname, '..');
const IOCTL_BIN = path.join(ROOT, 'build', 'target', 'mgu-wifi-ioctl');

function mkFakeEnv() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgu-wt-test-'));
    const procMwlan = path.join(dir, 'proc_mwlan');
    const adapterIface = path.join(procMwlan, 'adapter0', 'p2p-wfd0-0');
    const sysNet = path.join(dir, 'sys_net');
    const ifaceDir = path.join(sysNet, 'p2p-wfd0-0');
    const procNetDev = path.join(dir, 'net_dev');
    const confPath = path.join(dir, 'var', 'mgu-wifi-tune.conf');
    const sockPath = path.join('/tmp', `mgu-wt-${process.pid}-${Math.random().toString(16).slice(2, 8)}.sock`);

    fs.mkdirSync(adapterIface, { recursive: true });
    fs.mkdirSync(ifaceDir, { recursive: true });
    fs.writeFileSync(path.join(ifaceDir, 'ifindex'), '12\n');
    fs.writeFileSync(path.join(ifaceDir, 'operstate'), 'up\n');
    fs.writeFileSync(path.join(adapterIface, 'debug'), [
        'tcp_ack_drop_cnt = 0',
        'tcp_ack_cnt = 12480',
        'Tx BA stream table:',
        'tid=0, ra=fe:5f:cf:9f:c6:19, amsdu=0',
        'Rx reorder table:',
        'tid=0, ta=fe:5f:cf:9f:c6:19, start_win=100, win_size=16, amsdu=0'
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(adapterIface, 'log'), [
        'ampdu_delim_crc_err = 142',
        'fcs_error_cnt = 88',
        'rx_ampdu_cnt = 42000',
        'retry = 310'
    ].join('\n') + '\n');
    fs.writeFileSync(procNetDev, [
        'Inter-|   Receive |  Transmit',
        ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
        'p2p-wfd0-0: 1000000 1200 0 0 0 0 0 0 50000 800 0 0 0 0 0 0'
    ].join('\n') + '\n');

    const driver = {
        tcpackenh: 1,
        addbapara: [65535, 64, 64, 1, 1],
        amsduaggrctrl: [1, 3111],
        calls: []
    };

    function exec(_bin, args) {
        driver.calls.push(args.slice());
        if (args[0] === 'get') {
            const sub = args[2];
            if (sub === 'tcpackenh') return `0:8 ${driver.tcpackenh} 9\n`;
            if (sub === 'addbapara') return `0:20 ${driver.addbapara.join(' ')}\n`;
            if (sub === 'amsduaggrctrl') return `0:8 ${driver.amsduaggrctrl.join(' ')}\n`;
            throw new Error(`unknown get ${sub}`);
        }
        if (args[0] === 'set') {
            const cmd = args[2];
            if (/^MRVL_CMDtcpackenh([01])$/.test(cmd)) {
                driver.tcpackenh = parseInt(RegExp.$1, 10);
                return `0:${cmd.length + 1}\n`;
            }
            const bm = /^MRVL_CMDaddbapara(\d+) (\d+) (\d+) ([01]) ([01])$/.exec(cmd);
            if (bm) {
                driver.addbapara = [1, 2, 3, 4, 5].map((i) => parseInt(bm[i], 10));
                return `0:${cmd.length + 1}\n`;
            }
            if (/^MRVL_CMDamsduaggrctrl([01])$/.test(cmd)) {
                driver.amsduaggrctrl[0] = parseInt(RegExp.$1, 10);
                return `0:${cmd.length + 1}\n`;
            }
            throw new Error(`bad set command: ${cmd}`);
        }
        throw new Error(`unknown mode ${args[0]}`);
    }

    return {
        dir, procMwlan, adapterIface, sysNet, ifaceDir, procNetDev, confPath, sockPath, driver, exec,
        cleanup() {
            try { fs.unlinkSync(sockPath); } catch (e) {}
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

function makeLineReader(sock) {
    let buf = '';
    const queue = [];
    const waiters = [];
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const parsed = JSON.parse(line);
            if (waiters.length) {
                waiters.shift().resolve(parsed);
            } else {
                queue.push(parsed);
            }
        }
    });
    sock.on('error', (err) => {
        while (waiters.length) waiters.shift().reject(err);
    });
    return {
        next() {
            if (queue.length) return Promise.resolve(queue.shift());
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('timed out waiting for socket line')), 2000);
                waiters.push({
                    resolve: (v) => { clearTimeout(timer); resolve(v); },
                    reject: (e) => { clearTimeout(timer); reject(e); }
                });
            });
        }
    };
}

async function testConfigAndParsers() {
    const parsed = config.parse('# comment\ninterface = p2p-wfd0-0\ndisable_tcp_ack_drop = off\nrx_win_size = 32\ndisable_amsdu = off\n');
    assert.deepStrictEqual(parsed, {
        interface: 'p2p-wfd0-0',
        disable_tcp_ack_drop: false,
        rx_win_size: 32,
        disable_amsdu: false
    });
    assert.strictEqual(config.isStock({ disable_tcp_ack_drop: false, rx_win_size: 64, disable_amsdu: false }), true);
    assert.strictEqual(config.isStock(config.DEFAULTS), false);

    assert.ok(config.validatePatch({ rx_win_size: 99 }).error);
    assert.ok(config.validatePatch({ disable_amsdu: 'yes' }).error);
    assert.deepStrictEqual(config.validatePatch({ rx_win_size: 16 }).patch, { rx_win_size: 16 });

    const cmds = moal.buildSetCommands(config.DEFAULTS);
    assert.deepStrictEqual(cmds.map((c) => c.cmd), [
        'MRVL_CMDtcpackenh0',
        'MRVL_CMDaddbapara65535 64 16 0 0',
        'MRVL_CMDamsduaggrctrl0'
    ]);

    const dbg = moal.parseDebug('tcp_ack_drop_cnt = 24908\ntcp_ack_cnt = 43628\nRx reorder table:\ntid=0, win_size=64, amsdu=1\n');
    assert.strictEqual(dbg.tcpAckDropCnt, 24908);
    assert.strictEqual(dbg.tcpAckCnt, 43628);
    assert.deepStrictEqual(dbg.rxBa, { streams: 1, winSize: 64, amsdu: 1 });

    const lg = moal.parseLog('ampdu_delim_crc_err = 1857\nfcs_error_cnt = 954\n');
    assert.strictEqual(lg.delimCrc, 1857);
    assert.strictEqual(lg.fcsErrors, 954);
}

async function testOneShotHooks() {
    const env = mkFakeEnv();
    try {
        const opts = {
            confPath: env.confPath,
            procMwlan: env.procMwlan,
            sysNet: env.sysNet,
            procNetDev: env.procNetDev,
            ioctlBin: '/fake/ioctl',
            exec: env.exec
        };
        const act = runOneShot('activate', opts);
        assert.strictEqual(act.code, 0);
        assert.ok(fs.existsSync(env.confPath));
        assert.strictEqual(env.driver.tcpackenh, 0);
        assert.deepStrictEqual(env.driver.addbapara, [65535, 64, 16, 0, 0]);
        assert.strictEqual(env.driver.amsduaggrctrl[0], 0);

        const deact = runOneShot('deactivate', opts);
        assert.strictEqual(deact.code, 0);
        assert.strictEqual(env.driver.tcpackenh, 1);
        assert.deepStrictEqual(env.driver.addbapara, [65535, 64, 64, 1, 1]);
        assert.strictEqual(env.driver.amsduaggrctrl[0], 1);

        // Non-NXP hardware must also succeed cleanly
        const noNxp = runOneShot('deactivate', Object.assign({}, opts, { procMwlan: path.join(env.dir, 'missing') }));
        assert.strictEqual(noNxp.code, 0);
    } finally {
        env.cleanup();
    }
}

async function testDaemonAndSocketIpc() {
    const env = mkFakeEnv();
    let clock = 1000;
    const daemon = createDaemon({
        confPath: env.confPath,
        sockPath: env.sockPath,
        sockGroup: '',
        procMwlan: env.procMwlan,
        sysNet: env.sysNet,
        procNetDev: env.procNetDev,
        ioctlBin: '/fake/ioctl',
        noWatch: true,
        exec: env.exec,
        now: () => clock,
        clientPollMs: 60000,
        idlePollMs: 60000
    });

    try {
        await new Promise((resolve, reject) => daemon.start((e) => (e ? reject(e) : resolve())));
        // Startup applied default tuned settings
        assert.strictEqual(env.driver.tcpackenh, 0);
        assert.deepStrictEqual(env.driver.addbapara, [65535, 64, 16, 0, 0]);
        assert.strictEqual(env.driver.amsduaggrctrl[0], 0);

        const client = net.connect(env.sockPath);
        const reader = makeLineReader(client);
        const initial = await reader.next();
        assert.strictEqual(initial.ev, 'status');
        assert.strictEqual(initial.state, 'active');
        assert.strictEqual(initial.rxBaHint, false);
        assert.strictEqual(initial.live.rx_win_size, 16);
        assert.strictEqual(initial.counters.tcpAckDropCnt, 0);
        assert.strictEqual(initial.counters.delimCrc, 142);

        // Advance time & net counters to verify live rate calculation
        clock = 3000;
        fs.writeFileSync(env.procNetDev, [
            'Inter-|   Receive |  Transmit',
            ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
            'p2p-wfd0-0: 3000000 3200 0 0 0 0 0 0 150000 1800 0 0 0 0 0 0'
        ].join('\n') + '\n');

        // Change rx_win_size -> 32 while active RX BA still reports win_size=16 => rxBaHint=true
        client.write(JSON.stringify({ cmd: 'set', rx_win_size: 32 }) + '\n');
        const reply1 = await reader.next();
        assert.strictEqual(reply1.ev, 'set-reply');
        assert.strictEqual(reply1.ok, true);
        const st1 = await reader.next();
        assert.strictEqual(st1.ev, 'status');
        assert.strictEqual(st1.config.rx_win_size, 32);
        assert.strictEqual(st1.live.rx_win_size, 32);
        assert.strictEqual(st1.rxBaHint, true);
        assert.strictEqual(st1.counters.rxRateBps, 1000000);
        assert.strictEqual(st1.counters.txRateBps, 50000);

        // Simulate phone renegotiating RX BA to win_size=32 => rxBaHint clears
        fs.writeFileSync(path.join(env.adapterIface, 'debug'), [
            'tcp_ack_drop_cnt = 0',
            'tcp_ack_cnt = 15000',
            'Rx reorder table:',
            'tid=0, ta=fe:5f:cf:9f:c6:19, start_win=100, win_size=32, amsdu=0'
        ].join('\n') + '\n');
        client.write(JSON.stringify({ cmd: 'status' }) + '\n');
        const st2 = await reader.next();
        assert.strictEqual(st2.rxBaHint, false);

        // Reset to stock defaults
        client.write(JSON.stringify({ cmd: 'reset' }) + '\n');
        const resetReply = await reader.next();
        assert.strictEqual(resetReply.ev, 'reset-reply');
        assert.strictEqual(resetReply.ok, true);
        const st3 = await reader.next();
        assert.strictEqual(st3.state, 'stock');
        assert.strictEqual(st3.live.tcpackenh, 1);
        assert.strictEqual(st3.live.rx_win_size, 64);
        assert.strictEqual(st3.live.rx_amsdu, 1);

        // Re-apply tuned settings
        client.write(JSON.stringify({ cmd: 'set', disable_tcp_ack_drop: true, rx_win_size: 16, disable_amsdu: true }) + '\n');
        await reader.next();
        await reader.next();

        // Idle reconcile with unchanged ifindex must issue ZERO driver IOCTLs
        const callsBeforeIdle = env.driver.calls.length;
        daemon.reconcile('poll');
        assert.strictEqual(env.driver.calls.length, callsBeforeIdle, 'idle reconcile must not touch moal driver when ifindex is unchanged');

        // Simulate interface recreation (new ifindex + stock driver reset) -> reconcile re-applies
        env.driver.tcpackenh = 1;
        env.driver.addbapara = [65535, 64, 64, 1, 1];
        fs.writeFileSync(path.join(env.ifaceDir, 'ifindex'), '19\n');
        daemon.reconcile('netlink');
        assert.strictEqual(env.driver.tcpackenh, 0);
        assert.deepStrictEqual(env.driver.addbapara, [65535, 64, 16, 0, 0]);

        client.end();
    } finally {
        await new Promise((resolve) => daemon.stop(resolve));
        env.cleanup();
    }
}

function testLinuxBinarySmoke() {
    if (process.platform !== 'linux' || process.arch !== 'x64') return;
    assert.ok(fs.existsSync(IOCTL_BIN), 'mgu-wifi-ioctl binary must exist');
    const r = cp.spawnSync(IOCTL_BIN, [], { encoding: 'utf8' });
    assert.strictEqual(r.status, 2, 'no-args invocation should exit 2');
    const r2 = cp.spawnSync(IOCTL_BIN, ['get', 'lo', 'tcpackenh'], { encoding: 'utf8' });
    assert.strictEqual(r2.status, 9, 'get on loopback should exit 9');
}

(async function main() {
    await testConfigAndParsers();
    await testOneShotHooks();
    await testDaemonAndSocketIpc();
    testLinuxBinarySmoke();
    console.log('daemon_test: all tests passed');
}()).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
