'use strict';

const Homey = require('homey');
const { BluettiAuthError } = require('../../lib/BluettiCloud');
const { BluettiBleReader } = require('../../lib/ble/BluettiBleReader');
const { maskSn, formatStates } = require('../../lib/diag');
const { isLastAliveModel } = require('../../lib/models');

// fnCode (BLUETTI cloud) → numeric capability. Verified on Elite 30 V2.
const NUMERIC_MAP = {
  SOC: 'measure_battery',
  PVAllTotalPower: 'measure_power.pv_in',
  GridAllTotalPower: 'measure_power.grid_in',
  ACLoadAllTotalPower: 'measure_power.ac_out',
  DCLoadAllTotalPower: 'measure_power.dc_out',
  DsgFullTime: 'bluetti_discharge_time',
  ChgFullTime: 'bluetti_charge_time',
};

// Output id (flow cards / onoff.<id>) ↔ fnCode of the switch.
const SWITCH_MAP = {
  ac: 'SetCtrlAc',
  dc: 'SetCtrlDc',
  ac_eco: 'SetACECO',
  dc_eco: 'SetDCECO',
  sleep: 'SetSleepMode',
};
// Switches only some models have (e.g. Elite 200 V2): added when the cloud first reports them.
const OPTIONAL_SWITCHES = {
  sleep: {
    title: {
      en: 'Sleep mode', nl: 'Slaapstand', de: 'Schlafmodus', fr: 'Mode veille', es: 'Modo reposo', it: 'Modalità sospensione',
    },
  },
};
// Reports in a row without an optional switch before it is removed.
const OPTIONAL_REMOVE_AFTER = 3;

// SetCtrlWorkMode values, named as in the BLUETTI app. All four confirmed on EL30V2.
const WORK_MODES = {
  workmode_0: 'pv_priority_ups',
  workmode_1: 'standard_ups',
  workmode_2: 'time_control_ups',
  workmode_3: 'custom_ups',
};

// Default battery capacity per model (Wh), for the "Backup time" estimate. Users of other
// models (or with expansion batteries) enter their capacity in the device settings.
const CAPACITY_WH = {
  EL30V2: 288,
};
// Inverter + conversion efficiency when running the loads from the battery.
const BACKUP_EFFICIENCY = 0.9;
// Below this load the estimate is meaningless (and would be days long).
const BACKUP_MIN_LOAD_W = 5;
// Pass-through readings differ by a watt or two between input and output: a net power within
// this band is neither charging nor discharging.
const NET_DEADBAND_W = 10;

// Consecutive cloud failures before the device is shown as unavailable.
const MAX_FAILURES = 3;
// Delay before re-reading after a command, so the cloud has the new state.
const POST_COMMAND_POLL_MS = 4000;
// Minimum time between automatic re-bind attempts.
const REBIND_INTERVAL_MS = 10 * 60000;
// Bluetooth fallback: never read more often than this (each read is a full connect + handshake).
const BLE_MIN_INTERVAL_MS = 60000;
// How long the last Bluetooth values stay acceptable when reads fail.
const BLE_STALE_MS = 10 * 60000;
// After a refused connection (usually the BLUETTI phone app using the single BLE link, e.g. to set
// up Wi-Fi again), leave Bluetooth alone for a while so the phone can finish.
const BLE_BACKOFF_MS = 3 * 60000;
// Diagnostic register scan: the control block, read again this long after a switch changes.
const BLE_SCAN_START = 2000;
const BLE_SCAN_COUNT = 300;
const BLE_SCAN_DELAY_MS = 10000;
// The scan keeps Bluetooth busy after every switch, so it turns itself off.
const BLE_SCAN_AUTO_OFF_MS = 60 * 60000;
// Outputs held on by the "Keep … output on" settings (with their ECO mode held off).
const KEEP_ON_SETTINGS = { ac: 'ac_keep_on', dc: 'dc_keep_on' };
// Wait after the cloud reports the unit back online before trusting its values.
const RECONNECT_SETTLE_MS = 10000;
// Re-read interval while the cloud still sends its offline placeholder after a reconnect.
const PLACEHOLDER_RETRY_MS = 30000;
// A short outage (the Bluetooth fallback covers it) gets no Timeline entry.
const OFFLINE_NOTIFY_MS = 10 * 60000;
// A placeholder that lasts longer means the unit lost the cloud without the cloud noticing yet:
// read over Bluetooth meanwhile.
const PLACEHOLDER_BLE_AFTER_MS = 3 * 60000;
// The cloud can report 0 W for every power while an output is on and loaded (seen since
// 2026-11-28 on the global data centre). Read the powers over Bluetooth this often meanwhile.
const POWER_TOPUP_MS = 5 * 60000;
// When Bluetooth also reads 0 W (an output on with nothing connected, the normal idle state),
// check only this often: once the cloud reports powers again this case looks the same.
const POWER_TOPUP_IDLE_MS = 10 * 60000;
// How long a Bluetooth power reading stays on screen while the cloud's powers are known stale
// (a phone holding the Bluetooth link can delay the next read).
const POWER_HOLD_MS = 30 * 60000;
// Powers that do not move at all for this long, with an output on, are treated the same way:
// the cloud also froze them at one value for hours (bluetti-community#123).
const POWER_FROZEN_MS = 30 * 60000;
// Bluetooth and cloud powers this close count as agreeing: a steady load, not a frozen cloud.
const POWER_AGREE_W = 10;
// The unit's last report in the cloud (getDeviceLastAlive) is asked at most this often; the unit
// refreshes it about every 30 s, so two asks this far apart with the same timestamp mean it stopped.
const LAST_ALIVE_MIN_MS = 60000;
// After a failed ask (endpoint gone or refused), use Bluetooth for this long before asking again.
const LAST_ALIVE_BACKOFF_MS = 60 * 60000;
// Powers from the last report stay on screen this long without a newer one.
const LAST_ALIVE_HOLD_MS = 10 * 60000;
// After a command sent over Bluetooth, or one the cloud did not confirm in time, the cloud (and the
// unit) can still report the old state for a while: keep the switch as commanded this long, so it
// does not flip back and invite a second tap. Only then does a disagreeing state count.
const COMMAND_HOLD_MS = 2 * 60000;
// Re-reads after a command the cloud did not confirm in time.
const UNCONFIRMED_REREAD_MS = [20000, 45000, 90000];
// Coalesce bursts of real-time notifications into one read.
const NOTIFY_DEBOUNCE_MS = 1500;
// Safety-net polling while the real-time link is connected.
const REALTIME_POLL_SEC = 300;
// Gaps of 5–6 min between notifications are normal while the readings keep changing a little.
const REALTIME_SILENCE_MS = 15 * 60000;
// The Connection sensor as a number, because Insights only charts numbers and on/off values.
const CONNECTION_LEVELS = { cloud: 2, bluetooth: 1, offline: 0 };
// Wi-Fi details of the unit (IP address, signal...), read over Bluetooth when the Bluetooth
// fallback is on: first this long after start, then this often.
const NETWORK_FIRST_MS = 2 * 60000;
const NETWORK_INTERVAL_MS = 6 * 60 * 60000;
// Power fnCodes of deviceStates; some models (EP760) send none of them.
const POWER_FNCODES = ['PVAllTotalPower', 'GridAllTotalPower', 'ACLoadAllTotalPower', 'DCLoadAllTotalPower'];
// Interval of the diagnostic summary line in the log.
const SUMMARY_INTERVAL_MS = 60 * 60000;

class PowerStationDevice extends Homey.Device {

  async onInit() {
    this.sn = this.getData().id;
    this._failures = 0;
    this._online = null;
    this._pollTimer = null;
    this._polling = false;
    this._snapshotLogged = false;
    this._resetStats();
    // Homey keeps a device warning across app restarts and updates, and only the Bluetooth fallback
    // clears it when the cloud comes back. Start clean: the first read sets it again if needed.
    await this.unsetWarning().catch(this.error);

    // Capabilities added after the first release.
    for (const capability of this.addedCapabilities) {
      if (!this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
    }
    this._missingReports = {};
    // Pre-fill the capacity for known models; 0 means unknown.
    if (!Number(this.getSetting('capacity_wh')) && this.defaultCapacityWh) {
      await this.setSettings({ capacity_wh: this.defaultCapacityWh }).catch(this.error);
    }
    await this._syncBackupCapabilities();

    for (const output of Object.keys(SWITCH_MAP)) {
      if (!this.hasCapability(`onoff.${output}`)) continue;
      this._listenOutput(output);
      // Optional switches were added with English-only titles before the app was translated.
      if (OPTIONAL_SWITCHES[output]) {
        await this.setCapabilityOptions(`onoff.${output}`, { ...OPTIONAL_SWITCHES[output], uiComponent: 'button' }).catch(this.error);
      }
    }

    if (!this.getStoreValue('bound')) {
      try {
        await this.cloud.bindDevices([this.sn]);
        await this.setStoreValue('bound', true);
      } catch (err) {
        // Not fatal: the device list already comes from this account.
        this.log('bindDevices failed:', err.message);
      }
    }

    if (this.getSetting('ble_scan')) {
      // Still on after a restart or update: read the baseline now, so the first change shows as a change.
      this._startBleScanAutoOff();
      this.homey.setTimeout(() => this._bleScan('start'), 5000);
    }
    this.restartPolling();
    // Deferred so getDevices() already includes this device.
    this.homey.setTimeout(() => this.homey.app.updateRealtime(), 1000);
    this._summaryTimer = this.homey.setInterval(() => this._logSummary(), SUMMARY_INTERVAL_MS);
    this._startBlePowerTimer();
    this._startNetworkTimer();
    this.log(`Power station ${this.getName()} initialized: sn=${maskSn(this.sn)} model=${this.getSetting('model') || '?'}`
      + ` capacity=${this.capacityWh || '?'}Wh poll=${this.getSetting('poll_interval')}s`
      + ` bleFallback=${this.getSetting('ble_fallback') ? 'on' : 'off'}`
      + ` powers=${this._blePowerIntervalMs ? `bluetooth/${this._blePowerIntervalMs / 1000}s` : 'cloud'}`
      + ` detailedLog=${this.detailedLog ? 'on' : 'off'}`);
  }

  get cloud() {
    return this.homey.app.cloud;
  }

  get detailedLog() {
    return Boolean(this.getSetting('debug_logging'));
  }

  // Timeline notification, unless the user turned them off for this device.
  _notify(key, extra = {}) {
    if (this.getSetting('timeline_notifications') === false) return;
    const excerpt = this.homey.__(key, { name: this.getName(), ...extra });
    this.homey.notifications.createNotification({ excerpt }).catch(this.error);
  }

  // "Went offline" goes to the Timeline only once the outage lasts OFFLINE_NOTIFY_MS, and
  // "back online" only after that notice; the Flow cards still fire on every change.
  _noteOfflineForTimeline(online) {
    if (!online) {
      if (this._offlineNotifyTimer || this._offlineNotified) return;
      this._offlineNotifyTimer = this.homey.setTimeout(() => {
        this._offlineNotifyTimer = null;
        this._offlineNotified = true;
        this._notify(this.getSetting('ble_fallback') ? 'timeline.offline_ble' : 'timeline.offline');
      }, OFFLINE_NOTIFY_MS);
      return;
    }
    if (this._offlineNotifyTimer) this.homey.clearTimeout(this._offlineNotifyTimer);
    this._offlineNotifyTimer = null;
    if (this._offlineNotified) this._notify('timeline.online');
    this._offlineNotified = false;
  }

  // ── Diagnostics ────────────────────────────────────────────────────────────

  _resetStats() {
    this._stats = {
      since: Date.now(), polls: 0, pollFails: 0, notifies: 0, bleReads: 0, bleFails: 0,
      lastAliveReads: 0, lastAliveFails: 0, lastError: null,
    };
  }

  _noteError(err) {
    this._stats.lastError = `${new Date().toISOString()} ${err.message}`;
  }

  // One line per hour so diagnostic reports show how the device behaved over time.
  _logSummary() {
    const st = this._stats;
    const minutes = Math.round((Date.now() - st.since) / 60000);
    this.log(`Summary (${minutes} min): cloudPolls=${st.polls} cloudFails=${st.pollFails}`
      + ` realtimeNotifies=${st.notifies} realtime=${this.homey.app.realtime.connected ? 'up' : 'down'}`
      + ` restHost=${this.cloud.restHost()}`
      + ` lastAliveReads=${st.lastAliveReads} lastAliveFails=${st.lastAliveFails}`
      + ` bleReads=${st.bleReads} bleFails=${st.bleFails} viaBle=${Boolean(this._viaBle)}`
      + ` online=${this._online} soc=${this.getCapabilityValue('measure_battery')}`
      + ` mode=${this.getCapabilityValue('bluetti_work_mode')}`
      + `${st.lastError ? ` lastError="${st.lastError}"` : ''}`);
    this._resetStats();
  }

  get capacityWh() {
    return Number(this.getSetting('capacity_wh')) || null;
  }

  // Backup time is only shown when the battery capacity is known.
  async _syncBackupCapabilities() {
    for (const capability of ['bluetti_backup_time', 'bluetti_backup_minutes']) {
      if (this.capacityWh && !this.hasCapability(capability)) await this.addCapability(capability).catch(this.error);
      if (!this.capacityWh && this.hasCapability(capability)) await this.removeCapability(capability).catch(this.error);
    }
  }

  // Home batteries such as the EP760 have their own driver (home_battery).
  get isLastAliveModel() {
    return isLastAliveModel(this.getSetting('model') || this.getStoreValue('model'), this.sn);
  }

  // Capabilities added after the first release, to devices paired before them.
  get addedCapabilities() {
    return ['bluetti_soc', 'bluetti_time_to_empty', 'bluetti_time_to_full', 'bluetti_connection', 'bluetti_connection_level'];
  }

  // Hook for the drivers built on this one, called with each cloud report.
  async _onCloudStates(states) {
    // An EP760 paired as a power station (before the home_battery driver): point to the right one.
    if (this.isLastAliveModel) {
      if (!this._homeBatteryLogged) this.log('This model belongs to the Home Battery driver: asking to add it again');
      this._homeBatteryLogged = true;
      await this.setWarning(this.homey.__('errors.use_home_battery')).catch(this.error);
      return;
    }
    const cloudHasPowers = POWER_FNCODES.some((fnCode) => states[fnCode] !== undefined);
    if (!cloudHasPowers && Object.keys(states).length && !this._noPowersLogged) {
      // A model without powers here: nothing is removed, the log asks for a report.
      this._noPowersLogged = true;
      this.log(`deviceStates has no powers for model ${this.getSetting('model') || '?'}; please report it`
        + ' (the unit\'s last report may have them, as on the EP760)');
    }
  }

  get defaultCapacityWh() {
    const model = String(this.getSetting('model') || this.getStoreValue('model') || '').toUpperCase();
    if (CAPACITY_WH[model]) return CAPACITY_WH[model];
    // The serial starts with the model, e.g. "EL30V22622110380002".
    const byPrefix = Object.keys(CAPACITY_WH).find((m) => String(this.sn).toUpperCase().startsWith(m));
    return byPrefix ? CAPACITY_WH[byPrefix] : null;
  }

  // How long the current loads would run from the battery if the grid failed now.
  // While actually running on battery, BLUETTI's own estimate is used (it is accurate then).
  async _updateBackup({ soc, load, onBattery, bluettiMinutes }) {
    if (!this.hasCapability('bluetti_backup_time') || soc === null || load === null) return;
    let minutes = null;
    if (onBattery && bluettiMinutes > 0) {
      minutes = bluettiMinutes;
    } else if (load >= BACKUP_MIN_LOAD_W) {
      minutes = Math.round(((soc / 100) * this.capacityWh * BACKUP_EFFICIENCY / load) * 60);
    }
    await this._set('bluetti_backup_time', minutes === null ? '–' : formatMinutes(minutes));
    if (minutes !== null) await this._set('bluetti_backup_minutes', minutes);
  }

  _fullLabel(soc, minutes) {
    return soc !== null && soc >= 100 && !(minutes > 0) ? this.homey.__('full') : formatMinutes(minutes);
  }

  // ── Polling ────────────────────────────────────────────────────────────────

  restartPolling(delayMs = 0) {
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    this._pollTimer = this.homey.setTimeout(() => this._pollLoop(), delayMs);
  }

  async _pollLoop() {
    this._pollTimer = null;
    await this.poll();
    if (this._deleted) return;
    // The real-time link pushes every change (including "went offline"), so polling is only a
    // safety net while it is up. Without it, or while the cloud reports the unit offline, use the setting.
    const configured = Math.max(15, Number(this.getSetting('poll_interval')) || 30);
    const realtimeUp = this.homey.app.realtime.connected && this._online === true;
    const intervalSec = realtimeUp ? Math.max(configured, REALTIME_POLL_SEC) : configured;
    if (!this._pollTimer) this._pollTimer = this.homey.setTimeout(() => this._pollLoop(), intervalSec * 1000);
  }

  async poll() {
    // A read asked for while one is running (after a command) runs again once it ends:
    // the running one may have started before the change.
    if (this._polling) {
      this._pollAgain = true;
      return;
    }
    this._polling = true;
    this._lastPollStart = Date.now();
    try {
      let product = await this._fetchProduct();
      if (!product || String(product.isBindByCurUser) === '0') {
        // Removing and re-adding the unit in the BLUETTI app drops the integration binding.
        if (await this._rebind()) product = await this._fetchProduct();
      }
      if (!product) throw new Error('Power station not returned by the BLUETTI cloud');
      this._failures = 0;
      this._authNotified = false;
      this._stats.polls += 1;
      if (!this._snapshotLogged || this.detailedLog) {
        // Full payload once per start (or every poll with detailed logging): the key to supporting new models.
        this._snapshotLogged = true;
        this.log(`Cloud data: model=${product.model} online=${product.online} bound=${product.isBindByCurUser}`
          + ` states: ${formatStates(product.stateList)}`);
      }
      this._checkRealtimeSilence(product);
      await this._applyProduct(product);
    } catch (err) {
      this._noteError(err);
      if (err instanceof BluettiAuthError) {
        this.error('Auth error:', err.message);
        if (!this._authNotified) {
          this._authNotified = true;
          this._notify('timeline.signed_out');
        }
        // Still read over Bluetooth, but tell the user to sign in again (Repair).
        if (!(await this._bleFallback('errors.auth'))) await this._setOffline(this.homey.__('errors.auth'));
      } else {
        this._failures += 1;
        this._stats.pollFails += 1;
        this.error(`Poll failed (${this._failures} in a row):`, err.message);
        if (this._failures >= MAX_FAILURES && !(await this._bleFallback())) {
          await this._setOffline(this.homey.__('errors.cloud', { message: err.message }));
        }
      }
    } finally {
      this._polling = false;
      if (this._pollAgain && !this._deleted) {
        this._pollAgain = false;
        this.restartPolling();
      }
    }
  }

  // The real-time link can stay connected (the server answers pings) while it no longer pushes
  // notifications. Values that keep changing between reads without any notification for
  // REALTIME_SILENCE_MS mean the link is silent: reconnect it. A change Homey commanded itself
  // is expected without a notification, so it does not count.
  _checkRealtimeSilence(product) {
    const signature = formatStates(product.stateList);
    const changed = this._lastSignature !== undefined && signature !== this._lastSignature;
    const notified = this._notifyTotal !== this._notifyTotalAtPoll || this._commandedSincePoll;
    this._lastSignature = signature;
    this._notifyTotalAtPoll = this._notifyTotal;
    this._commandedSincePoll = false;
    if (!this.homey.app.realtime.connected || !changed || notified) {
      this._silentSince = null;
      return;
    }
    if (!this._silentSince) this._silentSince = Date.now();
    if (Date.now() - this._silentSince >= REALTIME_SILENCE_MS) {
      this._silentSince = null;
      this.homey.app.restartSilentRealtime();
    }
  }

  async _fetchProduct() {
    const list = await this.cloud.getDeviceStates([this.sn]);
    return list.find((p) => String(p.sn) === String(this.sn)) || null;
  }

  // Binds this serial to the integration again; at most once per REBIND_INTERVAL_MS.
  async _rebind() {
    if (Date.now() - (this._lastRebind || 0) < REBIND_INTERVAL_MS) return false;
    this._lastRebind = Date.now();
    try {
      this.log('Power station not bound to this integration, binding again');
      await this.cloud.bindDevices([this.sn]);
      await this.setStoreValue('bound', true).catch(this.error);
      return true;
    } catch (err) {
      this.error('bindDevices failed:', err.message);
      return false;
    }
  }

  async _applyProduct(product) {
    const online = String(product.online) === '1';
    if (online !== this._online) {
      const previous = this._online;
      this._online = online;
      this.log(`Cloud reports the power station ${online ? 'online' : 'OFFLINE (no Wi-Fi/internet on the unit)'}`);
      if (previous !== null) {
        const card = online ? this.homey.app.cameOnlineTrigger : this.homey.app.wentOfflineTrigger;
        card.trigger(this).catch(this.error);
        this._noteOfflineForTimeline(online);
      }
      if (online && previous === false) {
        this._skipWorkModeOnce = true;
        // The first payload after reconnecting is half-filled (offline defaults such as working
        // mode 3 and 0 W). Keep the current values and read again once the unit has reported.
        this.log('Back online: waiting for the first full report');
        this.restartPolling(RECONNECT_SETTLE_MS);
        return;
      }
    }
    if (!online) {
      if (await this._bleFallback()) return;
      await this._setOffline(this.homey.__('errors.offline'));
      return;
    }
    const states = {};
    const entries = {};
    for (const entry of product.stateList || []) {
      if (!entry || !entry.fnCode) continue;
      states[entry.fnCode] = entry.fnValue;
      entries[entry.fnCode] = entry;
    }
    // Right after a reconnect the cloud can send its offline placeholder (0 %, 0 W, AC off) for a
    // few minutes. Applying it would raise Homey's low-battery alarm and fire false output triggers:
    // keep the current values (and Bluetooth) until the unit has really reported.
    if (isPlaceholder(states)) {
      if (!this._placeholderSince) {
        this._placeholderSince = Date.now();
        this.log('Cloud data is still the offline placeholder, keeping the current values');
      }
      // The working mode in the first full report after it is often still the placeholder's.
      this._skipWorkModeOnce = true;
      this.restartPolling(PLACEHOLDER_RETRY_MS);
      if (Date.now() - this._placeholderSince >= PLACEHOLDER_BLE_AFTER_MS) await this._bleFallback();
      return;
    }
    this._placeholderSince = null;

    if (this._viaBle) {
      this._viaBle = false;
      this.log('Cloud is back, leaving Bluetooth fallback');
      await this.unsetWarning().catch(this.error);
    }
    await this.setAvailable().catch(this.error);
    await this._setConnection('cloud');

    if (product.model && this.getSetting('model') !== product.model) {
      await this.setSettings({ model: String(product.model) }).catch(this.error);
    }

    await this._onCloudStates(states);

    const stalePowers = this._stalePowers(states);
    for (const [fnCode, capability] of Object.entries(NUMERIC_MAP)) {
      if (stalePowers && capability.startsWith('measure_power.')) continue;
      const value = toNumber(states[fnCode]);
      if (value !== null) await this._set(capability, value);
    }

    // Same SOC again as a sensor, so it shows next to the power readings
    // (measure_battery is always rendered on its own battery tab).
    const soc = toNumber(states.SOC);
    if (soc !== null) await this._set('bluetti_soc', soc);

    // Human-readable remaining times, like the BLUETTI app ("1d 9h 6m").
    const dsg = toNumber(states.DsgFullTime);
    if (dsg !== null) await this._set('bluetti_time_to_empty', formatMinutes(dsg));
    const chg = toNumber(states.ChgFullTime);
    if (chg !== null) await this._set('bluetti_time_to_full', this._fullLabel(soc, chg));

    const pvIn = toNumber(states.PVAllTotalPower);
    const gridIn = toNumber(states.GridAllTotalPower);
    const acOut = toNumber(states.ACLoadAllTotalPower);
    const dcOut = toNumber(states.DCLoadAllTotalPower);
    if (!stalePowers && [pvIn, gridIn, acOut, dcOut].some((v) => v !== null)) {
      // Positive = battery charging, negative = discharging (conversion losses ignored).
      const net = (pvIn || 0) + (gridIn || 0) - (acOut || 0) - (dcOut || 0);
      await this._set('measure_power', net);
      await this._updateBackup({
        soc, load: (acOut || 0) + (dcOut || 0), onBattery: net < -NET_DEADBAND_W, bluettiMinutes: dsg,
      });
    }

    if (Object.keys(states).length) this._reportedFnCodes = new Set(Object.keys(states));
    for (const [output, fnCode] of Object.entries(SWITCH_MAP)) {
      if (states[fnCode] === undefined) {
        // v0.4.4/v0.4.5 added the sleep switch when the cloud accepted the command, even on models
        // without sleep mode. One incomplete report is not enough to remove it (and break its Flows).
        if (OPTIONAL_SWITCHES[output] && this.hasCapability(`onoff.${output}`) && this._reportedFnCodes) {
          this._missingReports[output] = (this._missingReports[output] || 0) + 1;
          if (this._missingReports[output] >= OPTIONAL_REMOVE_AFTER) {
            await this.removeCapability(`onoff.${output}`).catch(this.error);
            this.log(`This model does not report ${fnCode}: removed onoff.${output}`);
          }
        }
        continue;
      }
      this._missingReports[output] = 0;
      if (OPTIONAL_SWITCHES[output] && !this.hasCapability(`onoff.${output}`)) await this._addOptionalOutput(output);
      await this._reportedOutputState(output, String(states[fnCode]) === '1', 'cloud');
    }

    if (this._skipWorkModeOnce) {
      this._skipWorkModeOnce = false;
    } else if (states.SetCtrlWorkMode !== undefined) {
      const mode = this._workModeLabel(entries.SetCtrlWorkMode);
      const previousMode = this.getCapabilityValue('bluetti_work_mode');
      if (previousMode && previousMode !== '–' && previousMode !== mode) this.log(`Working mode changed: ${previousMode} → ${mode}`);
      await this._set('bluetti_work_mode', mode);
    }
  }

  // True when the cloud's powers are stale (0 W everywhere, or the same powers for POWER_FROZEN_MS,
  // while an output is on) and the powers on screen come from elsewhere: first the unit's last
  // report in the cloud (getDeviceLastAlive), then Bluetooth when that is unavailable or stopped.
  _stalePowers(states) {
    // Bluetooth chosen as the power source: its readings win while they are recent.
    if (this._blePowerIntervalMs && (this._bleBusy || this._blePowersRecent())) {
      this._stopLastAliveTimer();
      this._lastAliveAppliedAt = 0;
      return true;
    }
    const powers = ['PVAllTotalPower', 'GridAllTotalPower', 'ACLoadAllTotalPower', 'DCLoadAllTotalPower'];
    const values = powers.map((fnCode) => toNumber(states[fnCode]));
    const signature = values.join(',');
    if (signature !== this._powerSignature) {
      this._powerSignature = signature;
      this._powerSignatureSince = Date.now();
    }
    const allZero = values.every((v) => v === 0);
    const frozen = values.some((v) => v) && Date.now() - this._powerSignatureSince >= POWER_FROZEN_MS;
    const outputOn = String(states.SetCtrlAc) === '1' || String(states.SetCtrlDc) === '1';
    if (!(allZero || frozen) || !outputOn) {
      if (this._stalePowersLogged) this.log('Cloud reports the powers again');
      this._stalePowersLogged = false;
      this._blePowersLogged = false;
      this._lastAliveAppliedAt = 0;
      this._stopLastAliveTimer();
      return false;
    }
    if (!this._stalePowersLogged) {
      this._stalePowersLogged = true;
      this.log(allZero
        ? 'Cloud reports 0 W with an output on, reading the powers from the unit\'s last report'
        : `Cloud powers unchanged for ${POWER_FROZEN_MS / 60000} min (${signature} W), checking the unit's last report`);
    }

    if (Date.now() >= (this._lastAliveBackoffUntil || 0)) {
      this._staleValues = values;
      this._staleAllZero = allZero;
      this._askLastAlive();
      // The unit refreshes its last report about every 30 s, while polls can be 5 min apart
      // (real-time link up): ask it on its own timer meanwhile.
      if (!this._lastAliveTimer) {
        this._lastAliveTimer = this.homey.setInterval(() => this._askLastAlive(), LAST_ALIVE_MIN_MS);
      }
      if (this._lastAliveBusy || this._lastAliveFresh()) return true;
    } else {
      this._stopLastAliveTimer();
    }
    return this._blePowers(values, allZero);
  }

  _askLastAlive() {
    if (this._deleted || this._lastAliveBusy || Date.now() < (this._lastAliveBackoffUntil || 0)) return;
    // Bluetooth chosen as the power source and working: the last report is not needed.
    if (this._blePowerIntervalMs && (this._bleBusy || this._blePowersRecent())) {
      this._stopLastAliveTimer();
      return;
    }
    // A few seconds of slack, so the timer and a poll do not skip each other.
    if (Date.now() - (this._lastAliveAskedAt || 0) < LAST_ALIVE_MIN_MS - 5000) return;
    // Not awaited: the rest of the cloud data should not wait for it.
    this._lastAliveBusy = this._readLastAlive(this._staleValues, this._staleAllZero).finally(() => {
      this._lastAliveBusy = null;
    });
  }

  _stopLastAliveTimer() {
    if (this._lastAliveTimer) this.homey.clearInterval(this._lastAliveTimer);
    this._lastAliveTimer = null;
  }

  // ── Bluetooth as the power source (setting ble_power_interval) ──────────────

  _blePowersRecent() {
    const hold = Math.max(3 * this._blePowerIntervalMs, 2 * 60000);
    return Boolean(this._bleLastOk && Date.now() - this._bleLastOk < hold);
  }

  _startBlePowerTimer() {
    if (this._blePowerTimer) this.homey.clearInterval(this._blePowerTimer);
    this._blePowerTimer = null;
    this._blePowerIntervalMs = (Number(this.getSetting('ble_power_interval')) || 0) * 1000;
    if (!this._blePowerIntervalMs) return;
    this._blePowerTimer = this.homey.setInterval(() => this._blePowerTick(), this._blePowerIntervalMs);
    this.homey.setTimeout(() => this._blePowerTick(), 3000);
  }

  _blePowerTick(force = false) {
    if (this._deleted || !this._blePowerIntervalMs || this._bleBusy) return;
    if (!force && Date.now() < (this._bleBackoffUntil || 0)) return;
    this._bleRead().catch((err) => {
      this._stats.bleFails += 1;
      this._noteError(err);
      this.error('Bluetooth power read failed:', err.message);
      // A phone holding the link: pause, the cloud's values (or the unit's last report) fill in.
      this._bleBackoffUntil = Date.now() + Math.max(BLE_BACKOFF_MS, this._blePowerIntervalMs);
    });
  }

  // After a command, show its effect on the powers as soon as a source can: one Bluetooth read
  // when Bluetooth is the power source, otherwise the unit's last report a little later.
  _refreshPowersAfterCommand() {
    if (this._blePowerIntervalMs) {
      this.homey.setTimeout(() => this._blePowerTick(true), 5000);
      return;
    }
    if (!this._lastAliveTimer) return;
    for (const delay of [15000, 40000]) {
      this.homey.setTimeout(() => {
        this._lastAliveAskedAt = 0;
        this._askLastAlive();
      }, delay);
    }
  }

  _lastAliveFresh() {
    return Boolean(this._lastAliveAppliedAt && Date.now() - this._lastAliveAppliedAt < LAST_ALIVE_HOLD_MS);
  }

  // Applies the powers of the unit's last report when it is new. Never logs the whole answer.
  async _readLastAlive(cloudValues, allZero) {
    this._lastAliveAskedAt = Date.now();
    let data;
    try {
      data = await this.cloud.getDeviceLastAlive(this.sn);
      this._stats.lastAliveReads += 1;
    } catch (err) {
      this._stats.lastAliveFails += 1;
      this._noteError(err);
      this._lastAliveAppliedAt = 0;
      this._lastAliveBackoffUntil = Date.now() + LAST_ALIVE_BACKOFF_MS;
      this._stopLastAliveTimer();
      this.log(`Cannot read the unit's last report (${err.message}); asking again in`
        + ` ${LAST_ALIVE_BACKOFF_MS / 60000} min${this.getSetting('ble_fallback') ? ', Bluetooth meanwhile' : ''}`);
      return;
    }
    const stamp = data && data.timestamp ? String(data.timestamp) : null;
    const read = data && data.allFieldIsNull !== true
      ? [data.powerPvIn, data.powerGridIn, data.powerAcOut, data.powerDcOut].map(toNumber)
      : null;
    // The timestamp is in the account's local time without an offset: only compare it, never parse it.
    const isNew = stamp !== null && (this._lastAliveStamp === undefined || stamp !== this._lastAliveStamp);
    this._lastAliveStamp = stamp;
    if (isNew) this._lastAliveStampSeenAt = Date.now();
    if (this.detailedLog) {
      const age = this._lastAliveStampSeenAt ? Math.round((Date.now() - this._lastAliveStampSeenAt) / 1000) : null;
      this.log(`Unit's last report: ${read ? `grid ${read[1]} W, AC ${read[2]} W, PV ${read[0]} W, DC ${read[3]} W` : 'empty'}`
        + ` (${isNew ? 'new' : `unchanged for ${age} s`})`);
    }
    if (!read || read.some((v) => v === null) || !isNew) {
      if (this._lastAliveAppliedAt) {
        this.log(`The unit's last report stopped updating${this.getSetting('ble_fallback') ? ', reading the powers over Bluetooth' : ''}`);
      }
      this._lastAliveAppliedAt = 0;
      return;
    }
    if (!allZero && read.every((v, i) => Math.abs(v - cloudValues[i]) <= POWER_AGREE_W)) {
      // A steady load also keeps the cloud's powers unchanged: the cloud is right after all.
      this._powerSignatureSince = Date.now();
      this._stalePowersLogged = false;
      this.log('The unit\'s last report has the same powers as the cloud: a steady load, trusting the cloud again');
      this._stopLastAliveTimer();
      return;
    }
    // Bluetooth chosen as the power source and working: do not mix the two.
    if (this._blePowerIntervalMs && this._blePowersRecent()) return;
    const [pvIn, gridIn, acOut, dcOut] = read;
    if (!this._lastAliveAppliedAt) this.log(`Powers from the unit's last report: grid ${gridIn} W, AC ${acOut} W, PV ${pvIn} W, DC ${dcOut} W`);
    this._lastAliveAppliedAt = Date.now();
    await this._set('measure_power.pv_in', pvIn);
    await this._set('measure_power.grid_in', gridIn);
    await this._set('measure_power.ac_out', acOut);
    await this._set('measure_power.dc_out', dcOut);
    const net = pvIn + gridIn - acOut - dcOut;
    await this._set('measure_power', net);
    await this._updateBackup({
      soc: this.getCapabilityValue('measure_battery'),
      load: acOut + dcOut,
      onBattery: net < -NET_DEADBAND_W,
      bluettiMinutes: this.getCapabilityValue('bluetti_discharge_time'),
    });
  }

  // Bluetooth reads for the powers while the cloud's are stale and its last report is not usable.
  // Reads every POWER_TOPUP_MS, or POWER_TOPUP_IDLE_MS while Bluetooth also reads 0 W.
  _blePowers(values, allZero) {
    if (!this.getSetting('ble_fallback')) return false;
    if (!this._blePowersLogged) {
      this._blePowersLogged = true;
      this.log('Reading the powers over Bluetooth');
    }
    const interval = this._bleLastLoad === 0 ? POWER_TOPUP_IDLE_MS : POWER_TOPUP_MS;
    // A minute of slack: polls come every 5 min too, and one landing a few seconds early
    // would otherwise push the read to the next poll (10 min).
    const due = Date.now() - (this._bleLastOk || 0) >= interval - 60000;
    if (due && !this._bleBusy && Date.now() >= (this._bleBackoffUntil || 0)) {
      // Not awaited: a Bluetooth read takes 5-16 s and the rest of the cloud data should not wait.
      this._bleRead().then((ble) => {
        if (allZero || !ble) return;
        // A steady load (a router, a NAS) also keeps the cloud's powers unchanged: if Bluetooth
        // reads the same, trust the cloud again for another POWER_FROZEN_MS.
        const read = [ble.dc_input_power, ble.ac_input_power, ble.ac_output_power, ble.dc_output_power];
        if (read.every((v, i) => v !== null && Math.abs(v - values[i]) <= POWER_AGREE_W)) {
          this._powerSignatureSince = Date.now();
          this._stalePowersLogged = false;
          this.log('Bluetooth reads the same powers as the cloud: a steady load, trusting the cloud again');
        }
      }).catch((err) => {
        this._stats.bleFails += 1;
        this._noteError(err);
        this.error('Bluetooth power read failed:', err.message);
        this._bleBackoffUntil = Date.now() + BLE_BACKOFF_MS;
      });
    }
    // Keep the cloud's stale powers off screen while a Bluetooth read is running or recent.
    return Boolean(this._bleBusy || (this._bleLastOk && Date.now() - this._bleLastOk < POWER_HOLD_MS));
  }

  _workModeLabel(entry) {
    const value = String(entry.fnValue);
    if (WORK_MODES[value]) return this.homey.__(`work_mode.${WORK_MODES[value]}`);
    // Unknown code: use the cloud's own label when it sends one.
    const option = (entry.supportModeValues || []).find((v) => String(v.code) === value);
    if (option && option.name) return String(option.name);
    return value;
  }

  // Neither the cloud nor Bluetooth reaches the power station.
  async _setOffline(message) {
    await this._setConnection('offline');
    await this.setUnavailable(message).catch(this.error);
  }

  // How Homey reaches the power station: cloud, bluetooth or offline. Fires "Connection changed".
  async _setConnection(connection) {
    const previous = this.getCapabilityValue('bluetti_connection');
    await this._set('bluetti_connection', connection);
    await this._set('bluetti_connection_level', CONNECTION_LEVELS[connection]);
    if (previous && previous !== connection) {
      this.log(`Connection ${previous} → ${connection}`);
      this.homey.app.connectionChangedTrigger.trigger(this, {}, { connection }).catch(this.error);
    }
  }

  getConnection() {
    return this.getCapabilityValue('bluetti_connection');
  }

  async _set(capability, value) {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error);
  }

  // The cloud pushed "this device changed": re-read soon, coalescing bursts.
  onCloudNotification() {
    this._stats.notifies += 1;
    this._notifyTotal = (this._notifyTotal || 0) + 1;
    if (this.detailedLog) this.log('Real-time notification from cloud');
    const notifiedAt = Date.now();
    if (this._notifyTimer) return;
    this._notifyTimer = this.homey.setTimeout(() => {
      this._notifyTimer = null;
      // A read that started after the notification already has the new values.
      if (this._lastPollStart >= notifiedAt) return;
      if (this._polling) this._pollAgain = true;
      else this.restartPolling();
    }, NOTIFY_DEBOUNCE_MS);
  }

  // ── Bluetooth fallback ─────────────────────────────────────────────────────

  get ble() {
    if (!this._ble) this._ble = new BluettiBleReader({ homey: this.homey, log: (...a) => this.log(...a) });
    return this._ble;
  }

  // Diagnostics: reads the control registers over Bluetooth and logs what changed since the last
  // scan. Comparing scans around a cloud command shows which register holds a setting that
  // bluetti-bt-lib does not map yet, such as sleep mode.
  // Changes close together share one scan, labelled with all of them.
  _scheduleBleScan(reason) {
    if (this._bleScanTimer) this.homey.clearTimeout(this._bleScanTimer);
    this._bleScanReasons = [...(this._bleScanReasons || []), reason];
    this._bleScanTimer = this.homey.setTimeout(() => {
      const reasons = this._bleScanReasons.join(', ');
      this._bleScanTimer = null;
      this._bleScanReasons = [];
      this._bleScan(reasons);
    }, BLE_SCAN_DELAY_MS);
  }

  _startBleScanAutoOff() {
    if (this._bleScanOffTimer) this.homey.clearTimeout(this._bleScanOffTimer);
    this._bleScanOffTimer = this.homey.setTimeout(async () => {
      this._bleScanOffTimer = null;
      if (this._bleScanTimer) this.homey.clearTimeout(this._bleScanTimer);
      this._bleScanTimer = null;
      // setSettings does not call onSettings, so this is the whole switch-off.
      await this.setSettings({ ble_scan: false }).catch(this.error);
      this.log('Bluetooth register scan turned off after 1 hour');
    }, BLE_SCAN_AUTO_OFF_MS);
  }

  async _bleScan(reason) {
    const end = BLE_SCAN_START + BLE_SCAN_COUNT - 1;
    try {
      const values = await this._bleExclusive(() => this._bleWithAd((ad) => this.ble.readRange(ad, BLE_SCAN_START, BLE_SCAN_COUNT)));
      const previous = this._bleScanValues;
      this._bleScanValues = values;
      const at = (i) => BLE_SCAN_START + i;
      if (!previous) {
        this._bleScanFirst = values;
        this._bleScanCounts = new Map();
        const set = values.map((v, i) => (v ? `${at(i)}=${v}` : null)).filter(Boolean);
        const refused = values.filter((v) => v === null).length;
        this.log(`BLE scan (${reason}) ${BLE_SCAN_START}-${end}: ${set.join(' ') || 'all 0'}; ${refused} refused`);
        return;
      }
      const changes = values.map((v, i) => (v !== previous[i] ? `${at(i)}: ${previous[i]}→${v}` : null)).filter(Boolean);
      values.forEach((v, i) => {
        if (v !== previous[i]) this._bleScanCounts.set(i, (this._bleScanCounts.get(i) || 0) + 1);
      });
      // Every scan repeats the history since the first one, so a diagnostic report that only
      // holds the last few minutes of log still shows all changes.
      const history = [...this._bleScanCounts].sort(([a], [b]) => a - b)
        .map(([i, n]) => `${at(i)} ${this._bleScanFirst[i]}→${values[i]}${n > 1 ? ` (${n}×)` : ''}`);
      this.log(`BLE scan (${reason}): ${changes.length ? changes.join(', ') : 'no changes'}`
        + `; since start: ${history.join(', ') || 'no changes'}`);
    } catch (err) {
      this.error(`BLE scan (${reason}) failed:`, err.message);
    }
  }

  // Cloud unusable: read over Bluetooth instead. Returns true when values are current.
  // The Connection sensor shows Bluetooth; a warning is only set when the user must act (signed out).
  async _bleFallback(warningKey = null) {
    if (!this.getSetting('ble_fallback')) return false;
    const recentOk = () => Boolean(this._viaBle && this._bleLastOk && Date.now() - this._bleLastOk < BLE_STALE_MS);
    if (this._bleLastOk && Date.now() - this._bleLastOk < BLE_MIN_INTERVAL_MS) return true;
    if (Date.now() < (this._bleBackoffUntil || 0)) return recentOk();
    try {
      await this._bleRead();
      if (!this._viaBle) {
        this._viaBle = true;
        this.log('Cloud unavailable, using Bluetooth fallback');
        // Bluetooth has no working mode register: show it as unknown rather than stale.
        await this._set('bluetti_work_mode', '–');
      }
      await this.setAvailable().catch(this.error);
      await this._setConnection('bluetooth');
      if (warningKey) await this.setWarning(this.homey.__(warningKey)).catch(this.error);
      return true;
    } catch (err) {
      this._stats.bleFails += 1;
      this._noteError(err);
      this.error('Bluetooth read failed:', err.message);
      // Refused or not advertising: most likely a phone holds the link. Back off and keep the
      // last Bluetooth values on screen while they are recent.
      this._bleBackoffUntil = Date.now() + BLE_BACKOFF_MS;
      this.log(`Bluetooth paused for ${BLE_BACKOFF_MS / 60000} min`);
      return recentOk();
    }
  }

  // ── Network details over Bluetooth ─────────────────────────────────────────

  _startNetworkTimer() {
    if (this._networkTimer) this.homey.clearInterval(this._networkTimer);
    if (this._networkFirstTimer) this.homey.clearTimeout(this._networkFirstTimer);
    this._networkTimer = this.homey.setInterval(() => this._readNetworkInfo(), NETWORK_INTERVAL_MS);
    this._networkFirstTimer = this.homey.setTimeout(() => {
      this._networkFirstTimer = null;
      this._readNetworkInfo();
    }, NETWORK_FIRST_MS);
  }

  // Shows the unit's Wi-Fi connection in the device settings. Only with the Bluetooth fallback on
  // (the user agreed to Bluetooth reads), and not while a phone holds the link.
  async _readNetworkInfo() {
    if (this._deleted || !this.getSetting('ble_fallback') || this._networkBusy) return;
    if (Date.now() < (this._bleBackoffUntil || 0)) return;
    this._networkBusy = true;
    try {
      const started = Date.now();
      const net = await this._bleExclusive(() => this._bleWithAd((ad) => this.ble.readNetwork(ad)));
      // SSID and MAC stay out of the log: diagnostic reports carry it.
      this.log(`Network details read over Bluetooth in ${Date.now() - started} ms: ip=${net.ip || '–'}`
        + ` signal=${net.rssi === null ? '–' : `${net.rssi} dBm`}`);
      const time = new Date().toLocaleString('en-GB', {
        timeZone: this.homey.clock.getTimezone(), day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
      });
      await this.setSettings({
        net_wifi: net.ssid ? `${net.ssid}${net.rssi === null ? '' : ` (${net.rssi} dBm)`}` : '–',
        net_ip: net.ip || '–',
        net_gateway: net.gateway || '–',
        net_netmask: net.netmask || '–',
        net_mac: net.mac || '–',
        net_read: time,
      }).catch(this.error);
    } catch (err) {
      this._noteError(err);
      this.error('Network details over Bluetooth failed:', err.message);
    } finally {
      this._networkBusy = false;
    }
  }

  // The unit takes one Bluetooth connection at a time: reads and commands wait for each other.
  _bleExclusive(fn) {
    const run = (this._bleChain || Promise.resolve()).then(fn);
    this._bleChain = run.catch(() => {});
    return run;
  }

  // Finds the power station, reusing the last advertisement: finding it again costs ~10 s.
  // If that one went stale, finds the power station again and retries once.
  async _bleWithAd(fn) {
    const find = async () => {
      const found = await this.ble.findAdvertisement({ peripheralUuid: this.getStoreValue('ble_uuid'), serial: this.sn });
      if (!found) throw new Error(this.homey.__('ble.not_found'));
      if (found.uuid && found.uuid !== this.getStoreValue('ble_uuid')) await this.setStoreValue('ble_uuid', found.uuid).catch(this.error);
      return found;
    };
    let ad = this._bleAd;
    let result;
    try {
      if (!ad) ad = await find();
      result = await fn(ad);
    } catch (err) {
      if (!this._bleAd) throw err;
      this.log(`Cached Bluetooth advertisement failed (${err.message}), searching again`);
      this._bleAd = null;
      ad = await find();
      result = await fn(ad);
    }
    this._bleAd = ad;
    return result;
  }

  async _bleRead() {
    if (this._bleBusy) return this._bleBusy;
    this._bleBusy = this._bleExclusive(async () => {
      const started = Date.now();
      const { values, outputs } = await this._bleWithAd((ad) => this.ble.read(ad));
      this._bleLastOk = Date.now();
      this._stats.bleReads += 1;
      this.log(`Bluetooth read in ${Date.now() - started} ms:`, JSON.stringify(values), 'outputs:', JSON.stringify(outputs));
      await this._applyBleValues(values);
      for (const [output, on] of Object.entries(outputs)) await this._reportedOutputState(output, on, 'power station');
      const time = new Date().toLocaleTimeString('en-GB', { timeZone: this.homey.clock.getTimezone() });
      await this.setSettings({
        ble_status: this.homey.__('ble.status_ok', { time, soc: values.soc === null ? '–' : values.soc }),
      }).catch(this.error);
      return values;
    }).finally(() => {
      this._bleBusy = null;
    });
    return this._bleBusy;
  }

  async _applyBleValues(v) {
    // Values the model refused are null: those capabilities keep their last value.
    const soc = v.soc !== null && v.soc <= 100 ? v.soc : null;
    if (soc !== null) {
      await this._set('measure_battery', soc);
      await this._set('bluetti_soc', soc);
    }
    const powers = {
      'measure_power.pv_in': v.dc_input_power,
      'measure_power.grid_in': v.ac_input_power,
      'measure_power.ac_out': v.ac_output_power,
      'measure_power.dc_out': v.dc_output_power,
    };
    for (const [capability, value] of Object.entries(powers)) {
      if (value !== null) await this._set(capability, value);
    }
    this._bleLastLoad = v.ac_output_power === null || v.dc_output_power === null
      ? null : v.ac_output_power + v.dc_output_power;
    if (Object.values(powers).includes(null)) return;
    const net = v.dc_input_power + v.ac_input_power - v.ac_output_power - v.dc_output_power;
    await this._set('measure_power', net);
    // One "time remaining" register: towards full when charging, otherwise towards empty. The
    // unit (and the cloud's DsgFullTime) also give the towards-empty value in pass-through, as the
    // BLUETTI app shows it: keep it, so the value does not flip between cloud and Bluetooth reads.
    if (v.time_remaining_min !== null) {
      const remaining = formatMinutes(v.time_remaining_min);
      const charging = net > NET_DEADBAND_W;
      await this._set('bluetti_time_to_empty', charging ? '–' : remaining);
      await this._set('bluetti_time_to_full', charging ? remaining : this._fullLabel(soc, 0));
    }
    await this._updateBackup({
      soc,
      load: v.ac_output_power + v.dc_output_power,
      onBattery: net < -NET_DEADBAND_W,
      bluettiMinutes: v.time_remaining_min,
    });
  }

  // ── Control ────────────────────────────────────────────────────────────────

  async setOutput(output, on) {
    const fnCode = SWITCH_MAP[output];
    if (!fnCode) throw new Error(`Unknown output ${output}`);
    // An output may power the router or Homey itself: switching it off would cut Homey off.
    const held = output.replace(/_eco$/, '');
    if (KEEP_ON_SETTINGS[held] && this.getSetting(KEEP_ON_SETTINGS[held])) {
      const name = held.toUpperCase();
      const key = output === held ? (!on && 'errors.output_locked') : (on && 'errors.eco_locked');
      if (key) {
        this.log(`Refused to turn ${output} ${on ? 'on' : 'off'}: ${KEEP_ON_SETTINGS[held]} is set`);
        throw new Error(this.homey.__(key, { output: name }));
      }
    }
    // The cloud accepts commands for an offline unit and drops them: go over Bluetooth instead.
    // A switch Bluetooth cannot set (sleep mode) still goes to the cloud when only the cloud's
    // data requests fail: the unit itself is online and the command endpoint may still answer.
    // Bluetooth chosen for the power readings: Homey is near the unit, so switch the outputs
    // Bluetooth can set directly too, without waiting for the (often slow) cloud. Falls back to
    // the cloud when Bluetooth is unavailable; a refusal by the unit itself is final.
    if (this._blePowerIntervalMs && BluettiBleReader.hasOutput(output) && this._online !== false
      && !this._viaBle && Date.now() >= (this._bleBackoffUntil || 0)) {
      this._requireOutput(output);
      try {
        await this._setOutputOverBle(output, on);
        this._holdCommand(output, on);
        this._refreshPowersAfterCommand();
        return;
      } catch (err) {
        if (err.code === 'BLE_REFUSED') throw err;
        this.log(`Bluetooth command failed (${err.message}), sending it through the cloud`);
      }
    }
    const bleOnly = this._online === false || this._viaBle;
    if (bleOnly && (this._online === false || BluettiBleReader.hasOutput(output))) {
      this._requireOutput(output);
      await this._setOutputOverBle(output, on);
      return;
    }
    // An optional switch (sleep mode) appears once the cloud reports it. Before the first report,
    // send the command anyway; afterwards a model that does not report it does not support it.
    // (The cloud's "ok" proves nothing: it accepts commands a model ignores.)
    if (this._reportedFnCodes) this._requireOutput(output);
    this.log(`Setting ${fnCode} → ${on ? 1 : 0}`);
    try {
      await this.cloud.control(this.sn, fnCode, on ? '1' : '0');
    } catch (err) {
      this._noteError(err);
      if (!(err instanceof BluettiAuthError) && /timed out/i.test(err.message) && !bleOnly) {
        // The cloud usually applies a command it answers late (seen: 8 s timeout, applied within a
        // minute). Reporting a failure would flip the switch back and invite a second tap, so keep
        // it as commanded and confirm by reading again; only a state that still disagrees after
        // COMMAND_HOLD_MS flips it back.
        this.log(`Command ${fnCode} → ${on ? 1 : 0} not confirmed in time, keeping the switch while the power station applies it`);
        this._commandedSincePoll = true;
        this._holdCommand(output, on);
        if (this.hasCapability(`onoff.${output}`)) await this._setOutputState(output, on, 'Homey');
        for (const delay of UNCONFIRMED_REREAD_MS) this.homey.setTimeout(() => !this._deleted && this.poll(), delay);
        // Bluetooth reaches the unit directly for the switches it can set: send it there too
        // (setting the same state twice is harmless).
        if (this.getSetting('ble_fallback') && BluettiBleReader.hasOutput(output)) {
          this._setOutputOverBle(output, on).catch((e) => this.log(`Bluetooth copy of the command failed: ${e.message}`));
        }
        this._refreshPowersAfterCommand();
        return;
      }
      this.error(`Command ${fnCode} failed:`, err.message);
      if (err instanceof BluettiAuthError) throw err;
      if (bleOnly) {
        throw new Error(this.homey.__('errors.cloud_only', {
          output: this.homey.__(`outputs.${output}`), message: err.message,
        }));
      }
      throw new Error(this.homey.__('errors.cloud', { message: err.message }));
    }

    this._commandedSincePoll = true;
    this._holdCommand(output, on);
    if (this.hasCapability(`onoff.${output}`)) await this._setOutputState(output, on, 'Homey');
    this.restartPolling(POST_COMMAND_POLL_MS);
    this._refreshPowersAfterCommand();
  }

  async _setOutputOverBle(output, on) {
    if ((!this.getSetting('ble_fallback') && !this._blePowerIntervalMs) || !BluettiBleReader.hasOutput(output)) {
      throw new Error(this.homey.__('errors.offline'));
    }
    this.log(`Setting ${output} → ${on ? 1 : 0} over Bluetooth`);
    let state;
    try {
      state = await this._bleExclusive(() => this._bleWithAd((ad) => this.ble.setOutput(ad, output, on)));
    } catch (err) {
      this._noteError(err);
      this.error(`Bluetooth command ${output} failed:`, err.message);
      throw new Error(this.homey.__('errors.ble_command', { message: err.message }));
    }
    // Store what the unit reports, so a refused command does not show as done.
    await this._setOutputState(output, state, 'Homey over Bluetooth');
    if (state !== on) {
      const refused = new Error(this.homey.__('errors.ble_refused'));
      refused.code = 'BLE_REFUSED';
      throw refused;
    }
  }

  _holdCommand(output, on) {
    if (!this._commandHold) this._commandHold = {};
    this._commandHold[output] = { on, until: Date.now() + COMMAND_HOLD_MS };
  }

  // A state reported by the cloud or read over Bluetooth. While a recent command is held, a
  // disagreeing report is the old state (not applied yet) and is ignored; after COMMAND_HOLD_MS
  // it counts, and the switch shows what the unit really did.
  async _reportedOutputState(output, on, source) {
    const held = this._commandHold && this._commandHold[output];
    if (held) {
      if (on === held.on) {
        delete this._commandHold[output];
      } else if (Date.now() < held.until) {
        return;
      } else {
        delete this._commandHold[output];
        this.log(`Command ${output} → ${held.on ? 'on' : 'off'} was not applied by the power station`);
      }
    }
    await this._setOutputState(output, on, source);
  }

  // Optional switches (sleep mode) exist only on some models.
  _requireOutput(output) {
    if (!this.hasCapability(`onoff.${output}`)) {
      throw new Error(this.homey.__('errors.not_supported', { output: this.homey.__(`outputs.${output}`) }));
    }
  }

  isOutputOn(output) {
    this._requireOutput(output);
    return this.getCapabilityValue(`onoff.${output}`) === true;
  }

  _listenOutput(output) {
    this.registerCapabilityListener(`onoff.${output}`, async (value) => this.setOutput(output, value));
  }

  async _addOptionalOutput(output) {
    const capability = `onoff.${output}`;
    try {
      await this.addCapability(capability);
      await this.setCapabilityOptions(capability, { ...OPTIONAL_SWITCHES[output], uiComponent: 'button' });
      this._listenOutput(output);
      this.log(`This model supports ${output}: added ${capability}`);
    } catch (err) {
      this.error(`Could not add ${capability}:`, err.message);
    }
  }

  // Stores an output state and fires "output changed" once per real change.
  async _setOutputState(output, on, source) {
    const capability = `onoff.${output}`;
    // A switch this device does not have (an optional one, or another driver's device).
    if (!this.hasCapability(capability)) return;
    const previous = this.getCapabilityValue(capability);
    await this._set(capability, on);
    if (previous !== null && previous !== on) {
      this.log(`Output ${output} turned ${on ? 'on' : 'off'} (by ${source})`);
      if (output === 'sleep') this.homey.app.sleepChangedTrigger.trigger(this, { state: on }).catch(this.error);
      else this.homey.app.outputChangedTrigger.trigger(this, { state: on }, { output }).catch(this.error);
      if (this.getSetting('ble_scan')) this._scheduleBleScan(`${output} ${on ? 'on' : 'off'}`);
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async onSettings({ newSettings, changedKeys }) {
    this.log(`Settings changed: ${changedKeys.map((k) => `${k}=${newSettings[k]}`).join(' ')}`);
    if (changedKeys.includes('poll_interval')) this.restartPolling(1000);
    if (changedKeys.includes('ble_power_interval')) {
      // Settings are saved after this handler returns.
      this.homey.setTimeout(() => {
        this._bleBackoffUntil = 0;
        this._lastAliveAskedAt = 0; // back to the cloud: ask the unit's last report right away
        this._startBlePowerTimer();
        this.restartPolling(1000);
      }, 500);
    }
    if (changedKeys.includes('capacity_wh')) {
      // Settings are saved after this handler returns, so apply them right after.
      this.homey.setTimeout(() => {
        this._syncBackupCapabilities().then(() => this.restartPolling(500)).catch(this.error);
      }, 500);
    }
    if (changedKeys.includes('ble_scan')) {
      if (newSettings.ble_scan) {
        this._bleScanValues = null;
        this._startBleScanAutoOff();
        this.homey.setTimeout(() => this._bleScan('start'), 500);
      } else if (this._bleScanOffTimer) {
        this.homey.clearTimeout(this._bleScanOffTimer);
        this._bleScanOffTimer = null;
      }
    }
    if (changedKeys.includes('ble_fallback')) {
      if (newSettings.ble_fallback) {
        // Test right away so the user sees whether Bluetooth works, without waiting for an outage.
        this.homey.setTimeout(() => {
          this._bleRead().then(() => this._readNetworkInfo()).catch(async (err) => {
            this.error('Bluetooth test failed:', err.message);
            await this.setSettings({ ble_status: this.homey.__('ble.status_error', { message: err.message }) }).catch(this.error);
          });
        }, 500);
      } else if (this._viaBle) {
        this._viaBle = false;
        await this.unsetWarning().catch(this.error);
        this.restartPolling(1000);
      }
    }
  }

  _stop() {
    this._deleted = true;
    if (this._summaryTimer) this.homey.clearInterval(this._summaryTimer);
    if (this._pollTimer) this.homey.clearTimeout(this._pollTimer);
    if (this._notifyTimer) this.homey.clearTimeout(this._notifyTimer);
    if (this._bleScanTimer) this.homey.clearTimeout(this._bleScanTimer);
    if (this._bleScanOffTimer) this.homey.clearTimeout(this._bleScanOffTimer);
    if (this._offlineNotifyTimer) this.homey.clearTimeout(this._offlineNotifyTimer);
    this._stopLastAliveTimer();
    if (this._networkTimer) this.homey.clearInterval(this._networkTimer);
    if (this._networkFirstTimer) this.homey.clearTimeout(this._networkFirstTimer);
    this._networkTimer = null;
    this._networkFirstTimer = null;
    if (this._blePowerTimer) this.homey.clearInterval(this._blePowerTimer);
    this._blePowerTimer = null;
    this._pollTimer = null;
    this._notifyTimer = null;
    this._bleScanTimer = null;
    this._bleScanOffTimer = null;
    this._offlineNotifyTimer = null;
  }

  async onDeleted() {
    this._stop();
    this.log(`Power station ${this.getName()} removed`);
    this.homey.setTimeout(() => this.homey.app.updateRealtime(), 1000);
  }

  async onUninit() {
    this._stop();
  }

}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// 1986 → "1d 9h 6m"; 0 means "not applicable" (not charging / not discharging).
// The cloud's stand-in report for a unit that just reconnected: everything zero. A unit with a
// truly empty battery is switched off, so it never sends this while online.
function isPlaceholder(states) {
  const zero = (fnCode) => toNumber(states[fnCode]) === 0;
  return zero('SOC') && zero('DsgFullTime') && zero('ChgFullTime')
    && ['PVAllTotalPower', 'GridAllTotalPower', 'ACLoadAllTotalPower', 'DCLoadAllTotalPower']
      .every((fnCode) => states[fnCode] === undefined || zero(fnCode));
}

function formatMinutes(total) {
  const minutes = Math.round(total);
  if (minutes <= 0) return '–';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || parts.length === 0) parts.push(`${m}m`);
  return parts.join(' ');
}

module.exports = PowerStationDevice;
// Shared with the drivers built on this one (home_battery).
module.exports.toNumber = toNumber;
module.exports.NET_DEADBAND_W = NET_DEADBAND_W;
module.exports.LAST_ALIVE_HOLD_MS = LAST_ALIVE_HOLD_MS;
