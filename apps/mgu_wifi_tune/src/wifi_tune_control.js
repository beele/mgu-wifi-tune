// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * wifi_tune_control.js - Unix socket client for /dev/shm/mgu-wifi-tune/ctl.sock.
 * Manages connection/reconnection, commands, and formatted status strings for
 * the iDrive 7 HMI app. Node 8 compatible; zero external dependencies.
 */
const EventEmitter = require('events');
const net = require('net');

const SOCK_PATH = '/dev/shm/mgu-wifi-tune/ctl.sock';
const RETRY_MS = 1000;
const RX_WIN_CHOICES = [16, 32, 64];

function fmtInt(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '—';
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtRate(bps) {
    if (typeof bps !== 'number' || !isFinite(bps) || bps < 0) return '—';
    if (bps >= 1024 * 1024) {
        return (bps / (1024 * 1024)).toFixed(1) + ' MB/s';
    }
    return Math.round(bps / 1024) + ' KB/s';
}

class LineSocket extends EventEmitter {
    constructor(options) {
        super();
        const o = options || {};
        this.path = o.path || SOCK_PATH;
        this.retryMs = o.retryMs || RETRY_MS;
        this._log = o.log || { info() {}, warn() {} };
        this._onMessage = o.onMessage || function () {};
        this.link = 'down';
        this.linkCode = null;
        this._open = false;
        this._socket = null;
        this._buf = '';
        this._retryTimer = null;
    }

    open() {
        if (!this._open) {
            this._open = true;
            this._connect();
        }
    }

    close() {
        this._open = false;
        clearTimeout(this._retryTimer);
        this._retryTimer = null;
        if (this._socket) {
            this._socket.end();
            this._socket = null;
        }
        this.link = 'down';
    }

    connected() {
        return this.link === 'up';
    }

    send(obj) {
        if (this._socket && this.link === 'up') {
            this._socket.write(JSON.stringify(obj) + '\n');
        }
    }

    _connect() {
        if (!this._open || this._socket) return;
        const socket = net.connect(this.path);
        this._socket = socket;
        this._buf = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            if (this._socket === socket) {
                this._log.info(`connected to ${this.path}`);
                this.link = 'up';
                this.linkCode = null;
                this.emit('connect');
            }
        });
        socket.on('data', (chunk) => {
            if (this._socket === socket) {
                this._onData(chunk);
            }
        });
        socket.on('error', (err) => {
            if (this._socket !== socket) return;
            const code = (err && err.code) || 'ERROR';
            this.link = code === 'ENOENT' ? 'absent' : code === 'ECONNREFUSED' ? 'refused' : 'failed';
            this.linkCode = code;
            this._log.warn(`${this.path}: ${code}`);
        });
        socket.on('close', () => {
            if (this._socket !== socket) return;
            this._socket = null;
            if (this.link === 'up') {
                this._log.info(`${this.path}: connection closed`);
                this.link = 'refused';
            }
            this.emit('close');
            this._retryTimer = setTimeout(() => {
                this._retryTimer = null;
                this._connect();
            }, this.retryMs);
        });
    }

    _onData(chunk) {
        this._buf += chunk;
        let nl;
        while ((nl = this._buf.indexOf('\n')) >= 0) {
            const line = this._buf.slice(0, nl).trim();
            this._buf = this._buf.slice(nl + 1);
            if (!line) continue;
            let msg = null;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                this._log.warn(`bad line from ${this.path}: ${line.slice(0, 80)}`);
            }
            if (msg) {
                this._onMessage(msg);
            }
        }
    }
}

class WifiTuneControl extends EventEmitter {
    constructor(options) {
        super();
        const o = options || {};
        this._log = o.log || { info() {}, warn() {} };
        this.status = null;
        this._busy = false;
        this._lastReplyError = null;
        this._sock = new LineSocket({
            path: o.sockPath || SOCK_PATH,
            retryMs: o.retryMs,
            log: this._log,
            onMessage: (msg) => this._onMessage(msg)
        });
        this._sock.on('connect', () => {
            this._busy = false;
            this._lastReplyError = null;
            this._sock.send({ cmd: 'status' });
            this.emit('change');
        });
        this._sock.on('close', () => {
            this.status = null;
            this._busy = false;
            this.emit('change');
        });
    }

    open() {
        this._sock.open();
    }

    close() {
        this._sock.close();
        this.status = null;
        this._busy = false;
        this.emit('change');
    }

    connected() {
        return this._sock.connected();
    }

    _onMessage(msg) {
        if (msg.ev === 'status') {
            this.status = msg;
            this._busy = false;
            this.emit('change');
        } else if (msg.ev === 'set-reply' || msg.ev === 'apply-reply' || msg.ev === 'reset-reply') {
            this._busy = false;
            this._lastReplyError = msg.ok ? null : (msg.reason || 'command failed');
            this.emit('change');
        }
    }

    canEdit() {
        return this.connected() && !!this.status && this.status.state !== 'unsupported' && !this._busy;
    }

    canApply() {
        return this.canEdit() && this.status.state !== 'waiting';
    }

    canReset() {
        if (!this.canEdit() || !this.status.config) return false;
        const c = this.status.config;
        return c.disable_tcp_ack_drop !== false || c.rx_win_size !== 64 || c.disable_amsdu !== false;
    }

    tcpAckDropDisabled() {
        return !!(this.status && this.status.config && this.status.config.disable_tcp_ack_drop);
    }

    amsduDisabled() {
        return !!(this.status && this.status.config && this.status.config.disable_amsdu);
    }

    rxWinIndex() {
        if (!this.status || !this.status.config) return -1;
        return RX_WIN_CHOICES.indexOf(this.status.config.rx_win_size);
    }

    toggleTcpAckDrop() {
        if (!this.canEdit()) return;
        this._busy = true;
        this._sock.send({ cmd: 'set', disable_tcp_ack_drop: !this.tcpAckDropDisabled() });
        this.emit('change');
    }

    toggleAmsdu() {
        if (!this.canEdit()) return;
        this._busy = true;
        this._sock.send({ cmd: 'set', disable_amsdu: !this.amsduDisabled() });
        this.emit('change');
    }

    setRxWinByIndex(idx) {
        if (!this.canEdit() || idx < 0 || idx >= RX_WIN_CHOICES.length) return;
        const val = RX_WIN_CHOICES[idx];
        if (this.status && this.status.config && this.status.config.rx_win_size === val) return;
        this._busy = true;
        this._sock.send({ cmd: 'set', rx_win_size: val });
        this.emit('change');
    }

    reapply() {
        if (!this.canApply()) return;
        this._busy = true;
        this._sock.send({ cmd: 'apply' });
        this.emit('change');
    }

    restoreStock() {
        if (!this.canReset()) return;
        this._busy = true;
        this._sock.send({ cmd: 'reset' });
        this.emit('change');
    }

    statusText() {
        if (!this.connected()) {
            if (this._sock.link === 'absent') {
                return 'Status: Daemon not running (restart head unit after first install)';
            }
            return 'Status: Connecting…';
        }
        if (!this.status) return 'Status: Reading…';
        const st = this.status;
        const iface = st.interface || 'p2p-wfd0-0';
        if (this._busy) return 'Status: Applying…';
        if (st.state === 'active') return `Status: Active (${iface})`;
        if (st.state === 'stock') return `Status: Stock defaults (${iface})`;
        if (st.state === 'waiting') return `Status: Waiting for ${iface}`;
        if (st.state === 'unsupported') return 'Status: Unsupported (no NXP Wi-Fi)';
        return `Status: Error (${this._lastReplyError || st.reason || 'failed'})`;
    }

    hintText() {
        if (!this.connected() || !this.status) return '';
        if (this.status.rxBaHint) {
            return 'Toggle phone Wi-Fi off/on to renegotiate RX Block-Ack';
        }
        return '';
    }

    liveParamsText() {
        const l = this.status && this.status.live;
        if (!l) return 'Driver: —';
        return `Driver: tcpackenh=${l.tcpackenh} · rxwin=${l.rx_win_size} · amsdu=${l.rx_amsdu}`;
    }

    ackDropsText() {
        const c = this.status && this.status.counters;
        if (!c || c.tcpAckDropCnt === null || c.tcpAckDropCnt === undefined) {
            return 'TCP ACK drops: —';
        }
        if (typeof c.tcpAckCnt === 'number' && c.tcpAckCnt > 0) {
            const pct = ((c.tcpAckDropCnt * 100) / c.tcpAckCnt).toFixed(1);
            return `TCP ACK drops: ${fmtInt(c.tcpAckDropCnt)} / ${fmtInt(c.tcpAckCnt)} (${pct}%)`;
        }
        return `TCP ACK drops: ${fmtInt(c.tcpAckDropCnt)}`;
    }

    rxBaText() {
        const c = this.status && this.status.counters;
        const ba = c && c.rxBa;
        if (!ba) return 'Active RX BA: Idle (no stream)';
        const w = ba.winSize !== null && ba.winSize !== undefined ? ba.winSize : '—';
        const a = ba.amsdu !== null && ba.amsdu !== undefined ? ba.amsdu : '—';
        return `Active RX BA: win=${w} · amsdu=${a} (${ba.streams} TID)`;
    }

    errorsText() {
        const c = this.status && this.status.counters;
        if (!c || (c.delimCrc === null && c.fcsErrors === null)) {
            return 'PHY errors: —';
        }
        return `PHY errors: Delim CRC ${fmtInt(c.delimCrc)} · FCS ${fmtInt(c.fcsErrors)}`;
    }

    trafficText() {
        const c = this.status && this.status.counters;
        if (!c || c.rxRateBps === null || c.rxRateBps === undefined) {
            return 'Traffic: —';
        }
        return `Traffic: RX ${fmtRate(c.rxRateBps)} · TX ${fmtRate(c.txRateBps)}`;
    }
}

module.exports = {
    WifiTuneControl,
    LineSocket,
    SOCK_PATH,
    RX_WIN_CHOICES,
    fmtInt,
    fmtRate
};
