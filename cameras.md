# TELUS / Alarm.com Cameras in Apple Home

Neither [`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys) nor Home Assistant receives live video from the Qolsys IQ panel, and TELUS cameras run **locked Alarm.com firmware** that disables standard unauthenticated local `RTSP` / `ONVIF` streams.

This guide documents how native live camera streaming, snapshots, and Picture-in-Picture Doorbell popups work for **`ADC-V723`**, **`ADC-V722W`**, **`ADC-VDB750`**, and **`ADC-VDB105` (`ADCVDB105`)**—**with zero Docker and zero NAS required**.

## Native Built-In Homebridge Streaming (Zero Docker / Zero NAS)

Running [start-mac.command](start-mac.command) or [start-windows.ps1](start-windows.ps1) automatically installs **`werift`** (pure-JavaScript WebRTC) + **`ffmpeg-for-homebridge`** (static FFmpeg) and upgrades `CameraHandler` ([plugins/telus-camera-stream/adc-camera-streamer.cjs](plugins/telus-camera-stream/adc-camera-streamer.cjs)) inside your existing **TELUS Security Bridge**—sharing the **exact same single Alarm.com login session** (zero duplicate logins):

1. **Live Camera Tiles & Snapshots in Apple Home:** Fetches signed Alarm.com snapshots (`getCameraSnapshotUrl`, cached for 12s) with an automatic in-memory FFmpeg slate fallback if a sleeping camera restricts snapshots.
2. **On-Demand Janus WebRTC Live Video (`ADC-V723`, `ADC-V722W` & `ADC-VDB750`):** Negotiates Alarm.com's `liveVideoHighestResSources` Janus WebRTC session (`janus.plugin.streaming`) in Node.js via `werift`, pipes decrypted H.264 RTP over `127.0.0.1` loopback into FFmpeg (with zero temporary `.sdp` files on disk), and streams HomeKit SRTP live video directly into the **Apple Home** app on iPhone, iPad, Mac, and Apple TV.
3. **Front Doorbell Live Video Upgrade (`ADC-VDB105` → `ADC-VDB750`):** Because Alarm.com blocks cloud WebRTC on OEM SkyBell `ADC-VDB105` doorbells, `VDB105` falls back to a smooth live-refreshing snapshot H.264 stream. **To get full native live Front Doorbell video inside TELUS & Apple Home, replace the SkyBell camera with the `ADC-VDB750` Doorbell Camera**—`adc-camera-streamer.cjs` automatically detects `ADC-VDB750` and unlocks full Janus WebRTC live video, Doorbell Chimes, and Apple TV / iPhone / Mac Picture-in-Picture popups with zero extra QR codes to scan.

## Hardware compatibility summary

| Model | Device type | Open local RTSP / ONVIF | Cloud WebRTC bridge to Apple Home | Doorbell / motion sensor events | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`ADC-V723`** | 1080p HDR Outdoor Wi-Fi Camera | Locked by firmware | **Native built-in Janus WebRTC** | Motion via Alarm.com WebSocket | Uses Alarm.com's native WebRTC (Janus) pipeline. |
| **`ADC-V722W`** | 1080p Outdoor Wi-Fi Camera | Locked by firmware | **Native built-in Janus WebRTC** + WS proxy fallback | Motion via Alarm.com WebSocket | Older generation hardware; streams via cloud WebRTC/proxy. |
| **`ADC-VDB750`** | 2MP HDR Video Doorbell Camera | Locked by firmware | **Native built-in Janus WebRTC** *(Recommended Doorbell Upgrade)* | Instant Doorbell Chime + Motion + Live PiP Video | **Recommended replacement for SkyBell `ADC-VDB105`:** first-party Alarm.com doorbell with full native Janus WebRTC live video in Apple Home & TELUS. |
| **`ADC-VDB105`** (`ADCVDB105`) | SkyBell HD / Slim Line Video Doorbell | Locked by firmware | **Blocked by SkyBell firmware** (snapshot popup fallback only) | Doorbell Chime + Motion via WebSocket | Alarm.com restricts SkyBell `VDB105` live feeds to the official mobile app—**replace with `ADC-VDB750` for full live doorbell video**. |

---

## Option 1: Bridge `ADC-V723` and `ADC-V722W` into Apple Home

Because `ADC-V723` and `ADC-V722W` do not expose an open `rtsp://<camera-ip>:554/...` stream on the LAN, bringing them into Apple Home requires two pieces running alongside Homebridge:

1. **An Alarm.com WebRTC-to-RTSP bridge** (such as the community [`Omar-L/adc-video-bridge`](https://github.com/Omar-L/adc-video-bridge) container), which logs into your active TELUS / Alarm.com video account, negotiates the WebRTC/Janus session, and restreams each camera locally as `rtsp://127.0.0.1:8554/<camera>`.
2. **[Scrypted](https://www.scrypted.app/)** (recommended over `homebridge-camera-ffmpeg` for low latency and Apple **HomeKit Secure Video**):
   - Install the **RTSP Camera** plugin and **HomeKit** plugin inside Scrypted.
   - Add each local restream URL from step 1 as an RTSP camera in Scrypted.
   - Pair each camera to Apple Home in **standalone accessory mode** (scan each camera's QR code in **Home > + > Add Accessory**).

### Important limitations of bridging TELUS cameras

- **Requires an active TELUS SmartHome Video plan** and internet connection (streams authenticate through Alarm.com's backend even on home Wi-Fi).
- **Unofficial API:** Alarm.com portal or MFA changes can temporarily break community WebRTC bridges until updated, and rapid failed login attempts will rate-limit your TELUS account.
- **Concurrent stream limits:** Alarm.com caps simultaneous live WebRTC sessions, so avoid leaving continuous 24/7 NVR recording enabled against bridged cloud feeds—use on-demand live view instead.
- **`ADC-VDB105` (SkyBell) doorbell live video:** SkyBell `VDB105` hardware does not support Alarm.com's WebRTC stream endpoint. **To get full live Front Doorbell video inside your TELUS Security Bridge, replace the SkyBell camera with the `ADC-VDB750` Doorbell Camera** (native Janus WebRTC supported automatically), or see Option 2 below for standalone local RTSP/HomeKit doorbells.

---

## Option 2: Reliable local-first cameras for Apple Home & NAS

If `ADC-VDB105` front-door video or zero-cloud reliability is a priority—especially once moving to a 24/7 NAS—keep **Homebridge (`homebridge-qolsys`)** handling your TELUS alarm partition and door/window/motion sensors, and pair open-stream or native HomeKit cameras separately:

- **Open local RTSP/ONVIF cameras + Scrypted** (e.g., **Reolink Video Doorbell Wi-Fi/PoE**, **Tapo**, **Amcrest**, or **UniFi**):
  - Stream 100% locally over your LAN in under a second with **HomeKit Secure Video** (iCloud clip history, person/package detection, and Apple TV doorbell Picture-in-Picture pop-ups).
  - Record 24/7 directly to your NAS hard drives with no monthly cloud fee or portal lockouts.
- **Native HomeKit Secure Video cameras** (e.g., **Aqara Video Doorbell G4** or **Eve Outdoor Cam**):
  - Scan straight into Apple Home with no bridge required at all.

---

## Running Scrypted alongside Homebridge

- **Windows or MacBook Pro:** follow the official [Scrypted installation guide](https://docs.scrypted.app/installation.html) (desktop/CLI installer) alongside your native Homebridge service.
- **NAS Docker ([docker-compose.yml](docker-compose.yml)):** this repository includes an optional `cameras` Docker Compose profile for Scrypted (`https://<NAS-IPv4>:10443`), keeping all camera credentials and tokens in `./scrypted-data` outside Git:

  ```sh
  docker compose --profile cameras up -d
  ```

Keep all TELUS/Alarm.com credentials, MFA tokens, RTSP URLs and camera recordings inside local runtime folders (`./scrypted-data`, `~/.scrypted`, `~/.homebridge`)—never in this repository.

## Sources

- [Scrypted documentation & HomeKit Secure Video guide](https://docs.scrypted.app/)
- [`Omar-L/adc-video-bridge` (community Alarm.com WebRTC-to-RTSP bridge)](https://github.com/Omar-L/adc-video-bridge)
- [`homebridge-qolsys` supported zones and doorbell sensor option](https://www.npmjs.com/package/homebridge-qolsys)
