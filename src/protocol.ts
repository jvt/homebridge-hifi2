/**
 * Hi-Fi2 serial/TCP control protocol (HAI document 95P00-1 Rev A).
 * Commands are "*COMMAND<CR>", responses are "#RESPONSE<CR><LF>".
 */

export const MAX_ZONES = 16;
export const MAX_SOURCES = 8;
export const MIN_VOLUME = 1;
export const MAX_VOLUME = 100;

export type Message =
  | { type: 'version'; value: string }
  | { type: 'mac'; value: string }
  | { type: 'zoneName'; zone: number; name: string }
  | { type: 'sourceName'; source: number; name: string }
  | { type: 'zoneEnable'; zone: number; enabled: boolean }
  | { type: 'sourceEnable'; source: number; enabled: boolean }
  | { type: 'power'; zone: number; on: boolean }
  | { type: 'volume'; zone: number; level: number }
  | { type: 'mute'; zone: number; muted: boolean }
  | { type: 'source'; zone: number; source: number }
  | { type: 'allOff' }
  | { type: 'error'; command: string }
  | { type: 'unknown'; raw: string };

const unescape = (s: string): string => s.replace(/\\(.)/g, '$1');

export function parseLine(input: string): Message {
  const line = input.trim();
  let m: RegExpMatchArray | null;

  if ((m = line.match(/^#\?(.*)$/))) {
    return { type: 'error', command: m[1] };
  }
  if (/^#ALLOFF$/i.test(line)) {
    return { type: 'allOff' };
  }
  if ((m = line.match(/^#VER"(.*)"$/i))) {
    return { type: 'version', value: unescape(m[1]) };
  }
  if ((m = line.match(/^#NETMAC"(.*)"$/i))) {
    return { type: 'mac', value: m[1].trim().toLowerCase() };
  }
  if ((m = line.match(/^#([ZS])(\d+)NAME"(.*)"$/i))) {
    const id = Number(m[2]);
    const name = unescape(m[3]);
    return m[1].toUpperCase() === 'Z'
      ? { type: 'zoneName', zone: id, name }
      : { type: 'sourceName', source: id, name };
  }
  if ((m = line.match(/^#S(\d+)ENABLE([01])$/i))) {
    return { type: 'sourceEnable', source: Number(m[1]), enabled: m[2] === '1' };
  }
  if ((m = line.match(/^#Z(\d+)(ENABLE|POWER|VOLUME|MUTE|SRC)(\d+)$/i))) {
    const zone = Number(m[1]);
    const value = Number(m[3]);
    switch (m[2].toUpperCase()) {
      case 'ENABLE':
        return { type: 'zoneEnable', zone, enabled: value === 1 };
      case 'POWER':
        return { type: 'power', zone, on: value === 1 };
      case 'VOLUME':
        return { type: 'volume', zone, level: value };
      case 'MUTE':
        return { type: 'mute', zone, muted: value === 1 };
      case 'SRC':
        return { type: 'source', zone, source: value };
    }
  }
  return { type: 'unknown', raw: line };
}

export const clampVolume = (level: number): number =>
  Math.min(MAX_VOLUME, Math.max(MIN_VOLUME, Math.round(level)));

/** Command bodies, without the leading "*" and trailing CR. */
export const cmd = {
  version: () => 'VER',
  netConfig: () => 'NETCONFIG?',
  allZoneNames: () => 'Z0NAME?',
  allSourceNames: () => 'S0NAME?',
  zoneEnabled: (zone: number) => `Z${zone}ENABLE?`,
  sourceEnabled: (source: number) => `S${source}ENABLE?`,
  allPower: () => 'Z0POWER?',
  allVolume: () => 'Z0VOLUME?',
  allSource: () => 'Z0SRC?',
  allMute: () => 'Z0MUTE?',
  power: (zone: number, on: boolean) => `Z${zone}POWER${on ? 1 : 0}`,
  volume: (zone: number, level: number) => `Z${zone}VOLUME${clampVolume(level)}`,
  volumeStep: (zone: number, steps: number) =>
    `Z${zone}VOLUME${steps < 0 ? '-' : '+'}${Math.abs(Math.round(steps))}`,
  mute: (zone: number, muted: boolean) => `Z${zone}MUTE${muted ? 1 : 0}`,
  source: (zone: number, source: number) => `Z${zone}SRC${source}`,
};

export const frame = (command: string): string => `*${command}\r`;
