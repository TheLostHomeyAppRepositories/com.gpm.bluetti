'use strict';

// Models read from their last report (getDeviceLastAlive), with their own set of readings:
// home batteries whose deviceStates has no powers and no AC/DC/ECO switches.
// Decided by the model stored at pairing (deviceStates sends model=null), never by missing data:
// a partial cloud answer must not remove the switches of a portable unit.
// The EP760 is stored as "PBOX-EP760".
const LAST_ALIVE_MODELS = ['EP760'];

function isLastAliveModel(model, sn) {
  const m = String(model || '').toUpperCase();
  const s = String(sn || '').toUpperCase();
  return LAST_ALIVE_MODELS.some((name) => m.includes(name) || s.startsWith(name));
}

module.exports = { isLastAliveModel };
