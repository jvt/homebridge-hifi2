import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';
import { HiFi2Client } from './client';
import type { ClientLog, ZoneState } from './client';
import { PLUGIN_NAME } from './settings';
import { ZoneAccessory } from './zoneAccessory';

export interface HiFi2Config extends PlatformConfig {
  host?: string;
  port?: number;
  hiddenZones?: number[];
}

const STARTUP_WARNING_MS = 30_000;

export class HiFi2Platform implements DynamicPlatformPlugin {
  readonly client?: HiFi2Client;
  readonly zoneAccessories = new Map<number, ZoneAccessory>();
  private readonly clientLog: ClientLog = {
    info: (message) => this.log.info(message),
    warn: (message) => this.log.warn(message),
    debug: (message) => this.log.debug(message),
  };

  constructor(
    private readonly log: Logging,
    private readonly config: HiFi2Config,
    private readonly api: API,
  ) {
    if (!config.host) {
      log.error('No "host" set for the Hi-Fi2 controller; the plugin will do nothing.');
      return;
    }

    this.client = new HiFi2Client({
      host: config.host,
      port: config.port ?? 23,
      log: this.clientLog,
    });

    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => this.client?.close());
  }

  /**
   * Zones are published as external accessories, which Homebridge does not
   * cache, so there is nothing to restore here.
   */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.debug(`Ignoring cached accessory ${accessory.displayName}`);
  }

  private start(): void {
    const client = this.client!;
    const warning = setTimeout(() => {
      this.log.warn(
        `Still waiting to reach the Hi-Fi2 at ${this.config.host}:${this.config.port ?? 23}; ` +
          'zones will appear once it answers.',
      );
    }, STARTUP_WARNING_MS);

    client.on('zoneChanged', (zone: ZoneState) => this.zoneAccessories.get(zone.id)?.update());
    client.on('sourcesChanged', () => {
      for (const zone of this.zoneAccessories.values()) zone.update();
    });
    client.on('synced', () => {
      clearTimeout(warning);
      this.publishZones();
      for (const zone of this.zoneAccessories.values()) zone.update();
    });
    client.connect();
  }

  /** Publishes the enabled zones that aren't published yet. */
  private publishZones(): void {
    const client = this.client!;
    const { hap, platformAccessory: Accessory } = this.api;
    const hidden = new Set(this.config.hiddenZones ?? []);
    // Tie identity to the controller's MAC so pairings survive an IP change.
    const identity = client.mac || `${this.config.host}`;

    const zones = [...client.zones.values()].filter(
      (z) => z.enabled && !hidden.has(z.id) && !this.zoneAccessories.has(z.id),
    );
    if (!zones.length && this.zoneAccessories.size) return;

    const sources = [...client.sources.values()].filter((s) => s.enabled).map((s) => s.name);
    this.log.info(`Hi-Fi2 ${client.version} (${identity})`);
    this.log.info(`Enabled sources: ${sources.join(', ') || 'none'}`);

    const accessories: PlatformAccessory[] = [];
    for (const zone of zones) {
      const uuid = hap.uuid.generate(`${PLUGIN_NAME}:${identity}:zone:${zone.id}`);
      const accessory = new Accessory(zone.name, uuid, hap.Categories.AUDIO_RECEIVER);
      this.zoneAccessories.set(
        zone.id,
        new ZoneAccessory(this.api, accessory, client, zone.id, this.clientLog),
      );
      accessories.push(accessory);
    }

    this.api.publishExternalAccessories(PLUGIN_NAME, accessories);
    this.log.info(
      `Published ${accessories.length} zones: ${zones.map((z) => z.name).join(', ')}. ` +
        'Add each one in the Home app with this bridge\'s setup code.',
    );
  }
}
