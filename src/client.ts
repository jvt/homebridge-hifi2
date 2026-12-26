import { EventEmitter } from 'node:events';
import net from 'node:net';
import { cmd, frame, MAX_SOURCES, MAX_ZONES, parseLine } from './protocol';
import type { Message } from './protocol';

export interface ZoneState {
  id: number;
  name: string;
  enabled: boolean;
  power: boolean;
  /** Last known volume, 1-100. 0 means not yet known. */
  volume: number;
  muted: boolean;
  source: number;
}

export interface SourceState {
  id: number;
  name: string;
  enabled: boolean;
}

export interface ClientLog {
  info(message: string): void;
  warn(message: string): void;
  debug(message: string): void;
}

export interface ClientOptions {
  host: string;
  port?: number;
  log?: ClientLog;
  /**
   * After a command, wait until the controller has been quiet this long
   * before sending the next. The protocol asks for at least 50 ms.
   */
  commandGapMs?: number;
  /** Give up waiting for a reply after this long and send the next command. */
  replyTimeoutMs?: number;
  heartbeatMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** How long to wait for the controller to answer the initial state queries. */
  syncTimeoutMs?: number;
}

interface QueuedCommand {
  command: string;
  /** Commands sharing a key replace each other while still queued. */
  key?: string;
  endsSync?: boolean;
  /** The kind of message that answers this query. It is asked again if none comes. */
  expects?: Message['type'];
  attempts?: number;
}

/** How many times to ask each startup query before going on without the answer. */
const MAX_QUERY_ATTEMPTS = 3;

const silentLog: ClientLog = { info() {}, warn() {}, debug() {} };

/**
 * Events:
 *  - 'ready'        first full state read completed, with the MAC address known
 *  - 'synced'       every full state read completed (including after reconnect)
 *  - 'connected' / 'disconnected'
 *  - 'zoneChanged' (zone: ZoneState)
 *  - 'sourcesChanged'
 */
export class HiFi2Client extends EventEmitter {
  readonly zones = new Map<number, ZoneState>();
  readonly sources = new Map<number, SourceState>();
  version = '';
  mac = '';
  connected = false;

  private readonly host: string;
  private readonly port: number;
  private readonly log: ClientLog;
  private readonly commandGapMs: number;
  private readonly replyTimeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly syncTimeoutMs: number;

  private socket?: net.Socket;
  private buffer = '';
  private queue: QueuedCommand[] = [];
  /** A command has been sent and its reply is not finished yet. */
  private inFlight = false;
  /** The query in flight, until its answer arrives. */
  private unanswered?: QueuedCommand;
  private replyTimer?: NodeJS.Timeout;
  private quietTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private reconnectDelay: number;
  private lastReceived = 0;
  private awaitingSyncEnd = false;
  private ready = false;
  /** The controller has sent its MAC address, or has none to send. */
  private identityKnown = false;
  private closed = false;

  constructor(options: ClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port ?? 23;
    this.log = options.log ?? silentLog;
    this.commandGapMs = options.commandGapMs ?? 50;
    this.replyTimeoutMs = options.replyTimeoutMs ?? 1_000;
    this.heartbeatMs = options.heartbeatMs ?? 60_000;
    this.reconnectMinMs = options.reconnectMinMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.syncTimeoutMs = options.syncTimeoutMs ?? 5_000;
    this.reconnectDelay = this.reconnectMinMs;

    for (let id = 1; id <= MAX_ZONES; id++) {
      this.zones.set(id, {
        id, name: `Zone ${id}`, enabled: false, power: false, volume: 0, muted: false, source: 1,
      });
    }
    for (let id = 1; id <= MAX_SOURCES; id++) {
      this.sources.set(id, { id, name: `Source ${id}`, enabled: true });
    }
  }

  connect(): void {
    this.closed = false;
    this.open();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.teardown();
  }

  setPower(zone: number, on: boolean): void {
    this.enqueue(cmd.power(zone, on), `power:${zone}`);
  }

  setVolume(zone: number, level: number): void {
    this.enqueue(cmd.volume(zone, level), `volume:${zone}`);
  }

  stepVolume(zone: number, steps: number): void {
    this.enqueue(cmd.volumeStep(zone, steps));
  }

  setMute(zone: number, muted: boolean): void {
    this.enqueue(cmd.mute(zone, muted), `mute:${zone}`);
  }

  setSource(zone: number, source: number): void {
    this.enqueue(cmd.source(zone, source), `source:${zone}`);
  }

  // ---- connection ----

  private open(): void {
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);

    socket.on('connect', () => {
      if (socket !== this.socket) return;
      this.connected = true;
      this.reconnectDelay = this.reconnectMinMs;
      this.lastReceived = Date.now();
      this.log.info(`Connected to Hi-Fi2 at ${this.host}:${this.port}`);
      this.emit('connected');
      this.startHeartbeat();
      this.sync();
    });
    socket.on('data', (chunk: string) => {
      if (socket !== this.socket) return;
      this.onData(chunk);
    });
    socket.on('error', (error: Error) => {
      if (socket !== this.socket) return;
      this.log.debug(`Socket error: ${error.message}`);
    });
    socket.on('close', () => {
      if (socket !== this.socket) return;
      const wasConnected = this.connected;
      this.teardown();
      if (wasConnected) {
        this.log.warn('Lost connection to Hi-Fi2');
        this.emit('disconnected');
      }
      this.scheduleReconnect();
    });
  }

  private teardown(): void {
    clearTimeout(this.replyTimer);
    clearTimeout(this.quietTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.syncTimer);
    this.inFlight = false;
    this.unanswered = undefined;
    this.connected = false;
    this.awaitingSyncEnd = false;
    this.queue = [];
    this.buffer = '';
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.reconnectMaxMs);
    this.log.debug(`Reconnecting in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => this.open(), delay);
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      if (Date.now() - this.lastReceived > this.heartbeatMs * 2.5) {
        this.log.warn('Hi-Fi2 stopped responding; reconnecting');
        this.socket?.destroy();
        return;
      }
      this.enqueue(cmd.version(), 'heartbeat');
    }, this.heartbeatMs);
  }

  // ---- sending ----

  private sync(): void {
    this.query(cmd.netConfig(), 'mac');
    this.query(cmd.allZoneNames(), 'zoneName');
    this.query(cmd.allSourceNames(), 'sourceName');
    for (let id = 1; id <= MAX_ZONES; id++) this.query(cmd.zoneEnabled(id), 'zoneEnable');
    for (let id = 1; id <= MAX_SOURCES; id++) this.query(cmd.sourceEnabled(id), 'sourceEnable');
    this.query(cmd.allPower(), 'power');
    this.query(cmd.allVolume(), 'volume');
    this.query(cmd.allSource(), 'source');
    this.query(cmd.allMute(), 'mute');
    this.endSync();
  }

  private query(command: string, expects: Message['type']): void {
    this.queue.push({ command, expects });
  }

  /** Responses come back in order, so the reply to this one marks the end. */
  private endSync(): void {
    this.queue.push({ command: cmd.version(), endsSync: true });
    this.pump();
  }

  private enqueue(command: string, key?: string): void {
    if (!this.connected) {
      this.log.debug(`Dropped ${command}: not connected`);
      return;
    }
    const pending = key ? this.queue.find((q) => q.key === key) : undefined;
    if (pending) {
      pending.command = command;
    } else {
      this.queue.push({ command, key });
    }
    this.pump();
  }

  /**
   * Sends one command at a time. The real controller answers slowly (a
   * 16-line reply takes a few hundred ms) and silently drops commands that
   * arrive while it is still replying, so the next command goes out only
   * once the reply has finished: the line has been quiet for commandGapMs,
   * or nothing came back within replyTimeoutMs.
   */
  private pump(): void {
    if (this.inFlight || !this.socket || !this.connected) return;
    const next = this.queue.shift();
    if (!next) return;
    this.log.debug(`> ${next.command}`);
    this.socket.write(frame(next.command));
    this.inFlight = true;
    this.unanswered = next.expects ? next : undefined;
    if (next.endsSync) {
      this.awaitingSyncEnd = true;
      this.syncTimer = setTimeout(() => this.finishSync(), this.syncTimeoutMs);
    }
    this.replyTimer = setTimeout(() => this.replyDone(), this.replyTimeoutMs);
  }

  private replyDone(): void {
    clearTimeout(this.replyTimer);
    clearTimeout(this.quietTimer);
    this.inFlight = false;
    const lost = this.unanswered;
    this.unanswered = undefined;
    if (lost) this.askAgain(lost);
    this.pump();
  }

  private askAgain(query: QueuedCommand): void {
    const attempts = (query.attempts ?? 1) + 1;
    if (attempts > MAX_QUERY_ATTEMPTS) {
      this.log.debug(`No answer to ${query.command}`);
      return;
    }
    this.queue.unshift({ ...query, attempts });
  }

  private finishSync(): void {
    if (!this.awaitingSyncEnd) return;
    this.awaitingSyncEnd = false;
    clearTimeout(this.syncTimer);
    if (!this.identityKnown) {
      // Zones published under any other identity would lose their pairings.
      this.log.debug('Still waiting for the MAC address');
      this.query(cmd.netConfig(), 'mac');
      this.endSync();
      return;
    }
    if (!this.ready) {
      this.ready = true;
      this.emit('ready');
    }
    this.emit('synced');
  }

  // ---- receiving ----

  private onData(chunk: string): void {
    this.lastReceived = Date.now();
    if (this.inFlight) {
      clearTimeout(this.quietTimer);
      this.quietTimer = setTimeout(() => this.replyDone(), this.commandGapMs);
    }
    this.buffer += chunk;
    const lines = this.buffer.split(/[\r\n]+/);
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) {
        this.log.debug(`< ${line}`);
        this.onMessage(parseLine(line));
      }
    }
  }

  private onMessage(message: Message): void {
    if (message.type === this.unanswered?.expects) this.unanswered = undefined;
    switch (message.type) {
      case 'version':
        this.version = message.value;
        this.finishSync();
        break;
      case 'mac':
        this.mac = message.value;
        this.identityKnown = true;
        break;
      case 'zoneName':
        this.updateZone(message.zone, { name: message.name });
        break;
      case 'zoneEnable':
        this.updateZone(message.zone, { enabled: message.enabled });
        break;
      case 'power':
        this.updateZone(message.zone, { power: message.on });
        break;
      case 'volume':
        // A zone that is off reports 0; keep the last real level instead.
        if (message.level > 0) this.updateZone(message.zone, { volume: message.level });
        break;
      case 'mute':
        this.updateZone(message.zone, { muted: message.muted });
        break;
      case 'source':
        this.updateZone(message.zone, { source: message.source });
        break;
      case 'sourceName':
        this.updateSource(message.source, { name: message.name });
        break;
      case 'sourceEnable':
        this.updateSource(message.source, { enabled: message.enabled });
        break;
      case 'error':
        this.log.warn(`Hi-Fi2 rejected command: ${message.command}`);
        if (message.command.toUpperCase() === cmd.netConfig()) this.identityKnown = true;
        if (message.command.toUpperCase() === this.unanswered?.command) this.unanswered = undefined;
        break;
      case 'allOff':
      case 'unknown':
        break;
    }
  }

  private updateZone(id: number, change: Partial<ZoneState>): void {
    const zone = this.zones.get(id);
    if (!zone) return;
    const keys = Object.keys(change) as (keyof ZoneState)[];
    if (keys.every((key) => zone[key] === change[key])) return;
    Object.assign(zone, change);
    this.emit('zoneChanged', zone);
  }

  private updateSource(id: number, change: Partial<SourceState>): void {
    const source = this.sources.get(id);
    if (!source) return;
    const keys = Object.keys(change) as (keyof SourceState)[];
    if (keys.every((key) => source[key] === change[key])) return;
    Object.assign(source, change);
    this.emit('sourcesChanged');
  }
}
