import type { API } from 'homebridge';
import { HiFi2Platform } from './platform';
import { PLATFORM_NAME } from './settings';

export = (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, HiFi2Platform);
};
