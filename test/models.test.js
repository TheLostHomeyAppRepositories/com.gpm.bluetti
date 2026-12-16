'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { isLastAliveModel } = require('../lib/models');

test('EP760 is detected by the model stored at pairing or the serial', () => {
  assert.strictEqual(isLastAliveModel('PBOX-EP760', 'X'), true);
  assert.strictEqual(isLastAliveModel('ep760', ''), true);
  assert.strictEqual(isLastAliveModel('', 'EP7601234567890'), true);
});

test('portable units are never treated as EP760, whatever the cloud sends', () => {
  assert.strictEqual(isLastAliveModel('EL30V2-EL30V2', 'EL30V22622110380002'), false);
  assert.strictEqual(isLastAliveModel(null, 'EL30V22622110380002'), false);
  assert.strictEqual(isLastAliveModel('', ''), false);
  assert.strictEqual(isLastAliveModel('EL200V2', 'EL200V2X'), false);
});
