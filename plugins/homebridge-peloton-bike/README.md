# homebridge-peloton-bike

Homebridge dynamic platform plugin for **Peloton Bike** and **Bike+**—bringing **1-tap Netflix, Disney+, YouTube & Peloton Home command tiles**, **Live Peloton Screen viewing**, **iPhone Control Center Remote control**, and **active ride detection + post-ride Dyson fan cooldown** into **Apple Home**.

## Features

- **1-Tap Entertainment Command Tiles (`enableAppButtons`):** Exposes **Peloton Netflix**, **Peloton Disney+**, **Peloton YouTube**, and **Peloton Home** switches in Apple Home for 1-tap launching, scenes, and Siri commands (*"Hey Siri, turn on Peloton Netflix"*). Turning the active tile **Off** puts the Peloton touchscreen to sleep.
- **Peloton Screen TV Input Switcher & Remote (`enableScreenTv`):** Exposes a **Peloton Screen** Television service with `Peloton`, `Netflix`, `Disney+`, and `YouTube` inputs plus D-Pad navigation, Play/Pause, Back/Home, and Volume controls inside Apple's iPhone Control Center Remote.
- **Live Peloton Screen Camera Feed (`enableScreenCamera`):** Streams your live Peloton touchscreen directly into Apple Home (`Peloton Live Screen`) using native pure-Node.js Wireless ADB (`screenrecord` H.264 + `screencap` snapshots piped to `FFmpeg` SRTP purely in RAM—zero disk writes).
- **Active Ride Occupancy Sensor & Cooldown:** Automatically activates when a Peloton workout starts and holds active for a configurable post-ride cooldown window (`cooldownMinutes`, default `2` minutes)—ideal for turning a Dyson fan or gym lights on when you start pedaling and off once you cool down.
- **Ride Complete Sensor:** Optional Motion Sensor pulse when a workout finishes for Apple Home notifications or scenes.
- **Pure-Node Wireless ADB + AES-256-GCM Vault:** No external `adb` binary needed at runtime once Wireless ADB (`port 5555`) is active; both Peloton Auth0 tokens and the RSA-2048 ADB keypair are encrypted at rest with AES-256-GCM inside Homebridge's `plugin-persist` directory.
- **Homebridge UI Settings + Localhost Portal (`http://localhost:48003/pair`):** Configure your Peloton tablet Wi-Fi IP, preview live screenshots, test Netflix / Disney+ / YouTube buttons, or pair your Peloton Cloud account on `127.0.0.1`.

## Enabling Wireless ADB on Your Peloton Screen (One-Time Setup)

1. On your Peloton touchscreen, tap **⋯ (bottom-right) → Device Settings → About Tablet** and tap **Build Number 7 times** until *Developer Mode* is enabled.
2. Go back to **Device Settings → System / Developer Options** and enable **USB Debugging** (and **Wireless Debugging** if available; on older Peloton tablets without a Wireless toggle, plug a USB-C cable into the back of the screen once and click **Enable Wi-Fi Port 5555 via USB** at `http://localhost:48003/pair` or run `adb tcpip 5555`).
3. Find your Peloton's Wi-Fi IP in **Device Settings → Wi-Fi → connected network → IP address**, enter it at `http://localhost:48003/pair` (or `pelotonIp` in Homebridge UI Settings), click **Connect Peloton Screen**, and tap **"Always allow from this computer" → Allow** on the Peloton touchscreen.

## Configuration Example

```json
{
  "name": "Peloton Bike",
  "platform": "PelotonBikePlatform",
  "pelotonIp": "192.168.10.55",
  "adbPort": 5555,
  "enableAppButtons": true,
  "enableScreenTv": true,
  "enableScreenCamera": true,
  "pairingPort": 48003,
  "pollInterval": 45000,
  "cooldownMinutes": 2,
  "cyclingOnly": false,
  "enableWorkoutCompleteAlert": true
}
```

Recommended: Enable **Child Bridge** in Homebridge UI (**Plugins → Peloton Smart Bike → Bridge Settings**) and scan the QR code in the Apple Home app.
