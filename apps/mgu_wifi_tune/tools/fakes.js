// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Fake mgu-wifi-tune Unix socket server for app unit tests & desk runs.
 */
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');

class FakeDaemon extends EventEmitter {
    constructor(sockPath) {
        super();
        this.path = sockPath;
        this.received = [];
        this._clients = new Set();
        this._server = net.createServer((s) => this._onClient(s));
        this.state = 'active';
        this.iface = 'p2p-wfd0-0';
        this.reason = null;
        this.config = { disable_tcp_ack_drop: true, rx_win_size: 16, disable_amsdu: true };
        this.live = { tcpackenh: 0, rx_win_size: 16, tx_amsdu: 0, rx_amsdu: 0, amsduaggrctrl: 0 };
        this.counters = {
            tcpAckDropCnt: 0,
            tcpAckCnt: 12480,
            rxBa: { streams: 1, winSize: 16, amsdu: 0 },
            delimCrc: 142,
            fcsErrors: 88,
            rxRateBps: 1850000,
            txRateBps: 46080
        };
        this.rxBaHint = false;
    }

    listen() {
        try { fs.unlinkSync(this.path); } catch (e) {}
        return new Promise((resolve) => this._server.listen(this.path, resolve));
    }

    close() {
        this._clients.forEach((s) => s.destroy());
        this._clients.clear();
        return new Promise((resolve) => this._server.close(() => {
            try { fs.unlinkSync(this.path); } catch (e) {}
            resolve();
        }));
    }

    statusMsg() {
        return {
            ev: 'status',
            state: this.state,
            interface: this.iface,
            reason: this.reason,
            config: Object.assign({}, this.config),
            live: this.live ? Object.assign({}, this.live) : null,
            counters: this.counters ? Object.assign({}, this.counters) : null,
            rxBaHint: this.rxBaHint
        };
    }

    broadcast(obj) {
        const line = JSON.stringify(obj) + '\n';
        this._clients.forEach((s) => {
            if (!s.destroyed) s.write(line);
        });
    }

    _onClient(sock) {
        this._clients.add(sock);
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => {
            buf += chunk;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (line) this._onCmd(JSON.parse(line), sock);
            }
        });
        sock.on('error', () => {});
        sock.on('close', () => this._clients.delete(sock));
        sock.write(JSON.stringify(this.statusMsg()) + '\n');
    }

    _syncLive() {
        const amsdu = this.config.disable_amsdu ? 0 : 1;
        this.live = {
            tcpackenh: this.config.disable_tcp_ack_drop ? 0 : 1,
            rx_win_size: this.config.rx_win_size,
            tx_amsdu: amsdu,
            rx_amsdu: amsdu,
            amsduaggrctrl: amsdu
        };
        const isStock = !this.config.disable_tcp_ack_drop && this.config.rx_win_size === 64 && !this.config.disable_amsdu;
        this.state = isStock ? 'stock' : 'active';
    }

    _onCmd(msg, sock) {
        this.received.push(msg);
        this.emit('command', msg);
        if (msg.cmd === 'status') {
            sock.write(JSON.stringify(this.statusMsg()) + '\n');
            return;
        }
        if (msg.cmd === 'set') {
            if ('disable_tcp_ack_drop' in msg) this.config.disable_tcp_ack_drop = msg.disable_tcp_ack_drop;
            if ('rx_win_size' in msg) {
                this.config.rx_win_size = msg.rx_win_size;
                this.rxBaHint = true;
            }
            if ('disable_amsdu' in msg) {
                this.config.disable_amsdu = msg.disable_amsdu;
                this.rxBaHint = true;
            }
            this._syncLive();
            sock.write(JSON.stringify({ ev: 'set-reply', ok: true, reason: null }) + '\n');
            this.broadcast(this.statusMsg());
            return;
        }
        if (msg.cmd === 'apply') {
            this._syncLive();
            sock.write(JSON.stringify({ ev: 'apply-reply', ok: true, reason: null }) + '\n');
            this.broadcast(this.statusMsg());
            return;
        }
        if (msg.cmd === 'reset') {
            this.config = { disable_tcp_ack_drop: false, rx_win_size: 64, disable_amsdu: false };
            this.rxBaHint = true;
            this._syncLive();
            sock.write(JSON.stringify({ ev: 'reset-reply', ok: true, reason: null }) + '\n');
            this.broadcast(this.statusMsg());
        }
    }
}

module.exports = { FakeDaemon };
