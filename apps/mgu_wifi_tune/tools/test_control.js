#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
const assert = require('assert');
const { WifiTuneControl } = require('../src/wifi_tune_control.js');
const { FakeDaemon } = require('./fakes.js');

function until(what, check) {
    const deadline = Date.now() + 2000;
    return new Promise((resolve, reject) => {
        const poll = () => {
            if (check()) resolve();
            else if (Date.now() > deadline) reject(new Error(`timed out waiting for ${what}`));
            else setTimeout(poll, 10);
        };
        poll();
    });
}

(async function main() {
    const sock = `/tmp/mgu-wt-ctrl-${process.pid}.sock`;
    const fake = new FakeDaemon(sock);
    await fake.listen();
    const ctrl = new WifiTuneControl({ sockPath: sock, retryMs: 50 });

    try {
        ctrl.open();
        await until('initial status', () => ctrl.connected() && ctrl.status && ctrl.status.state === 'active');

        assert.strictEqual(ctrl.statusText(), 'Status: Active (p2p-wfd0-0)');
        assert.strictEqual(ctrl.hintText(), '');
        assert.strictEqual(ctrl.tcpAckDropDisabled(), true);
        assert.strictEqual(ctrl.rxWinIndex(), 0);
        assert.strictEqual(ctrl.amsduDisabled(), true);
        assert.strictEqual(ctrl.canReset(), true);
        assert.strictEqual(ctrl.liveParamsText(), 'Driver: tcpackenh=0 · rxwin=16 · amsdu=0');
        assert.strictEqual(ctrl.ackDropsText(), 'TCP ACK drops: 0 / 12,480 (0.0%)');
        assert.strictEqual(ctrl.rxBaText(), 'Active RX BA: win=16 · amsdu=0 (1 TID)');
        assert.strictEqual(ctrl.errorsText(), 'PHY errors: Delim CRC 142 · FCS 88');
        assert.strictEqual(ctrl.trafficText(), 'Traffic: RX 1.8 MB/s · TX 45 KB/s');

        ctrl.toggleTcpAckDrop();
        await until('tcpack toggled off', () => ctrl.status && ctrl.status.config.disable_tcp_ack_drop === false);
        assert.strictEqual(ctrl.liveParamsText(), 'Driver: tcpackenh=1 · rxwin=16 · amsdu=0');

        ctrl.setRxWinByIndex(1);
        await until('rxwin changed to 32', () => ctrl.status && ctrl.status.config.rx_win_size === 32);
        assert.strictEqual(ctrl.rxWinIndex(), 1);
        assert.strictEqual(ctrl.hintText(), 'Toggle phone Wi-Fi off/on to renegotiate RX Block-Ack');

        ctrl.restoreStock();
        await until('stock defaults', () => ctrl.status && ctrl.status.state === 'stock');
        assert.strictEqual(ctrl.statusText(), 'Status: Stock defaults (p2p-wfd0-0)');
        assert.strictEqual(ctrl.canReset(), false);

        fake.state = 'unsupported';
        fake.broadcast(fake.statusMsg());
        await until('unsupported', () => ctrl.status && ctrl.status.state === 'unsupported');
        assert.strictEqual(ctrl.canEdit(), false);
        assert.strictEqual(ctrl.statusText(), 'Status: Unsupported (no NXP Wi-Fi)');

        ctrl.close();
        assert.strictEqual(ctrl.connected(), false);
        console.log('test_control: all tests passed');
    } finally {
        ctrl.close();
        await fake.close();
    }
}()).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
