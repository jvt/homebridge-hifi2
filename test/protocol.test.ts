import { describe, expect, it } from 'vitest';
import { cmd, frame, parseLine } from '../src/protocol';

describe('parseLine', () => {
  it('parses the version', () => {
    expect(parseLine('#VER"HAIHIFI2 FWv1.13 HWv0 Rev1"')).toEqual({
      type: 'version',
      value: 'HAIHIFI2 FWv1.13 HWv0 Rev1',
    });
  });

  it('parses zone and source names', () => {
    expect(parseLine('#Z2NAME"Living Room"')).toEqual({ type: 'zoneName', zone: 2, name: 'Living Room' });
    expect(parseLine('#Z16NAME"Zone 16"')).toEqual({ type: 'zoneName', zone: 16, name: 'Zone 16' });
    expect(parseLine('#S2NAME"Smart Speaker"')).toEqual({
      type: 'sourceName',
      source: 2,
      name: 'Smart Speaker',
    });
  });

  it('unescapes quotes, asterisks and backslashes in names', () => {
    expect(parseLine('#Z1NAME"A \\"B\\" \\* C \\\\ D"')).toEqual({
      type: 'zoneName',
      zone: 1,
      name: 'A "B" * C \\ D',
    });
  });

  it('parses zone state', () => {
    expect(parseLine('#Z2POWER1')).toEqual({ type: 'power', zone: 2, on: true });
    expect(parseLine('#Z2POWER0')).toEqual({ type: 'power', zone: 2, on: false });
    expect(parseLine('#Z5VOLUME27')).toEqual({ type: 'volume', zone: 5, level: 27 });
    expect(parseLine('#Z5MUTE1')).toEqual({ type: 'mute', zone: 5, muted: true });
    expect(parseLine('#Z10SRC7')).toEqual({ type: 'source', zone: 10, source: 7 });
  });

  it('parses enable flags', () => {
    expect(parseLine('#Z9ENABLE0')).toEqual({ type: 'zoneEnable', zone: 9, enabled: false });
    expect(parseLine('#S6ENABLE1')).toEqual({ type: 'sourceEnable', source: 6, enabled: true });
  });

  it('parses the MAC address and trims padding', () => {
    expect(parseLine('#NETMAC"00:00:5e:00:53:01 "')).toEqual({
      type: 'mac',
      value: '00:00:5e:00:53:01',
    });
  });

  it('parses all-off and error echoes', () => {
    expect(parseLine('#ALLOFF')).toEqual({ type: 'allOff' });
    expect(parseLine('#?Z99BOGUS')).toEqual({ type: 'error', command: 'Z99BOGUS' });
  });

  it('tolerates whitespace and lower case', () => {
    expect(parseLine('  #z2power1 \r')).toEqual({ type: 'power', zone: 2, on: true });
  });

  it('returns unknown for everything else', () => {
    expect(parseLine('#Z1BASS-3')).toEqual({ type: 'unknown', raw: '#Z1BASS-3' });
    expect(parseLine('garbage')).toEqual({ type: 'unknown', raw: 'garbage' });
  });
});

describe('commands', () => {
  it('builds set commands', () => {
    expect(cmd.power(2, true)).toBe('Z2POWER1');
    expect(cmd.power(2, false)).toBe('Z2POWER0');
    expect(cmd.volume(5, 30)).toBe('Z5VOLUME30');
    expect(cmd.mute(5, true)).toBe('Z5MUTE1');
    expect(cmd.source(1, 7)).toBe('Z1SRC7');
  });

  it('clamps volume to 1-100 and rounds', () => {
    expect(cmd.volume(1, 0)).toBe('Z1VOLUME1');
    expect(cmd.volume(1, 250)).toBe('Z1VOLUME100');
    expect(cmd.volume(1, 41.6)).toBe('Z1VOLUME42');
  });

  it('builds relative volume steps', () => {
    expect(cmd.volumeStep(3, 2)).toBe('Z3VOLUME+2');
    expect(cmd.volumeStep(3, -2)).toBe('Z3VOLUME-2');
  });

  it('frames with a leading asterisk and trailing CR', () => {
    expect(frame('VER')).toBe('*VER\r');
  });
});
