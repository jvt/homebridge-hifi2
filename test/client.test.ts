import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HiFi2Client } from '../src/client';
import { FakeHiFi2 } from './fakeHiFi2';
import { waitFor } from './helpers';

const GAP = 5;

describe('HiFi2Client', () => {
  let fake: FakeHiFi2;
  let client: HiFi2Client;
  let port: number;

  const create = (options: { commandGapMs?: number; replyTimeoutMs?: number } = {}) => {
    client = new HiFi2Client({
      host: '127.0.0.1',
      port,
      commandGapMs: options.commandGapMs ?? GAP,
      replyTimeoutMs: options.replyTimeoutMs,
      reconnectMinMs: 20,
      reconnectMaxMs: 40,
    });
  };

  const start = async (options: { commandGapMs?: number; replyTimeoutMs?: number } = {}) => {
    create(options);
    client.connect();
    await once(client, 'ready');
  };

  beforeEach(async () => {
    fake = new FakeHiFi2();
    port = await fake.listen();
  });

  afterEach(async () => {
    client?.close();
    await fake.close();
  });

  it('reads names, enable flags and state on connect', async () => {
    await start();
    expect(client.version).toBe('HAIHIFI2 FWv1.13 HWv0 Rev1');
    expect(client.mac).toBe('00:00:5e:00:53:01');

    expect(client.zones.get(2)).toEqual({
      id: 2, name: 'Living Room', enabled: true, power: true, volume: 30, muted: false, source: 2,
    });
    expect(client.zones.get(1)).toMatchObject({ name: 'Patio Left', enabled: true, power: false });
    expect(client.zones.get(9)).toMatchObject({ name: 'Zone 9', enabled: false });

    expect(client.sources.get(2)).toEqual({ id: 2, name: 'Smart Speaker', enabled: true });
    expect(client.sources.get(3)).toEqual({ id: 3, name: 'TV', enabled: false });
    const enabled = [...client.sources.values()].filter((s) => s.enabled).map((s) => s.id);
    expect(enabled).toEqual([2, 6, 7, 8]);
  });

  it('waits for each reply so a slow controller loses nothing', async () => {
    await fake.close();
    // Each reply takes longer than the gap, so sending on a fixed timer would lose commands.
    fake = new FakeHiFi2(60);
    port = await fake.listen();
    await start({ commandGapMs: 20 });
    expect(fake.dropped).toEqual([]);
    expect(client.version).toBe('HAIHIFI2 FWv1.13 HWv0 Rev1');
    expect(client.zones.get(2)).toMatchObject({ power: true, volume: 30 });
    expect(client.zones.get(5)).toMatchObject({ power: true, volume: 27 });

    client.setPower(4, true);
    client.setSource(4, 7);
    client.setVolume(4, 35);
    await waitFor(() => client.zones.get(4)!.volume === 35);
    expect(fake.dropped).toEqual([]);
    expect(client.zones.get(4)).toMatchObject({ power: true, source: 7 });
  }, 15_000);

  describe('when a startup reply is lost', () => {
    const timesAsked = (command: string) => fake.commands().filter((c) => c === command).length;

    for (const command of ['NETCONFIG?', 'Z0NAME?', 'S0NAME?', 'Z2ENABLE?', 'S3ENABLE?', 'Z0POWER?', 'Z0VOLUME?', 'Z0SRC?']) {
      it(`asks ${command} again`, async () => {
        fake.loseOnce.add(command);
        await start({ replyTimeoutMs: 50 });
        expect(timesAsked(command)).toBe(2);
        expect(client.mac).toBe('00:00:5e:00:53:01');
        expect(client.zones.get(2)).toEqual({
          id: 2, name: 'Living Room', enabled: true, power: true, volume: 30, muted: false, source: 2,
        });
        expect(client.sources.get(3)).toEqual({ id: 3, name: 'TV', enabled: false });
      });
    }

    it('is not ready until the MAC address is known', async () => {
      fake.ignore.add('NETCONFIG?');
      create({ replyTimeoutMs: 20 });
      let ready = false;
      client.once('ready', () => { ready = true; });
      client.connect();
      await waitFor(() => timesAsked('NETCONFIG?') >= 6);
      expect(ready).toBe(false);

      fake.ignore.clear();
      await waitFor(() => ready);
      expect(client.mac).toBe('00:00:5e:00:53:01');
    });

    it('is ready without a MAC address if the controller rejects the question', async () => {
      fake.reject.add('NETCONFIG?');
      await start({ replyTimeoutMs: 50 });
      expect(client.mac).toBe('');
      expect(timesAsked('NETCONFIG?')).toBe(1);
    });

    it('stops asking about a zone the controller never answers for', async () => {
      fake.ignore.add('Z16ENABLE?');
      await start({ replyTimeoutMs: 20 });
      expect(timesAsked('Z16ENABLE?')).toBe(3);
      expect(client.zones.get(16)!.enabled).toBe(false);
      expect(client.zones.get(2)!.enabled).toBe(true);
    });
  });

  it('moves on when a command gets no reply', async () => {
    client = new HiFi2Client({ host: '127.0.0.1', port, commandGapMs: GAP, replyTimeoutMs: 100 });
    client.connect();
    await once(client, 'ready');
    fake.ignore.add('Z3MUTE1');
    client.setMute(3, true);
    client.setSource(3, 6);
    await waitFor(() => client.zones.get(3)!.source === 6);
    expect(client.zones.get(3)!.muted).toBe(false);
  });

  it('sends set commands and reflects the controller response', async () => {
    await start();
    client.setSource(2, 7);
    client.setVolume(2, 45);
    client.setMute(2, true);
    await waitFor(() => client.zones.get(2)!.muted);
    expect(fake.commands().slice(-3)).toEqual(['Z2SRC7', 'Z2VOLUME45', 'Z2MUTE1']);
    expect(client.zones.get(2)).toMatchObject({ source: 7, volume: 45, muted: true });
  });

  it('emits zoneChanged for changes made at a keypad', async () => {
    await start();
    const changes: number[] = [];
    client.on('zoneChanged', (zone) => changes.push(zone.id));
    fake.keypad(4, { power: true, volume: 33, source: 8 });
    await waitFor(() => client.zones.get(4)!.source === 8);
    expect(client.zones.get(4)).toMatchObject({ power: true, volume: 33, source: 8 });
    expect(new Set(changes)).toEqual(new Set([4]));
  });

  it('keeps the last volume when an off zone reports 0', async () => {
    await start();
    client.setPower(2, false);
    await waitFor(() => !client.zones.get(2)!.power);
    // The re-read after a reconnect returns VOLUME0 for zones that are off.
    fake.dropClients();
    await once(client, 'synced');
    expect(fake.commands().filter((c) => c === 'Z0VOLUME?')).toHaveLength(2);
    expect(client.zones.get(2)).toMatchObject({ power: false, volume: 30 });
  });

  it('spaces commands by the configured gap', async () => {
    await start({ commandGapMs: 50 });
    const before = fake.received.length;
    client.setPower(1, true);
    client.setSource(1, 6);
    client.setMute(1, false);
    await waitFor(() => fake.received.length === before + 3);
    const [a, b, c] = fake.received.slice(before).map((r) => r.at);
    expect(b - a).toBeGreaterThanOrEqual(40);
    expect(c - b).toBeGreaterThanOrEqual(40);
  });

  it('collapses queued volume changes to the latest value per zone', async () => {
    await start({ commandGapMs: 30 });
    const before = fake.received.length;
    client.setMute(2, false); // occupies the first send slot
    for (const level of [31, 35, 40, 48, 52]) client.setVolume(2, level);
    client.setVolume(5, 60);
    await waitFor(() => client.zones.get(5)!.volume === 60);
    expect(fake.commands().slice(before)).toEqual(['Z2MUTE0', 'Z2VOLUME52', 'Z5VOLUME60']);
  });

  it('reconnects and re-reads state after the connection drops', async () => {
    await start();
    const disconnected = once(client, 'disconnected');
    fake.dropClients();
    await disconnected;
    expect(client.connected).toBe(false);

    // Changed while we were away.
    fake.zones.get(7)!.power = true;
    fake.zones.get(7)!.volume = 44;

    await once(client, 'synced');
    expect(client.connected).toBe(true);
    expect(client.zones.get(7)).toMatchObject({ power: true, volume: 44 });
  });

  it('drops commands while disconnected instead of replaying them later', async () => {
    await start();
    const disconnected = once(client, 'disconnected');
    fake.dropClients();
    await disconnected;
    client.setPower(3, true);
    await once(client, 'synced');
    expect(fake.commands()).not.toContain('Z3POWER1');
  });
});
