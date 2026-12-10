// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * mgu_wifi_tune - iDrive 7 control panel for MGU Wi-Fi Tune.
 *
 * Connects to the root mgu-wifi-tune daemon over /dev/shm/mgu-wifi-tune/ctl.sock
 * while visible, lets the driver toggle the three NXP moal Wi-Fi tweaks live
 * and inspect real-time driver parameters and counters, and closes the socket
 * when hidden so background overhead stays zero.
 */
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { WifiTuneControl } = require('./wifi_tune_control.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_WifiTune';
const HEAD_STATUS = 'wtHeadStatus';
const STATUS_NAME = 'wtStatus';
const HINT_NAME = 'wtHint';
const HEAD_TWEAKS = 'wtHeadTweaks';
const TCP_ACK_NAME = 'wtTcpAck';
const RX_WIN_NAME = 'wtRxWin';
const AMSDU_NAME = 'wtAmsdu';
const APPLY_NAME = 'wtApply';
const RESET_NAME = 'wtReset';
const HEAD_DRIVER = 'wtHeadDriver';
const LIVE_PARAMS_NAME = 'wtLiveParams';
const ACK_DROPS_NAME = 'wtAckDrops';
const RX_BA_NAME = 'wtRxBa';
const ERRORS_NAME = 'wtErrors';
const TRAFFIC_NAME = 'wtTraffic';

const PRESS_DEDUPE_MS = 400;
const HIDE_SETTLE_MS = 800;
const RX_WIN_LABELS = ['16 (tuned)', '32', '64 (stock)'];

function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

class WifiTuneApp extends OnlineApp {
    constructor() {
        super();
        this._state = null;
        this._components = {};
        this._actionById = {};
        this._lastPress = {};
        this._written = {};
        this._visible = false;
        this._hideTimer = null;
        this._sawForeground = false;
        this._shutdownPromise = null;
        this._control = new WifiTuneControl({ log: logger });
        this._control.on('change', () => this._render());

        this.on('initialized', () => {
            this._appInitialized()
                .catch((err) => logger.error(`mgu_wifi_tune init failed: ${err && err.message}`));
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) {
                this._setVisible(false);
            }
        });
    }

    _appInitialized() {
        logger.info(`mgu_wifi_tune ${this.getAppId()} v${this._packageJson.version} starting`);
        if (!this.rhmiApplication) {
            logger.info('no RhmiApplication for this start reason; initializing without a screen');
            return this.initialized();
        }
        const foregroundStart = this._startedForeground();
        return this._setupRhmi()
            .then(() => this._registerEntryPoints())
            .then(() => {
                if (foregroundStart) {
                    this.registerActive();
                }
                return this.initialized();
            })
            .then(() => {
                if (foregroundStart) {
                    this._sawForeground = true;
                    this._setVisible(true);
                }
                const lastUuid = this.getLastExecutedEntryPointUuid &&
                    this.getLastExecutedEntryPointUuid();
                return lastUuid ? this._onEntryPointExecute(lastUuid) : undefined;
            });
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.includes(reason);
    }

    _setupRhmi() {
        const rhmi = this.rhmiApplication;
        this._state = rhmi.getByName(STATE_NAME);
        if (!this._state) {
            return Promise.reject(new Error(`uiDescription has no ${STATE_NAME}`));
        }
        const names = [
            HEAD_STATUS, STATUS_NAME, HINT_NAME,
            HEAD_TWEAKS, TCP_ACK_NAME, RX_WIN_NAME, AMSDU_NAME, APPLY_NAME, RESET_NAME,
            HEAD_DRIVER, LIVE_PARAMS_NAME, ACK_DROPS_NAME, RX_BA_NAME, ERRORS_NAME, TRAFFIC_NAME
        ];
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        const missing = names.filter((name) => !this._components[name]);
        if (missing.length) {
            return Promise.reject(new Error(`uiDescription lacks ${missing.join(', ')}`));
        }

        this._bind(TCP_ACK_NAME, () => {
            delete this._written[`selected:${TCP_ACK_NAME}`];
            this._control.toggleTcpAckDrop();
        });
        this._bind(AMSDU_NAME, () => {
            delete this._written[`selected:${AMSDU_NAME}`];
            this._control.toggleAmsdu();
        });
        this._components[RX_WIN_NAME].on('action', (ev) => this._press(RX_WIN_NAME, () => {
            delete this._written[`cell:${RX_WIN_NAME}:SelectedItem`];
            this._control.setRxWinByIndex(ev && ev.row);
            this._render();
        }));
        this._bind(APPLY_NAME, () => this._control.reapply());
        this._bind(RESET_NAME, () => this._control.restoreStock());

        rhmi.on('userEvent', (ev) => {
            const entry = ev && ev.eventType === 'ACTION' && this._actionById[Number(ev.sourceId)];
            if (entry) {
                this._press(entry.name, entry.handler);
            }
        });
        rhmi.on('applicationStackChanged', (stack) => {
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) return;
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });
        rhmi.on('restoreHmi', () => {
            logger.info('RESTORE_HMI: re-pushing page content');
            this._written = {};
            this._render();
        });
        this._state.on('visible', (event) => this._onStateVisible(isTrue(event && event.visible)));

        return Promise.resolve(this._state.updateResources()).then(() => {
            logger.info(`page ready: ${names.length} components found`);
            this._render();
        });
    }

    _bind(name, handler) {
        const comp = this._components[name];
        let id = null;
        try {
            id = comp.getId();
        } catch (e) {
            id = null;
        }
        if (id !== null) {
            this._actionById[Number(id)] = { name, handler };
        }
        comp.on('action', () => this._press(name, handler));
    }

    _press(name, handler) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[name] = now;
        logger.info(`ACTION ${name}`);
        try {
            handler();
        } catch (err) {
            logger.warn(`${name} failed: ${err && err.message}`);
        }
    }

    _registerEntryPoints() {
        const descriptions = (this.appDescription &&
            this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find(
            (ep) => descriptions.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by the manager'));
        }
        const description = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(description.uuid, this._state))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => logger.info(`entry point ${description.name} ENABLED`));
    }

    _onEntryPointExecute(uuid) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) {
            return Promise.resolve();
        }
        this._sawForeground = true;
        this._setVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .catch((err) => logger.warn(`openEntryState failed: ${err && err.message}`));
    }

    _onStateVisible(visible) {
        if (this._shutdownPromise) return;
        clearTimeout(this._hideTimer);
        this._hideTimer = null;
        if (visible) {
            this._sawForeground = true;
            this._setVisible(true);
        } else {
            this._hideTimer = setTimeout(() => {
                this._hideTimer = null;
                this._setVisible(false);
            }, HIDE_SETTLE_MS);
        }
    }

    _setVisible(visible) {
        if (this._shutdownPromise || this._visible === visible) {
            return;
        }
        this._visible = visible;
        logger.info(`page ${visible ? 'visible' : 'hidden'}`);
        this._reportVisibilityStatus(visible);
        if (visible) {
            this._control.open();
        } else {
            this._control.close();
        }
    }

    _reportVisibilityStatus(visible) {
        if (!this._initialized || !this._appStatusService) return;
        const reports = visible
            ? [this.registerActive(), this.registerHmiVisible()]
            : [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((report) => Promise.resolve(report).catch((err) =>
            logger.warn(`app status report failed: ${err && err.message}`)));
    }

    _write(name, text) {
        if (this._written[name] !== text) {
            this._written[name] = text;
            Promise.resolve(this._components[name].setValue(0, 'Text', text, 'Text'))
                .catch((err) => logger.warn(`${name} render failed: ${err && err.message}`));
        }
    }

    _writeCell(name, cell, value, type, row) {
        const key = `cell:${name}:${row == null ? '' : `${row}:`}${cell}`;
        if (this._written[key] !== value) {
            this._written[key] = value;
            const comp = this._components[name];
            Promise.resolve(row == null ? comp.setValue(cell, value, type) : comp.setValue(row, cell, value, type))
                .catch((err) => logger.warn(`${name} ${cell} failed: ${err && err.message}`));
        }
    }

    _setEnabled(name, enabled) {
        const key = `enabled:${name}`;
        if (this._written[key] !== enabled) {
            this._written[key] = enabled;
            const comp = this._components[name];
            Promise.resolve(comp.setEnabled ? comp.setEnabled(enabled) : comp.setProperty('Enabled', enabled ? 1 : 0, 'UInt'))
                .catch((err) => logger.warn(`${name} enable failed: ${err && err.message}`));
        }
    }

    _setVisibleComp(name, visible) {
        const key = `visible:${name}`;
        if (this._written[key] !== visible) {
            this._written[key] = visible;
            Promise.resolve(this._components[name].setVisible(visible))
                .catch((err) => logger.warn(`${name} visibility failed: ${err && err.message}`));
        }
    }

    _setSelected(name, selected) {
        const key = `selected:${name}`;
        if (this._written[key] !== selected) {
            this._written[key] = selected;
            Promise.resolve(this._components[name].setValue(0, 'eParam_RowSelected', selected, 'Bool'))
                .catch((err) => logger.warn(`${name} select failed: ${err && err.message}`));
        }
    }

    _render() {
        if (!this._state || this._shutdownPromise) return;
        const c = this._control;

        this._write(HEAD_STATUS, 'Status');
        this._write(STATUS_NAME, c.statusText());
        const hint = c.hintText();
        this._write(HINT_NAME, hint);
        this._setVisibleComp(HINT_NAME, hint !== '');

        this._write(HEAD_TWEAKS, 'Tweaks');
        this._write(TCP_ACK_NAME, 'Disable TCP ACK dropping');
        this._setSelected(TCP_ACK_NAME, c.tcpAckDropDisabled());
        this._setEnabled(TCP_ACK_NAME, c.canEdit());

        const rxIdx = c.rxWinIndex();
        this._writeCell(RX_WIN_NAME, 'HeaderText', 'RX Block-Ack window', 'Text');
        RX_WIN_LABELS.forEach((label, row) => {
            this._writeCell(RX_WIN_NAME, 'ItemText', row === 0 && rxIdx < 0 ? '—' : label, 'Text', row);
        });
        this._writeCell(RX_WIN_NAME, 'SelectedItem', Math.max(rxIdx, 0), 'UInt');
        this._setEnabled(RX_WIN_NAME, c.canEdit());

        this._write(AMSDU_NAME, 'Disable A-MSDU aggregation');
        this._setSelected(AMSDU_NAME, c.amsduDisabled());
        this._setEnabled(AMSDU_NAME, c.canEdit());

        this._write(APPLY_NAME, 'Re-apply now');
        this._setEnabled(APPLY_NAME, c.canApply());
        this._write(RESET_NAME, 'Restore stock defaults');
        this._setEnabled(RESET_NAME, c.canReset());

        this._write(HEAD_DRIVER, 'Live driver');
        this._write(LIVE_PARAMS_NAME, c.liveParamsText());
        this._write(ACK_DROPS_NAME, c.ackDropsText());
        this._write(RX_BA_NAME, c.rxBaText());
        this._write(ERRORS_NAME, c.errorsText());
        this._write(TRAFFIC_NAME, c.trafficText());
    }

    _handleShutdown(reason) {
        if (this._shutdownPromise) return this._shutdownPromise;
        logger.info(`mgu_wifi_tune shutdown: ${JSON.stringify(reason)}`);
        clearTimeout(this._hideTimer);
        this._control.close();
        this._shutdownPromise = Promise.resolve()
            .then(() => this.destroyBundles().catch((err) =>
                logger.info(`destroyBundles: ${err && err.message}`)))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

const app = new WifiTuneApp();
app.start().catch((err) => {
    logger.error(`mgu_wifi_tune failed to start: ${err && err.message}`);
});
