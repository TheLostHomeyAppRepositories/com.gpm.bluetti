'use strict';

const PowerStationDriver = require('../power_station/driver');
const { isLastAliveModel } = require('../../lib/models');

// Same sign-in and device list as the power stations; lists only the home batteries (EP760).
class HomeBatteryDriver extends PowerStationDriver {

  async onInit() {
    this.log('Home Battery driver initialized');
  }

  acceptsProduct(product) {
    return isLastAliveModel(product.model, product.sn);
  }

}

module.exports = HomeBatteryDriver;
