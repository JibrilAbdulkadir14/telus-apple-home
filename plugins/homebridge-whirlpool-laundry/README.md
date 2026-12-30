# homebridge-whirlpool-laundry

Homebridge dynamic platform plugin for **Whirlpool**, **Maytag**, and **KitchenAid** smart Wi-Fi Washers & Dryers—supporting both **6th Sense Cloud** and **AWS IoT MQTT (SigV4)** appliances.

## Features

- **Washer & Dryer Tiles in Apple Home:** Exposes a primary Valve tile with live cycle **Remaining Duration** countdown timer, **Door Open/Closed** Contact Sensor, **Cycle Complete** alert sensor (for iPhone & Apple Watch notifications), and **Dryer Drum Light** control (when supported).
- **Two Ways to Configure:**
  1. **Homebridge UI Settings GUI:** Configure your Brand, Region, Email, and Password directly in the Homebridge UI plugin settings.
  2. **Zero-Plaintext Localhost Vault (`http://localhost:48001/pair`):** Leave Email & Password blank in `config.json` and sign in locally on the host computer—credentials are encrypted at rest with **AES-256-GCM** inside Homebridge's `plugin-persist` directory.
- **Automatic Stale-Appliance Cleanup:** Automatically unregisters deleted appliances when rescanning your Whirlpool account.

## Installation

```sh
npm install -g homebridge-whirlpool-laundry
```

## Configuration Example

```json
{
  "name": "Whirlpool Laundry",
  "platform": "WhirlpoolLaundryPlatform",
  "brand": "whirlpool",
  "region": "US",
  "pairingPort": 48001,
  "pollInterval": 60000,
  "enableDoorSensor": true,
  "enableCycleCompleteAlert": true,
  "enableDrumLight": true
}
```

Recommended: Enable **Child Bridge** in Homebridge UI (**Plugins → Whirlpool Smart Laundry → Bridge Settings**) and scan the QR code in the Apple Home app.
