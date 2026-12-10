#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Runs mgu_wifi_tune.js against a fake oap-sdk and fake ID7 RHMI constructed
 * directly from the shipped uiDescription.json, verifying application.xml sync,
 * rendering, toggles, dropdown, hint visibility, and socket lifecycle.
 */
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const net = require('net');
const path = require('path');

const { FakeDaemon } = require('./fakes.js');
const { SOCK_PATH } = require('../src/wifi_tune_control.js');

const APP_DIR = path.resolve(__dirname, '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'mgu-app.json'), 'utf8'));
const PKG = path.join(APP_DIR, MANIFEST.tree);
const UI_DIR = path.join(PKG, 'rhmiData', 'uiDescriptions', 'ID7');
const UI = JSON.parse(fs.readFileSync(path.join(UI_DIR, 'uiDescription.json'), 'utf8'));
const XML = fs.readFileSync(path.join(UI_DIR, 'application.xml'), 'utf8');
const APP_JSON = JSON.parse(fs.readFileSync(path.join(PKG, 'rhmiData', 'application.json'), 'utf8'));
const PKG_JSON = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));

const TEST_SOCK = `/tmp/mgu-wt-page-${process.pid}.sock`;
const realConnect = net.connect;
net.connect = (p, ...rest) => realConnect.call(net, p === SOCK_PATH ? TEST_SOCK : p, ...rest);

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

class FakeComponent extends EventEmitter {
    constructor(id, desc) {
        super();
        this.id = Number(id);
        this.desc = desc;
        this.text = null;
        this.cells = {};
        this.enabled = null;
        this.selected = null;
        this.visible = desc.properties && desc.properties.Visible ? desc.properties.Visible.value === 1 : true;
        if (desc.type === 'label') {
            this.setEnabled = undefined;
        }
        if (desc.type === 'dropDownMenu') {
            this.setEnabled = undefined;
            this.on('action', ({ row }) => { this.cells.SelectedItem = row; });
        }
    }
    getId() { return this.id; }
    setValue(...args) {
        const [row, cell, value] = args.length === 3 ? [null, ...args] : args;
        this.cells[row == null ? cell : `${row}:${cell}`] = value;
        if (cell === 'eParam_RowSelected') {
            this.selected = value;
        } else if (this.desc.type !== 'dropDownMenu') {
            this.text = value;
        }
        return Promise.resolve();
    }
    setEnabled(v) { this.enabled = !!v; return Promise.resolve(); }
    setProperty(name, value) {
        if (name === 'Enabled') this.enabled = value === 1;
        return Promise.resolve();
    }
    setVisible(v) { this.visible = !!v; return Promise.resolve(); }
}

class FakeState extends EventEmitter {
    constructor(desc) {
        super();
        this.desc = desc;
        this.components = {};
        Object.keys(desc.components).forEach((id) => {
            const c = desc.components[id];
            this.components[c.name] = new FakeComponent(id, c);
        });
    }
    updateResources() { return Promise.resolve(); }
}

class FakeRhmi extends EventEmitter {
    constructor() {
        super();
        this.state = new FakeState(UI.containers['1']);
        this.mapped = {};
    }
    getByName(name) {
        if (name === this.state.desc.name) return this.state;
        return this.state.components[name] || null;
    }
    mapEntryState(uuid, state) { this.mapped[uuid] = state; return Promise.resolve(); }
    openEntryState() { return Promise.resolve(); }
}

let capturedApp = null;
class FakeOnlineApp extends EventEmitter {
    constructor() {
        super();
        capturedApp = this;
        this._packageJson = PKG_JSON;
        this.appDescription = APP_JSON;
        this.rhmiApplication = new FakeRhmi();
        this._initialized = false;
        this._appStatusService = true;
        this.startReason = 'ENTRY_POINT';
        const epDesc = APP_JSON.application.entryPoints[0];
        this._ep = {
            getDescription: () => epDesc,
            init: () => Promise.resolve(),
            setAvailability: () => Promise.resolve()
        };
    }
    getAppId() { return PKG_JSON.name; }
    getEntryPoints() { return [this._ep]; }
    getVisibilityData() { return { reason: 'ENTRY_POINT' }; }
    registerActive() { return Promise.resolve(); }
    registerInactive() { return Promise.resolve(); }
    registerHmiVisible() { return Promise.resolve(); }
    unregisterHmiVisible() { return Promise.resolve(); }
    destroyBundles() { return Promise.resolve(); }
    initialized() { this._initialized = true; return Promise.resolve(); }
    start() {
        this.emit('initialized');
        return Promise.resolve();
    }
}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'oap-sdk/src/core/OnlineApp.js') return FakeOnlineApp;
    if (request === 'oap-sdk/src/logging/logging') {
        return { getSDKLogger: () => ({ info() {}, warn() {}, error() {} }) };
    }
    return origLoad.call(this, request, parent, isMain);
};

function verifyXmlMatchesUi() {
    const uiIds = Object.keys(UI.containers['1'].components).sort();
    const xmlIds = [];
    const re = /<component\s+id="(\d+)"/g;
    let m;
    while ((m = re.exec(XML))) xmlIds.push(m[1]);
    assert.deepStrictEqual(xmlIds.slice().sort(), uiIds, 'application.xml and uiDescription.json component IDs must match');
}

(async function main() {
    verifyXmlMatchesUi();
    const fake = new FakeDaemon(TEST_SOCK);
    await fake.listen();

    try {
        require('../src/mgu_wifi_tune.js');
        await until('app connected and rendered', () => {
            if (!capturedApp) return false;
            const c = capturedApp.rhmiApplication.state.components;
            return c.wtStatus.text === 'Status: Active (p2p-wfd0-0)';
        });

        const comps = capturedApp.rhmiApplication.state.components;
        assert.strictEqual(comps.wtHint.visible, false);
        assert.strictEqual(comps.wtTcpAck.selected, true);
        assert.strictEqual(comps.wtTcpAck.enabled, true);
        assert.strictEqual(comps.wtAmsdu.selected, true);
        assert.strictEqual(comps.wtRxWin.cells.SelectedItem, 0);
        assert.strictEqual(comps.wtRxWin.enabled, true);
        assert.strictEqual(comps.wtApply.enabled, true);
        assert.strictEqual(comps.wtReset.enabled, true);
        assert.strictEqual(comps.wtLiveParams.text, 'Driver: tcpackenh=0 · rxwin=16 · amsdu=0');
        assert.strictEqual(comps.wtAckDrops.text, 'TCP ACK drops: 0 / 12,480 (0.0%)');

        // Toggle A-MSDU checkbox -> hint becomes visible
        comps.wtAmsdu.emit('action');
        await until('amsdu unticked and hint shown', () => comps.wtAmsdu.selected === false && comps.wtHint.visible === true);
        assert.strictEqual(comps.wtHint.text, 'Toggle phone Wi-Fi off/on to renegotiate RX Block-Ack');

        // Select 32 in RX window dropdown
        comps.wtRxWin.emit('action', { row: 1 });
        await until('rxwin 32 selected', () => comps.wtLiveParams.text === 'Driver: tcpackenh=0 · rxwin=32 · amsdu=1');

        // Restore stock defaults
        comps.wtReset.emit('action');
        await until('stock defaults restored', () => comps.wtStatus.text === 'Status: Stock defaults (p2p-wfd0-0)');
        assert.strictEqual(comps.wtReset.enabled, false);
        assert.strictEqual(comps.wtTcpAck.selected, false);
        assert.strictEqual(comps.wtAmsdu.selected, false);
        assert.strictEqual(comps.wtRxWin.cells.SelectedItem, 2);

        // Hiding the app closes the daemon socket cleanly
        capturedApp.emit('changeVisibility', { visible: false });
        await until('socket closed on hide', () => !capturedApp._control.connected());

        console.log('test_page: all tests passed');
    } finally {
        if (capturedApp) capturedApp._control.close();
        await fake.close();
    }
}()).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
