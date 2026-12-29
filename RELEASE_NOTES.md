# homebridge-dahua-vto v1.0.16

Homebridge plugin for **Dahua / Amcrest-compatible VTO** door stations.

## What's new

### 1.0.16
- Optional chime on the VTO speaker when the doorbell rings (`ringChime`). Bundled file: `DoorBell_Christmas.wav`

### 1.0.15
- Homebridge stays up if live video or ffmpeg fails at start
- Door and lock stay unknown / No Response until the VTO reports real status
- Passwords and stream keys are hidden in logs
- Failed unlock is shown as an error in Home

### 1.0.14
- `package.json` declares `supports-hap` (HomeKit / HAP accessories). Required by current Homebridge plugin checks.

### 1.0.13
- Optional doorbell listener on the VTO private protocol (TCP 5000, `eventManager.attach`). **Off by default** (`dhipEvents`). The HTTP event stream remains the doorbell path. The same call from both streams rings once.

### 1.0.12
- Simpler Homebridge 2 settings: only name, IP and password up front. Other options stay under Advanced.

### 1.0.11
- Door contact and live lock state from the VTO
- Silent switch, nameplate light, IR light, microphone and speaker volume

### 1.0.10
- Node.js engines: `^22.12.0 || ^24.0.0 || ^26.0.0` (no startup warning on Node 26)
- **VTO2111D-P-S2** listed as tested

### 1.0.4
- Verified fix: `homebridge` is only in `devDependencies` (not `peerDependencies`)

### Also since 1.0.2
- Display name: **Homebridge Dahua VTO**
- Removed Child Bridge warnings (works stably with Child Bridge)
- Platform / per-camera **`debug`** logging for other models + GitHub issues
- Documented models: **DHI-VTO2211G-WP** (tested), **VTO1201G** and similar

## Features

- Live camera (H.264 via ffmpeg)
- Doorbell notifications + motion
- Door unlock (`accessControl.cgi`)
- Two-way audio (`audio.cgi` G.711A)
- Optional HKSV (off by default)
- Homebridge UI settings (`config.schema.json`)

## Supported models

| Model | Status |
|---|---|
| **DHI-VTO2211G-WP** | Tested |
| **VTO2111D-P-S2** | Tested |
| **VTO1201G** and similar | Expected (same CGI API) |
| Other Dahua / Amcrest VTOs | Enable **Debug** and [open an issue](https://github.com/roysbike/homebridge-dahua-vto/issues) with logs |

## Requirements

- Homebridge `^1.8` / `^2`
- Node.js 22.12+ / 24 / 26
- [ffmpeg-for-homebridge](https://github.com/homebridge/ffmpeg-for-homebridge) (`libfdk_aac`) for talkback

## Install

Homebridge UI → Plugins → `homebridge-dahua-vto` → Install  

or: `npm install -g homebridge-dahua-vto`

## Config example

```json
{
  "platform": "DahuaVTO",
  "name": "Dahua VTO",
  "debug": false,
  "cameras": [
    {
      "name": "Front Door",
      "host": "192.168.1.30",
      "username": "admin",
      "password": "YOUR_PASSWORD",
      "model": "DHI-VTO2211G-WP",
      "twoWayAudio": true,
      "hksv": false
    }
  ]
}
```

Full changelog: [CHANGELOG.md](https://github.com/roysbike/homebridge-dahua-vto/blob/main/CHANGELOG.md)
