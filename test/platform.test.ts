import { once } from 'node:events';
import type { EventEmitter } from 'node:events';
import type { Characteristic as CharacteristicType, CharacteristicValue, Logging, PlatformAccessory, Service as ServiceType, WithUUID } from 'homebridge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HiFi2Platform } from '../src/platform';
import { FakeHiFi2 } from './fakeHiFi2';
import { waitFor } from './helpers';
import { createApi } from './homebridge';
import type { TestApi } from './homebridge';

const { hap } = createApi();
const { Characteristic, Service, Categories } = hap;
type CharacteristicClass = WithUUID<new () => CharacteristicType>;

const log = Object.assign(() => {}, {
  info() {}, warn() {}, error() {}, debug() {}, success() {}, log() {}, prefix: 'test',
}) as unknown as Logging;

describe('HiFi2Platform', () => {
  let fake: FakeHiFi2;
  let api: TestApi;
  let accessories: PlatformAccessory[];
  let platform: HiFi2Platform;

  const launch = async (config: Record<string, unknown> = {}) => {
    const port = await fake.listen();
    api = createApi();
    accessories = [];
    api.on('publishExternalAccessories', (published: PlatformAccessory[]) => accessories.push(...published));
    platform = new HiFi2Platform(
      log,
      { platform: 'HiFi2', host: '127.0.0.1', port, ...config },
      api,
    );
    // Shorten the waits so tests run quickly.
    Object.assign(platform.client!, { commandGapMs: 2, replyTimeoutMs: 50, reconnectDelay: 20 });
    const published = once(api as unknown as EventEmitter, 'publishExternalAccessories');
    api.emit('didFinishLaunching');
    await published;
  };

  const zone = (name: string) => {
    const accessory = accessories.find((a) => a.displayName === name);
    if (!accessory) throw new Error(`no accessory ${name}`);
    return {
      accessory,
      tv: accessory.getService(Service.Television)!,
      speaker: accessory.getService(Service.TelevisionSpeaker)!,
      fan: accessory.getService(Service.Fanv2)!,
      inputs: accessory.services.filter((s) => s.UUID === Service.InputSource.UUID),
    };
  };

  const set = (service: ServiceType, characteristic: CharacteristicClass, value: CharacteristicValue) =>
    service.getCharacteristic(characteristic).handleSetRequest(value);

  const value = (service: ServiceType, characteristic: CharacteristicClass) =>
    service.getCharacteristic(characteristic).value;

  beforeEach(() => {
    fake = new FakeHiFi2();
  });

  afterEach(async () => {
    api?.emit('shutdown');
    await fake.close();
  });

  it('publishes one receiver per enabled zone, named from the controller', async () => {
    await launch();
    expect(accessories.map((a) => a.displayName)).toEqual([
      'Patio Left', 'Living Room', 'Patio Right', 'Dining Room',
      'Den', 'Office', 'Deck', 'Garden',
    ]);
    for (const accessory of accessories) {
      expect(accessory.category).toBe(Categories.AUDIO_RECEIVER);
    }
    expect(new Set(accessories.map((a) => a.UUID)).size).toBe(8);
  });

  it('skips zones listed in hiddenZones', async () => {
    await launch({ hiddenZones: [3, 8] });
    expect(accessories.map((a) => a.displayName)).not.toContain('Patio Right');
    expect(accessories.map((a) => a.displayName)).not.toContain('Garden');
    expect(accessories).toHaveLength(6);
  });

  it('keeps accessory identity tied to the controller, not the zone name', async () => {
    await launch();
    const first = zone('Living Room').accessory.UUID;
    expect(first).toBe(hap.uuid.generate('homebridge-hifi2:00:00:5e:00:53:01:zone:2'));
  });

  it('keeps the same identity when the reply with the MAC address is lost', async () => {
    fake.loseOnce.add('NETCONFIG?');
    await launch();
    expect(zone('Living Room').accessory.UUID).toBe(
      hap.uuid.generate('homebridge-hifi2:00:00:5e:00:53:01:zone:2'),
    );
  });

  it('publishes a zone it missed at startup after reconnecting', async () => {
    fake.ignore.add('Z2ENABLE?');
    await launch();
    expect(accessories).toHaveLength(7);

    fake.ignore.clear();
    fake.dropClients();
    await once(platform.client!, 'synced');
    expect(accessories).toHaveLength(8);
    expect(accessories[7].displayName).toBe('Living Room');
    expect(accessories[7].UUID).toBe(hap.uuid.generate('homebridge-hifi2:00:00:5e:00:53:01:zone:2'));
    expect(value(zone('Living Room').tv, Characteristic.Active)).toBe(1);
  });

  it('exposes all 8 sources with only enabled ones shown', async () => {
    await launch();
    const { tv, inputs } = zone('Living Room');
    expect(inputs).toHaveLength(8);
    const shown = inputs
      .filter((i) => value(i, Characteristic.CurrentVisibilityState) === Characteristic.CurrentVisibilityState.SHOWN)
      .map((i) => value(i, Characteristic.ConfiguredName));
    expect(shown).toEqual(['Smart Speaker', 'Streamer', 'Bluetooth 1', 'Bluetooth 2']);
    expect(tv.linkedServices).toHaveLength(9); // 8 inputs + speaker
  });

  it('reflects the current zone state', async () => {
    await launch();
    const livingRoom = zone('Living Room');
    expect(value(livingRoom.tv, Characteristic.Active)).toBe(1);
    expect(value(livingRoom.tv, Characteristic.ActiveIdentifier)).toBe(2);
    expect(value(livingRoom.fan, Characteristic.Active)).toBe(1);
    expect(value(livingRoom.fan, Characteristic.RotationSpeed)).toBe(30);
    expect(value(zone('Dining Room').tv, Characteristic.Active)).toBe(0);
    expect(value(zone('Dining Room').fan, Characteristic.Active)).toBe(0);
  });

  it('turns a zone on and changes its source', async () => {
    await launch();
    const diningRoom = zone('Dining Room');
    await set(diningRoom.tv, Characteristic.Active, 1);
    await set(diningRoom.tv, Characteristic.ActiveIdentifier, 8);
    await waitFor(() => platform.client!.zones.get(4)!.source === 8);
    expect(fake.zones.get(4)!.source).toBe(8);
    expect(fake.commands()).toEqual(expect.arrayContaining(['Z4POWER1', 'Z4SRC8']));
    expect(value(diningRoom.tv, Characteristic.ActiveIdentifier)).toBe(8);
    expect(value(diningRoom.tv, Characteristic.Active)).toBe(1);
  });

  it('sets volume from the fan slider, powering the zone on first', async () => {
    await launch();
    const diningRoom = zone('Dining Room');
    await set(diningRoom.fan, Characteristic.RotationSpeed, 40);
    await waitFor(() => fake.zones.get(4)!.volume === 40);
    await waitFor(() => value(diningRoom.fan, Characteristic.Active) === 1);
    const sent = fake.commands();
    expect(sent.indexOf('Z4POWER1')).toBeGreaterThan(-1);
    expect(sent.indexOf('Z4VOLUME40')).toBeGreaterThan(sent.indexOf('Z4POWER1'));
    expect(value(diningRoom.tv, Characteristic.Active)).toBe(1);
    expect(value(diningRoom.fan, Characteristic.Active)).toBe(1);
  });

  it('mutes when the fan is turned off and unmutes when turned on', async () => {
    await launch();
    const livingRoom = zone('Living Room');
    await set(livingRoom.fan, Characteristic.Active, 0);
    await waitFor(() => value(livingRoom.speaker, Characteristic.Mute) === true);
    expect(fake.commands()).toContain('Z2MUTE1');
    expect(value(livingRoom.tv, Characteristic.Active)).toBe(1); // still powered
    expect(value(livingRoom.fan, Characteristic.Active)).toBe(0);

    await set(livingRoom.fan, Characteristic.Active, 1);
    await waitFor(() => value(livingRoom.speaker, Characteristic.Mute) === false);
    expect(value(livingRoom.fan, Characteristic.Active)).toBe(1);
  });

  describe('turning the volume tile back on', () => {
    // The Home app sends 100% alongside "on" when it thinks the fan speed is 0.
    const muteAt = async (level: number) => {
      const deck = zone('Deck');
      fake.keypad(7, { power: true, volume: level });
      await waitFor(() => value(deck.fan, Characteristic.RotationSpeed) === level);
      // Drag to 0: Home writes speed 0 and Active 0 together.
      void set(deck.fan, Characteristic.RotationSpeed, 0);
      await set(deck.fan, Characteristic.Active, 0);
      await waitFor(() => fake.zones.get(7)!.muted);
      return deck;
    };

    it('keeps showing the real volume after a drag to 0', async () => {
      await launch();
      const deck = await muteAt(44);
      await waitFor(() => value(deck.fan, Characteristic.Active) === 0 && platform.client!.zones.get(7)!.muted);
      expect(value(deck.fan, Characteristic.RotationSpeed)).toBe(44);
      expect(fake.zones.get(7)!.volume).toBe(44);
    });

    for (const order of ['active first', 'speed first']) {
      it(`ignores the 100% sent with "on" (${order})`, async () => {
        await launch();
        const deck = await muteAt(44);
        const writes = [
          () => set(deck.fan, Characteristic.Active, 1),
          () => set(deck.fan, Characteristic.RotationSpeed, 100),
        ];
        if (order === 'speed first') writes.reverse();
        await Promise.all(writes.map((w) => w()));
        await waitFor(() => !fake.zones.get(7)!.muted);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(fake.commands()).not.toContain('Z7VOLUME100');
        expect(fake.zones.get(7)!.volume).toBe(44);
        await waitFor(() => value(deck.fan, Characteristic.RotationSpeed) === 44);
      });
    }

    it('ignores the 100% sent with "on" when the zone is off', async () => {
      await launch();
      const diningRoom = zone('Dining Room');
      await Promise.all([
        set(diningRoom.fan, Characteristic.Active, 1),
        set(diningRoom.fan, Characteristic.RotationSpeed, 100),
      ]);
      await waitFor(() => fake.zones.get(4)!.power);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fake.commands()).not.toContain('Z4VOLUME100');
      expect(fake.zones.get(4)!.volume).toBe(25); // the controller's turn-on volume
    });

    it('still allows choosing 100% on a zone that is already playing', async () => {
      await launch();
      const livingRoom = zone('Living Room');
      await set(livingRoom.fan, Characteristic.RotationSpeed, 100);
      await waitFor(() => fake.zones.get(2)!.volume === 100);
    });

    it('applies a real level sent with "on"', async () => {
      await launch();
      const deck = await muteAt(44);
      await Promise.all([
        set(deck.fan, Characteristic.Active, 1),
        set(deck.fan, Characteristic.RotationSpeed, 30),
      ]);
      await waitFor(() => fake.zones.get(7)!.volume === 30);
      await waitFor(() => !fake.zones.get(7)!.muted);
    });
  });

  it('steps volume from the remote volume buttons', async () => {
    await launch();
    const livingRoom = zone('Living Room');
    await set(livingRoom.speaker, Characteristic.VolumeSelector, Characteristic.VolumeSelector.INCREMENT);
    await waitFor(() => value(livingRoom.fan, Characteristic.RotationSpeed) === 32);
    await set(livingRoom.speaker, Characteristic.VolumeSelector, Characteristic.VolumeSelector.DECREMENT);
    await waitFor(() => value(livingRoom.fan, Characteristic.RotationSpeed) === 30);
    expect(fake.commands()).toEqual(expect.arrayContaining(['Z2VOLUME+2', 'Z2VOLUME-2']));
  });

  it('updates HomeKit when a zone is changed at a keypad', async () => {
    await launch();
    const deck = zone('Deck');
    fake.keypad(7, { power: true, volume: 55, source: 6 });
    await waitFor(() => value(deck.tv, Characteristic.ActiveIdentifier) === 6);
    expect(value(deck.tv, Characteristic.Active)).toBe(1);
    expect(value(deck.fan, Characteristic.RotationSpeed)).toBe(55);
  });

  it('reports No Response while the controller is unreachable', async () => {
    await launch();
    const livingRoom = zone('Living Room');
    const disconnected = once(platform.client!, 'disconnected');
    await fake.close();
    await disconnected;

    await expect(
      livingRoom.tv.getCharacteristic(Characteristic.Active).handleGetRequest(),
    ).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(set(livingRoom.tv, Characteristic.Active, 0)).rejects.toBe(
      hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  });

  it('does nothing without a host', () => {
    const bare = createApi();
    const p = new HiFi2Platform(log, { platform: 'HiFi2' }, bare);
    expect(p.client).toBeUndefined();
    expect(bare.listenerCount('didFinishLaunching')).toBe(0);
  });
});
