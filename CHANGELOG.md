# Change Log

## 0.2.1 (12-26-2026)

### Fixes

- The plugin now asks again when the controller misses a question at startup. Before, one lost reply could make the zones show up in the Home app as new, unpaired accessories, or leave a zone out until Homebridge was restarted.
- A zone that was missed at startup now appears after the plugin reconnects to the controller.

## 0.2.0 (12-26-2026)

The first release on npm.

### Upgrading

- Requires Node 22, 24 or 26. Node 20 is no longer supported.
- If you installed 0.1.x from a `.tgz` file, install this version over it. Your config and the zones in the Home app stay the same.
