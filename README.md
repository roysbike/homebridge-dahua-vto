# homebridge-dahua-vto

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-dahua-vto.json&style=flat&logo=homebridge&logoColor=white&label=)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)

Homebridge plugin for **Dahua VTO** door stations (Amcrest-compatible CGI).

<table width="100%">
  <tr>
    <td align="center" width="50%">
      <img src="docs/models/vto2111d-p-s2.png" alt="Dahua VTO2111D-P-S2" width="180">
      <br>
      <strong>VTO2111D-P-S2</strong>
      <br>
      Tested
    </td>
    <td align="center" width="50%">
      <img src="docs/models/dhi-vto2211g-wp.png" alt="Dahua DHI-VTO2211G-WP" width="180">
      <br>
      <strong>DHI-VTO2211G-WP</strong>
      <br>
      Tested
    </td>
  </tr>
</table>

**Expected:** VTO1201G and similar models with the same HTTP CGI / RTSP API.

Built as a [dynamic platform](https://developers.homebridge.io/#/#dynamic-platform-template) with Homebridge UI settings (`config.schema.json`). [Certified by Homebridge](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge).

## Features

- Live camera (H.264 via ffmpeg)
- Doorbell button notifications (HTTP event stream; optional binary stream on port 5000)
- Motion sensor
- Door lock / unlock (`accessControl.cgi`)
- Two-way audio (`audio.cgi` G.711A, Scrypted Amcrest-style)
- **Card access** and **exit button** contact sensors (from CGI events)
- **Door contact** (open while the door is open) and lock state from the VTO
- **Silent** switch, **nameplate** light, **IR** light, microphone and speaker volume
- Optional HomeKit Secure Video (HKSV, off by default)
- **Debug logging** for testing other models and filing issues
- Auto device identity from VTO: vendor (`getVendor`), model & serial (`getSystemInfo`), firmware (`getSoftwareVersion`)

## Requirements

- [Homebridge](https://homebridge.io/) **2** (`^1.8` still accepted)
- Node.js **22.12+** / **24** / **26** (Homebridge v2; Node 20 is not supported)
- **ffmpeg with `libfdk_aac`** for talkback — recommended: [ffmpeg-for-homebridge](https://github.com/homebridge/ffmpeg-for-homebridge)
- LAN access to the VTO (HTTP CGI + RTSP)

## Install

Homebridge UI → **Plugins** → search `dahua-vto` → **Install**, or:

```bash
npm install -g homebridge-dahua-vto
```

Restart Homebridge, then configure the platform in the UI (or `config.json`). The plugin stays idle until a door station is configured.

## Config example

```json
{
  "platforms": [
    {
      "platform": "DahuaVTO",
      "name": "Dahua VTO",
      "cameras": [
        {
          "name": "Front Door",
          "host": "192.168.1.30",
          "username": "admin",
          "password": "YOUR_PASSWORD"
        }
      ]
    }
  ]
}
```

That is the whole setup. Two-way audio, the door contact, silent mode, lights and volume are on by default. HKSV stays off until you turn it on under **Advanced**.

### Options

| Field | Default | Notes |
|---|---|---|
| `debug` | `false` | Platform-wide verbose CGI/stream logs (also per-camera `debug`) |
| `rtspUrl` | auto | Full RTSP URL override |
| `rtspSubtype` | `0` | Main/sub stream if `rtspUrl` not set |
| `ssl` | `false` | HTTPS for CGI |
| `ffmpegPath` | `ffmpeg` | Path to ffmpeg-for-homebridge |
| `twoWayAudio` | `true` | Mic in Home → VTO speaker |
| `hksv` | `false` | Enable after live view/talkback work |
| `accessoryId` | `name` | Stable HomeKit UUID seed — do not change after pairing |
| `motionTimeoutMs` | `10000` | Auto-clear motion |
| `enableMotionDetect` | `true` | Auto-enable VTO MotionDetect via CGI at start |
| `dhipEvents` | `false` | Also listen on TCP 5000 (`eventManager.attach`) for `CallNoAnswered`. Same call from both streams rings once |
| `ringChime` | `false` | Play the bundled Christmas WAV on the VTO speaker when the doorbell rings. Home notification sounds stay the same |
| `ringChimeFile` | bundled | Optional path to another G.711 A-law WAV, mono 8000 Hz |
| `cardSensor` | `true` | Contact «Card Access» on card/fob |
| `exitSensor` | `true` | Contact «Exit Button» |
| `exitAlarmIndex` | `3` | AlarmLocal index for exit (VTO2111D/2211G) |
| `sensorPulseMs` | `3000` | How long card/exit contact stays “open” |
| `doorSensor` | `true` | Contact «Door» from `getDoorStatus` (stays open while the door is open). Lock also follows `getLockStatus` |
| `statusPollMs` | `3000` | How often door and lock status are read |
| `silentSwitch` | `true` | Switch «Silent» → `Sound.SilentMode` |
| `nameplateLight` | `true` | Light «Nameplate». On = `SignLight` Mode On. Off = Auto |
| `irLight` | `true` | Light «IR Light» with brightness → `FlashLight` |
| `volumeControl` | `true` | Microphone and speaker volume sliders |
| `manufacturer` | auto | Override; empty = getVendor from VTO |
| `model` | auto | Override; empty = deviceType from VTO |
| `serialNumber` | auto | Override; empty = serial from getSystemInfo |
| `firmware` | auto | Override; empty = real version from getSoftwareVersion |

If Home still shows the VTO **IP as serial** after update, remove the cached accessory in Homebridge UI and re-pair (HomeKit caches serial at pairing time).

## Supported models

CGI API is shared across many Dahua / Amcrest door stations.

<table width="100%">
  <tr>
    <td align="center" width="50%">
      <img src="docs/models/vto2111d-p-s2.png" alt="Dahua VTO2111D-P-S2" width="180">
      <br>
      <strong>VTO2111D-P-S2</strong>
      <br>
      Tested · firmware 4.500.0000000.8.R
    </td>
    <td align="center" width="50%">
      <img src="docs/models/dhi-vto2211g-wp.png" alt="Dahua DHI-VTO2211G-WP" width="180">
      <br>
      <strong>DHI-VTO2211G-WP</strong>
      <br>
      Tested
    </td>
  </tr>
</table>

| Model | Status |
|---|---|
| **VTO1201G** and similar | Expected to work (same CGI) |
| Other VTO / Amcrest intercoms | Likely — enable **Debug** and [open an issue](https://github.com/roysbike/homebridge-dahua-vto/issues) if something fails |

### Testing another model

1. Set `"debug": true` on the platform (or on the camera entry).
2. Restart Homebridge, ring the button, open live view, try unlock / talkback.
3. Copy the Homebridge log lines tagged `[DEBUG]` (especially `Unhandled CGI event` / `Event …`).
4. Open a [GitHub issue](https://github.com/roysbike/homebridge-dahua-vto/issues) with: **model name**, firmware if known, and the debug log.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ECONNREFUSED` on event stream | `host` must be the **VTO IP**, not the Homebridge host |
| No talkback / garbled audio | Use ffmpeg-for-homebridge (`libfdk_aac`); keep `twoWayAudio: true` |
| No doorbell on another model | Enable `debug`, ring button, file an issue with CGI event codes |
| Walk-by motion / HKSV never records | Keep `enableMotionDetect: true` (default). Or enable Motion/SMD in VTO UI. With `debug=true` look for `VideoMotion` / `SmartMotionHuman`. |
| Duplicate accessories after rename | Set fixed `accessoryId`; remove stale accessories in UI |

## License

MIT
