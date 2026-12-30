# homebridge-peloton-bike

Homebridge dynamic platform plugin for **Peloton Bike**, **Bike+**, and Peloton workouts—bringing live ride detection and post-ride fan cooldown automation into **Apple Home**.

## Features

- **Active Ride Occupancy Sensor:** Automatically activates when a Peloton workout starts and holds active for a configurable post-ride cooldown window (`cooldownMinutes`, default `2` minutes)—ideal for turning a Dyson fan or gym lights on when you start pedaling and off once you cool down.
- **Ride Complete Sensor:** Optional Motion Sensor pulse when a workout finishes for Apple Home notifications or scenes.
- **Auth0 PKCE Auto-Refresh & AES-256-GCM Vault:** Supports both Peloton email/password and Bearer/Refresh tokens (for SSO/MFA accounts), encrypting tokens at rest inside Homebridge's `plugin-persist` directory.
- **Homebridge UI Settings + Localhost Portal (`http://localhost:48003/pair`):** Configure directly in the Homebridge UI Settings form or via the localhost-only pairing page.

## Installation

```sh
npm install -g homebridge-peloton-bike
```

## Configuration Example

```json
{
  "name": "Peloton Bike",
  "platform": "PelotonBikePlatform",
  "pairingPort": 48003,
  "pollInterval": 45000,
  "cooldownMinutes": 2,
  "cyclingOnly": false,
  "enableWorkoutCompleteAlert": true
}
```

Recommended: Enable **Child Bridge** in Homebridge UI (**Plugins → Peloton Smart Bike → Bridge Settings**) and scan the QR code in the Apple Home app.
