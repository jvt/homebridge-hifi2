import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createApi, homebridgeMajor } from './homebridge';

const require = createRequire(__filename);
const manifest = require('../package.json');
const schema = require('../config.schema.json');

it('registers the built plugin under the platform name used in the settings form', () => {
  const api = createApi();
  const registered: string[] = [];
  api.on('registerPlatform', (name: string) => registered.push(name));
  require('..')(api);
  expect(registered).toEqual(['HiFi2']);
  expect(schema.pluginAlias).toBe('HiFi2');
  // Pairings depend on the package name, so it must not change.
  expect(manifest.name).toBe('homebridge-hifi2');
});

it('runs against the selected Homebridge version', () => {
  expect(homebridgeMajor).toBe(process.env.HOMEBRIDGE === 'homebridge-1' ? 1 : 2);
});
