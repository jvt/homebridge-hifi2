# homebridge-hifi2

Homebridge plugin for the **Leviton / HAI Hi-Fi2** whole-home audio system. Each zone shows up in the Apple Home app with:

| In the Home app | What it does on the Hi-Fi2 |
| --- | --- |
| **Receiver tile** (e.g. "Living Room") | Power on/off. Long-press → **Input** picker to choose the source, e.g. "Smart Speaker". |
| **"Living Room Volume" fan tile** | Fan speed = zone volume (1–100%). Turning the fan off **mutes** the zone; turning it on unmutes (and powers the zone on if needed). Setting a speed on a zone that's off turns it on. |
| Control Center → Apple TV Remote | Pick the zone, then the phone's volume buttons step the volume by 2. |

Changes made at the wall keypads or in the old Hi-Fi2 app show up in Home right away; the controller pushes every change.

Zone and source names, and which zones/sources are enabled, come from the controller. Rename them on the Hi-Fi2 (keypad or old app) and restart Homebridge. Disabled sources are hidden from the Input picker.

Siri examples: "Turn on the Living Room", "Set Living Room Volume to 40 percent", "Turn off Living Room Volume" (mutes).

## Install

The plugin isn't on npm. Build a package and install it on the Homebridge server:

```sh
npm install
npm pack                      # creates homebridge-hifi2-0.1.0.tgz
```

Copy the `.tgz` to the Homebridge server, then from the Homebridge UI terminal (or a shell in the Homebridge storage directory, usually `/var/lib/homebridge`):

```sh
npm install /path/to/homebridge-hifi2-0.1.0.tgz
```

Restart Homebridge. The plugin appears under **Plugins** as "Homebridge HiFi2".

## Configure

In the Homebridge UI, open the plugin settings and set the controller's IP address. Or add to `config.json`:

```json
{
  "platforms": [
    {
      "platform": "HiFi2",
      "name": "HiFi2",
      "host": "192.168.1.100",
      "port": 23,
      "hiddenZones": []
    }
  ]
}
```

- `host`: the Hi-Fi2's IP address. Give it a DHCP reservation so it doesn't move. Zone pairings are tied to the controller's MAC address, so an address change only needs a config update.
- `port`: TCP control port, 23 unless changed on the controller.
- `hiddenZones`: zone numbers (1–16) to leave out. Zones disabled on the controller are always left out.

### Child bridge (recommended)

In **Plugins → Homebridge HiFi2 → ⋯ → Bridge Settings**, turn on the child bridge and restart. The plugin then runs in its own process, so a problem with the audio system can't take down the rest of Homebridge.

## Add the zones to the Home app (one time)

HomeKit allows only one receiver/TV-type accessory per bridge, so each zone is published as its **own accessory** and has to be added separately. With a child bridge, the child bridge itself has nothing to pair; only the zones do.

For each zone:

1. Home app → **+** → **Add Accessory** → **More options…**
2. Pick the zone (e.g. "Living Room"). It's listed as an uncertified accessory; choose **Add Anyway**.
3. Enter the setup code. It's the code of the bridge the plugin runs on (the child bridge's code if you use one, shown in the Homebridge UI).
4. **Name TV Inputs** screen: skip it, just tap **Continue**. It shows placeholders ("Input Source", "Input Source 2", …) in its own order, not the Hi-Fi2's source numbers. The real source names appear in the input picker shortly after setup.
5. Assign the room. The "Volume" fan tile comes along with it; in the accessory's settings you can choose **Show as Separate Tiles** so the volume slider is on the room page.

Zones that are grouped on the Hi-Fi2, such as a left and right pair of outdoor zones, follow each other: turning one on or changing its source does the same to the other. That's the controller's group setting, and Home shows it as it happens.

Each enabled zone is one pairing, so a system with 8 zones in use means 8 pairings.

## How it works

- One TCP connection to the controller's control port (plain text, HAI protocol document 95P00-1 Rev A).
- On connect, it reads names, enabled zones/sources, and the power/volume/source/mute of every zone, then follows the controller's change messages.
- Commands go one at a time: the controller is slow (~200 ms per reply) and drops commands that arrive while it's still answering, so each command waits for the previous reply. Rapid volume changes for a zone are merged, so dragging the slider sends only the latest level.
- If the connection drops, zones show **No Response** in Home, the plugin reconnects with backoff, and it re-reads the full state. A heartbeat every 60 s detects a silent controller.

Not included: bass/treble/balance, paging, group settings, play/pause buttons.

## Development

```sh
npm test        # unit + integration tests against a simulated controller
npm run lint
npm run build
npm run fake    # simulated controller on 127.0.0.1:2323 (seeded with sample zones and sources)
```

Run a local Homebridge against it with a scratch config:

```sh
./node_modules/.bin/homebridge -D -U <scratch dir with config.json> -P <dir containing a homebridge-hifi2 symlink to this repo> --strict-plugin-resolution
```

`-D` logs every command (`>`) and controller reply (`<`).
