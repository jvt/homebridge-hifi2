import type { API, CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { ClientLog, HiFi2Client, ZoneState } from './client';
import { MAX_SOURCES } from './protocol';

/** Volume steps per press of the phone's volume buttons in the Control Center remote. */
const REMOTE_VOLUME_STEP = 2;

/**
 * When the Home app switches a fan on, it may send 100% with it. A 100% that
 * arrives within this window of the volume tile being switched on is not a
 * level the user chose, and is ignored.
 */
const SWITCH_ON_WINDOW_MS = 1_000;

/**
 * One Hi-Fi2 zone as a HomeKit receiver: power and source picker (Television
 * service), mute and remote volume buttons (TelevisionSpeaker), and a fan tile
 * whose speed is the zone volume.
 */
export class ZoneAccessory {
  private readonly tv: Service;
  private readonly speaker: Service;
  private readonly fan: Service;
  private readonly inputs = new Map<number, Service>();
  /** When the volume tile was last switched on from silent. */
  private switchedOnAt = 0;

  constructor(
    private readonly api: API,
    readonly accessory: PlatformAccessory,
    private readonly client: HiFi2Client,
    readonly zoneId: number,
    private readonly log?: ClientLog,
  ) {
    const { Service, Characteristic } = api.hap;
    const zone = this.zone;

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Leviton / HAI')
      .setCharacteristic(Characteristic.Model, 'Hi-Fi2')
      .setCharacteristic(Characteristic.SerialNumber, `${client.mac || 'hifi2'}-Z${zoneId}`)
      .setCharacteristic(Characteristic.FirmwareRevision, firmwareRevision(client.version));

    // --- Television: power + source ---
    this.tv = accessory.addService(Service.Television, zone.name, 'tv');
    this.tv
      .setCharacteristic(Characteristic.ConfiguredName, zone.name)
      .setCharacteristic(
        Characteristic.SleepDiscoveryMode,
        Characteristic.SleepDiscoveryMode.ALWAYS_DISCOVERABLE,
      );
    this.tv
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.online(this.zone.power ? 1 : 0))
      .onSet((value) =>
        this.send(() => {
          this.note(value === 1 ? 'power on' : 'power off');
          client.setPower(zoneId, value === 1);
        }),
      );
    this.tv
      .getCharacteristic(Characteristic.ActiveIdentifier)
      .onGet(() => this.online(this.zone.source))
      .onSet((value) =>
        this.send(() => {
          const source = client.sources.get(value as number);
          this.note(`source ${value} (${source?.name ?? 'unknown'})`);
          client.setSource(zoneId, value as number);
        }),
      );
    this.tv.getCharacteristic(Characteristic.RemoteKey).onSet(() => {
      // The Hi-Fi2 has nothing to navigate; remote keys are ignored.
    });

    for (let id = 1; id <= MAX_SOURCES; id++) {
      const source = client.sources.get(id)!;
      const input = accessory.addService(Service.InputSource, source.name, `input${id}`);
      input
        .setCharacteristic(Characteristic.Identifier, id)
        .setCharacteristic(Characteristic.ConfiguredName, source.name)
        .setCharacteristic(Characteristic.IsConfigured, Characteristic.IsConfigured.CONFIGURED)
        .setCharacteristic(Characteristic.InputSourceType, Characteristic.InputSourceType.OTHER);
      input.getCharacteristic(Characteristic.TargetVisibilityState).onSet((value) => {
        input.updateCharacteristic(Characteristic.CurrentVisibilityState, value);
      });
      this.tv.addLinkedService(input);
      this.inputs.set(id, input);
    }

    // --- Speaker: mute + volume buttons in the Control Center remote ---
    this.speaker = accessory.addService(Service.TelevisionSpeaker, `${zone.name} Speaker`, 'speaker');
    this.speaker
      .setCharacteristic(Characteristic.Active, Characteristic.Active.ACTIVE)
      .setCharacteristic(
        Characteristic.VolumeControlType,
        Characteristic.VolumeControlType.ABSOLUTE,
      );
    this.speaker
      .getCharacteristic(Characteristic.Mute)
      .onGet(() => this.online(this.zone.muted))
      .onSet((value) =>
        this.send(() => {
          this.note(value ? 'mute' : 'unmute');
          client.setMute(zoneId, value as boolean);
        }),
      );
    this.speaker
      .getCharacteristic(Characteristic.Volume)
      .onGet(() => this.online(this.zone.volume))
      .onSet((value) => this.send(() => this.requestVolume(value as number)));
    this.speaker.getCharacteristic(Characteristic.VolumeSelector).onSet((value) =>
      this.send(() => {
        const up = value === Characteristic.VolumeSelector.INCREMENT;
        this.note(up ? 'volume up' : 'volume down');
        client.stepVolume(zoneId, up ? REMOTE_VOLUME_STEP : -REMOTE_VOLUME_STEP);
      }),
    );
    this.tv.addLinkedService(this.speaker);

    // --- Fan tile: volume slider ---
    const fanName = `${zone.name} Volume`;
    this.fan = accessory.addService(Service.Fanv2, fanName, 'volume');
    this.fan.addOptionalCharacteristic(Characteristic.ConfiguredName);
    this.fan.setCharacteristic(Characteristic.ConfiguredName, fanName);
    this.fan
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.online(this.audible ? 1 : 0))
      .onSet((value) => this.send(() => this.setAudible(value === 1)));
    this.fan
      .getCharacteristic(Characteristic.RotationSpeed)
      .onGet(() => this.online(this.zone.volume))
      .onSet((value) => this.send(() => this.requestVolume(value as number)));

    this.update();
  }

  /** Push the current controller state into HomeKit. */
  update(): void {
    const { Characteristic } = this.api.hap;
    const zone = this.zone;

    this.tv.updateCharacteristic(Characteristic.Active, zone.power ? 1 : 0);
    this.tv.updateCharacteristic(Characteristic.ActiveIdentifier, zone.source);
    this.speaker.updateCharacteristic(Characteristic.Mute, zone.muted);
    this.speaker.updateCharacteristic(Characteristic.Volume, zone.volume);
    this.fan.updateCharacteristic(Characteristic.Active, this.audible ? 1 : 0);
    this.fan.updateCharacteristic(Characteristic.RotationSpeed, zone.volume);

    for (const [id, input] of this.inputs) {
      const source = this.client.sources.get(id)!;
      const visibility = source.enabled
        ? Characteristic.CurrentVisibilityState.SHOWN
        : Characteristic.CurrentVisibilityState.HIDDEN;
      input.updateCharacteristic(Characteristic.ConfiguredName, source.name);
      input.updateCharacteristic(Characteristic.CurrentVisibilityState, visibility);
      input.updateCharacteristic(Characteristic.TargetVisibilityState, visibility);
    }
  }

  private get zone(): ZoneState {
    return this.client.zones.get(this.zoneId)!;
  }

  /** The fan tile is "on" when the zone is making sound. */
  private get audible(): boolean {
    return this.zone.power && !this.zone.muted;
  }

  private setAudible(on: boolean): void {
    const zone = this.zone;
    if (on) {
      if (!this.audible) this.switchedOnAt = Date.now();
      this.note(zone.power ? 'unmute (volume tile on)' : 'power on (volume tile on)');
      if (!zone.power) this.client.setPower(this.zoneId, true);
      if (zone.muted) this.client.setMute(this.zoneId, false);
    } else if (zone.power) {
      this.note('mute (volume tile off)');
      this.client.setMute(this.zoneId, true);
    }
  }

  /**
   * A volume write from HomeKit. It is acted on after the rest of the same
   * HomeKit write (which may also switch the tile on) has been handled, so
   * the order of the two inside the write does not matter.
   */
  private requestVolume(level: number): void {
    setTimeout(() => this.applyVolume(level), 0);
  }

  private applyVolume(level: number): void {
    const zone = this.zone;
    if (level <= 0) {
      // Dragging to 0 arrives together with "off", which is handled as mute.
      // Put the real level back so Home doesn't think the volume is 0.
      this.update();
      return;
    }
    const justSwitchedOn = Date.now() - this.switchedOnAt < SWITCH_ON_WINDOW_MS;
    if (justSwitchedOn && level >= 100 && zone.volume < 100) {
      this.note(
        `ignored volume 100 sent with "on"; keeping ${zone.volume || 'the turn-on volume'}`,
      );
      this.update();
      return;
    }
    this.note(`volume ${level}`);
    // Power on first: the controller applies its turn-on volume at power-on,
    // so the requested level has to come after it.
    if (!zone.power) this.client.setPower(this.zoneId, true);
    this.client.setVolume(this.zoneId, level);
  }

  private note(action: string): void {
    this.log?.info(`${this.zone.name}: ${action} (from HomeKit)`);
  }

  private online<T extends CharacteristicValue>(value: T): T {
    this.requireConnection();
    return value;
  }

  private send(action: () => void): void {
    this.requireConnection();
    action();
  }

  private requireConnection(): void {
    if (!this.client.connected) {
      const { HapStatusError, HAPStatus } = this.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }
}

/** "HAIHIFI2 FWv1.13 HWv0 Rev1" -> "1.13" */
function firmwareRevision(version: string): string {
  return version.match(/FWv(\d+\.\d+)/i)?.[1] ?? '0.0';
}
