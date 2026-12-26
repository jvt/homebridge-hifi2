import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { API } from 'homebridge';

// Loads the real Homebridge API. HOMEBRIDGE=homebridge-1 selects Homebridge 1.
const require = createRequire(__filename);
const lib = path.dirname(require.resolve(process.env.HOMEBRIDGE || 'homebridge'));

const { User } = require(path.join(lib, 'user.js'));
User.setStoragePath(fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-hifi2-test-')));

const { HomebridgeAPI } = require(path.join(lib, 'api.js'));

/** The real API also emits the events Homebridge itself listens for. */
export type TestApi = API & {
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, listener: (...args: never[]) => void): TestApi;
  listenerCount(event: string): number;
};

export const createApi = (): TestApi => new HomebridgeAPI();
export const homebridgeMajor = Number(require(path.join(lib, '..', 'package.json')).version.split('.')[0]);
