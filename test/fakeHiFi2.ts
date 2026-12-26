import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in Hi-Fi2 controller for tests and local runs. Seeded with the names
 * and state read from a real unit (FW 1.13). Like the real controller, every
 * response and state change is sent to all connected clients.
 */

interface FakeZone {
  name: string;
  enabled: boolean;
  power: boolean;
  volume: number;
  muted: boolean;
  source: number;
}

interface FakeSource {
  name: string;
  enabled: boolean;
}

const ZONE_NAMES = [
  'Patio Left', 'Living Room', 'Patio Right', 'Dining Room',
  'Den', 'Office', 'Deck', 'Garden',
];
const SOURCE_NAMES = [
  'CD Player', 'Smart Speaker', 'TV', 'Tuner',
  'Cable', 'Streamer', 'Bluetooth 1', 'Bluetooth 2',
];
const ENABLED_SOURCES = [2, 6, 7, 8];
const INITIAL_VOLUME = 25;

export class FakeHiFi2 {
  private readonly latencyMs: number;
  /** Commands that get no reply the first time they arrive. */
  loseOnce = new Set<string>();
  /** Commands answered with an error, as if the firmware didn't know them. */
  reject = new Set<string>();
  zones = new Map<number, FakeZone>();
  sources = new Map<number, FakeSource>();
  /** Every command received, with arrival time, for assertions. */
  received: { command: string; at: number }[] = [];
  mac = '00:00:5e:00:53:01';

  /** Commands that arrived while the fake was busy and were thrown away. */
  dropped: string[] = [];
  /** Commands to accept silently, with no reply and no effect. */
  ignore = new Set<string>();

  private server = net.createServer((socket) => this.onConnection(socket));
  private sockets = new Set<net.Socket>();
  private busyUntil = 0;

  /**
   * @param latencyMs Time to answer each command. While answering, new
   * commands are lost, which is how the real unit behaves when commands
   * arrive faster than it can reply.
   */
  constructor(latencyMs = 0) {
    this.latencyMs = latencyMs;
    for (let z = 1; z <= 16; z++) {
      this.zones.set(z, {
        name: ZONE_NAMES[z - 1] ?? `Zone ${z}`,
        enabled: z <= 8,
        power: false,
        volume: 0,
        muted: false,
        source: 2,
      });
    }
    for (let s = 1; s <= 8; s++) {
      this.sources.set(s, { name: SOURCE_NAMES[s - 1], enabled: ENABLED_SOURCES.includes(s) });
    }
    Object.assign(this.zones.get(2)!, { power: true, volume: 30 });
    Object.assign(this.zones.get(5)!, { power: true, volume: 27 });
  }

  listen(port = 0, host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  close(): Promise<void> {
    this.dropClients();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Disconnect everyone, as a controller restart would. */
  dropClients(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
  }

  get clientCount(): number {
    return this.sockets.size;
  }

  commands(): string[] {
    return this.received.map((r) => r.command);
  }

  /** Simulate a change made at a wall keypad. */
  keypad(zone: number, change: Partial<Pick<FakeZone, 'power' | 'volume' | 'muted' | 'source'>>): void {
    const z = this.zones.get(zone)!;
    Object.assign(z, change);
    if (change.power !== undefined) this.send(`Z${zone}POWER${z.power ? 1 : 0}`);
    if (change.volume !== undefined) this.send(`Z${zone}VOLUME${z.volume}`);
    if (change.muted !== undefined) this.send(`Z${zone}MUTE${z.muted ? 1 : 0}`);
    if (change.source !== undefined) this.send(`Z${zone}SRC${z.source}`);
  }

  private onConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    // Send every line at once. Otherwise Linux can hold back the rest of a reply for 40 ms.
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf('\r')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) this.accept(line);
      }
    });
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
  }

  private send(response: string): void {
    for (const socket of this.sockets) {
      socket.write(`#${response}\r\n`);
    }
  }

  private accept(line: string): void {
    if (!this.latencyMs) {
      this.handle(line);
      return;
    }
    const now = Date.now();
    if (now < this.busyUntil) {
      this.dropped.push(line.replace(/^\*/, '').toUpperCase());
      return;
    }
    this.busyUntil = now + this.latencyMs;
    setTimeout(() => this.handle(line), this.latencyMs);
  }

  private zoneIds(n: number): number[] {
    return n === 0 ? [...this.zones.keys()] : this.zones.has(n) ? [n] : [];
  }

  private handle(line: string): void {
    if (!line.startsWith('*')) {
      this.send(`?${line}`);
      return;
    }
    const command = line.slice(1).toUpperCase();
    this.received.push({ command, at: Date.now() });
    if (this.ignore.has(command) || this.loseOnce.delete(command)) return;
    if (this.reject.has(command)) {
      this.send(`?${command}`);
      return;
    }
    let m: RegExpMatchArray | null;

    if (command === 'VER') {
      this.send('VER"HAIHIFI2 FWv1.13 HWv0 Rev1"');
    } else if (command === 'NETCONFIG?') {
      this.send(`NETMAC"${this.mac} "`);
      this.send('NETNAME"HiFi2"');
      this.send('NETDHCP0');
      this.send('NETIP"192.168.1.100","255.255.255.0","192.168.1.1"');
      this.send('NETPORT23');
    } else if ((m = command.match(/^Z(\d+)NAME\?$/))) {
      for (const z of this.zoneIds(Number(m[1]))) this.send(`Z${z}NAME"${this.zones.get(z)!.name}"`);
    } else if ((m = command.match(/^S(\d+)NAME\?$/))) {
      const n = Number(m[1]);
      for (const [s, source] of this.sources) {
        if (n === 0 || n === s) this.send(`S${s}NAME"${source.name}"`);
      }
    } else if ((m = command.match(/^S(\d+)ENABLE\?$/)) && this.sources.has(Number(m[1]))) {
      this.send(`S${m[1]}ENABLE${this.sources.get(Number(m[1]))!.enabled ? 1 : 0}`);
    } else if ((m = command.match(/^Z(\d+)(ENABLE|POWER|VOLUME|MUTE|SRC)\?$/)) && this.zoneIds(Number(m[1])).length) {
      for (const z of this.zoneIds(Number(m[1]))) this.report(z, m[2]);
    } else if ((m = command.match(/^Z(\d+)POWER([012])$/)) && this.zoneIds(Number(m[1])).length) {
      for (const z of this.zoneIds(Number(m[1]))) {
        const zone = this.zones.get(z)!;
        const on = m[2] === '2' ? !zone.power : m[2] === '1';
        const turnedOn = on && !zone.power;
        zone.power = on;
        this.report(z, 'POWER');
        if (turnedOn) {
          zone.volume = INITIAL_VOLUME;
          this.report(z, 'VOLUME');
        }
      }
    } else if ((m = command.match(/^Z(\d+)VOLUME([+-]?)(\d+)$/)) && this.zoneIds(Number(m[1])).length) {
      for (const z of this.zoneIds(Number(m[1]))) {
        const zone = this.zones.get(z)!;
        const n = Number(m[3]);
        const next = m[2] === '+' ? zone.volume + n : m[2] === '-' ? zone.volume - n : n;
        zone.volume = Math.min(100, Math.max(1, next));
        this.report(z, 'VOLUME');
      }
    } else if ((m = command.match(/^Z(\d+)MUTE([012])$/)) && this.zoneIds(Number(m[1])).length) {
      for (const z of this.zoneIds(Number(m[1]))) {
        const zone = this.zones.get(z)!;
        zone.muted = m[2] === '2' ? !zone.muted : m[2] === '1';
        this.report(z, 'MUTE');
      }
    } else if ((m = command.match(/^Z(\d+)SRC([1-8])$/)) && this.zoneIds(Number(m[1])).length) {
      for (const z of this.zoneIds(Number(m[1]))) {
        this.zones.get(z)!.source = Number(m[2]);
        this.report(z, 'SRC');
      }
    } else {
      this.send(`?${line.slice(1)}`);
    }
  }

  private report(z: number, field: string): void {
    const zone = this.zones.get(z)!;
    const value = {
      ENABLE: zone.enabled ? 1 : 0,
      POWER: zone.power ? 1 : 0,
      VOLUME: zone.power ? zone.volume : 0,
      MUTE: zone.muted ? 1 : 0,
      SRC: zone.source,
    }[field];
    this.send(`Z${z}${field}${value}`);
  }
}
