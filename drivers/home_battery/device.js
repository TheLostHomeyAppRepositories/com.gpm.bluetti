'use strict';

// BLUETTI home batteries (EP760, stored at pairing as "PBOX-EP760"). Built on the power station
// device: same sign-in, polling, real-time link and diagnostics. Differences:
// - deviceStates has only SOC, SetCtrlPowerOn and InvWorkState: the powers, battery voltage and
//   health and solar total come from the unit's last report (getDeviceLastAlive), every minute;
// - no AC/DC/ECO switches, working mode or remaining times;
// - the main ESS switch (SetCtrlPowerOn) is a read-only sensor: switching it off by mistake would
//   stop charging and backup, so that stays in the BLUETTI app or on the unit;
// - no Bluetooth: its register map is the portable units'.
// EP760 support by Fabrice Demange (FJ-Consulting), checked on his unit.

const PowerStationDevice = require('../power_station/device');

const { toNumber, NET_DEADBAND_W, LAST_ALIVE_HOLD_MS } = PowerStationDevice;
const { maskSn } = require('../../lib/diag');

// The unit refreshes its last report about once a minute.
const LAST_ALIVE_SOURCE_MS = 60000;
const POWER_FNCODES = ['PVAllTotalPower', 'GridAllTotalPower', 'ACLoadAllTotalPower', 'DCLoadAllTotalPower'];

class HomeBatteryDevice extends PowerStationDevice {

  get addedCapabilities() {
    return ['bluetti_connection', 'bluetti_connection_level'];
  }

  async _onCloudStates(states) {
    // Should BLUETTI add the powers to deviceStates, they are used as on the portable units.
    if (POWER_FNCODES.some((fnCode) => states[fnCode] !== undefined)) this._stopLastAliveSource();
    else await this._startLastAliveSource();
    await this._applyEssSwitch(states);
  }

  // No Bluetooth on this driver.
  async _bleFallback() {
    return false;
  }

  _startBlePowerTimer() {
    this._blePowerIntervalMs = 0;
  }

  _startNetworkTimer() {}

  _stop() {
    super._stop();
    if (this._lastAliveSourceTimer) this.homey.clearInterval(this._lastAliveSourceTimer);
    this._lastAliveSourceTimer = null;
  }

  async _startLastAliveSource() {
    if (this._lastAliveSourceTimer) return;
    this.log('Reading the powers from the unit\'s last report every minute');
    this._lastAliveSourceTimer = this.homey.setInterval(() => this._readLastAliveSource(), LAST_ALIVE_SOURCE_MS);
    this._readLastAliveSource();
  }

  // Main ESS switch (SetCtrlPowerOn), read only: battery charging stops while it is off.
  async _applyEssSwitch(states) {
    if (states.SetCtrlPowerOn === undefined) return;
    const on = String(states.SetCtrlPowerOn) === '1';
    const previous = this.getCapabilityValue('bluetti_ess');
    await this._set('bluetti_ess', on);
    if (previous !== null && previous !== on) {
      this.log(`ESS switch turned ${on ? 'on' : 'off'}`);
      this.homey.app.essChangedTrigger.trigger(this, { state: on }).catch(this.error);
    }
  }

  _stopLastAliveSource() {
    if (!this._lastAliveSourceTimer) return;
    this.homey.clearInterval(this._lastAliveSourceTimer);
    this._lastAliveSourceTimer = null;
    this.log('deviceStates reports powers: using them instead of the unit\'s last report');
  }

  async _readLastAliveSource() {
    if (this._deleted || this._lastAliveSourceBusy) return;
    this._lastAliveSourceBusy = true;
    try {
      const data = await this.cloud.getDeviceLastAlive(this.sn);
      this._stats.lastAliveReads += 1;
      if (!this._lastAliveSourceLogged) {
        // The whole answer once per start: shows which fields a model reports.
        this._lastAliveSourceLogged = true;
        this.log(`Unit's last report: ${JSON.stringify(data, (key, value) => (/sn$/i.test(key) && typeof value === 'string' ? maskSn(value) : value))}`);
      }
      if (!data || data.allFieldIsNull === true) return;
      const stamp = data.timestamp ? String(data.timestamp) : null;
      if (stamp !== this._sourceStamp) {
        this._sourceStamp = stamp;
        this._sourceStampSeenAt = Date.now();
        if (this._sourceStaleLogged) this.log('The unit\'s last report updates again');
        this._sourceStaleLogged = false;
      } else if (Date.now() - this._sourceStampSeenAt >= LAST_ALIVE_HOLD_MS) {
        // The unit stopped reporting: frozen powers would be wrong, keep them off.
        if (!this._sourceStaleLogged) this.log(`The unit's last report has not changed since ${stamp}, ignoring it`);
        this._sourceStaleLogged = true;
        return;
      }
      await this._applyLastAlive(data);
    } catch (err) {
      this._stats.lastAliveFails += 1;
      this._noteError(err);
      this.error('Reading the unit\'s last report failed:', err.message);
    } finally {
      this._lastAliveSourceBusy = false;
    }
  }

  async _applyLastAlive(data) {
    const pvIn = toNumber(data.powerPvIn);
    const gridIn = toNumber(data.powerGridIn);
    const acOut = toNumber(data.powerAcOut);
    const dcOut = toNumber(data.powerDcOut);
    const feedIn = toNumber(data.powerFeedBack);
    const soc = toNumber(data.batterySoc);
    if (this.detailedLog) {
      this.log(`Last report ${data.timestamp}: PV ${pvIn} W, grid ${gridIn} W, AC ${acOut} W, DC ${dcOut} W,`
        + ` feed-in ${feedIn} W, SOC ${soc} %, ${data.batteryVoltage} V, SOH ${data.batterySoh} %`);
    }
    const values = {
      'measure_power.pv_in': pvIn,
      'measure_power.grid_in': gridIn,
      'measure_power.ac_out': acOut,
      'measure_power.dc_out': dcOut,
      'measure_power.feed_in': feedIn,
      'measure_voltage.battery': toNumber(data.batteryVoltage),
      bluetti_soh: toNumber(data.batterySoh),
      'meter_power.pv': toNumber(data.pvTotalEnergy),
    };
    if (soc !== null && soc <= 100) {
      values.measure_battery = soc;
      values.bluetti_soc = soc;
    }
    for (const [capability, value] of Object.entries(values)) {
      if (value !== null) await this._set(capability, value);
    }
    if ([pvIn, gridIn, acOut].some((v) => v === null)) return;
    // Positive = battery charging, negative = discharging (conversion losses ignored).
    const net = pvIn + gridIn - acOut - (dcOut || 0) - (feedIn || 0);
    await this._set('measure_power', net);
    await this._updateBackup({
      soc: this.getCapabilityValue('measure_battery'),
      load: acOut + (dcOut || 0),
      onBattery: net < -NET_DEADBAND_W,
      bluettiMinutes: toNumber(data.dsgEmptyTime),
    });
  }

}

module.exports = HomeBatteryDevice;
