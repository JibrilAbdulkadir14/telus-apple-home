# TELUS security in Apple Home

Use [Homebridge](https://homebridge.io/) and [`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys) to bring a TELUS Qolsys IQ security panel and its sensors into Apple Home over your local network—**with no VirtualBox or VM required** on Windows or macOS, and a ready-to-run Docker Compose setup for moving to an always-on NAS later.

## Start on Windows (Zero Manual Downloads — Auto-Starts on Boot)

Open **PowerShell** (Start -> type `PowerShell`) on a Windows 10/11 PC connected to your home Wi-Fi/Ethernet and paste this **single command**:

```powershell
irm https://raw.githubusercontent.com/JibrilAbdulkadir14/telus-apple-home/main/start-windows.ps1 | iex
```

*(Or clone the repository and double-click [start-windows.cmd](start-windows.cmd).)*

What [start-windows.ps1](start-windows.ps1) does automatically on its own:
1. Installs **Node.js LTS** via `winget` if Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, and **`homebridge-qolsys`**.
3. Prompts in PowerShell for your **TELUS / Alarm.com Login Name** and **Password**, binds your active home Wi-Fi/Ethernet adapter with **`Ciao` mDNS**, and configures the **TELUS Security Child Bridge**.
4. Prompts once via Windows UAC to register the **`Homebridge` Windows Service** (starts automatically on every Windows boot) and allow `node.exe` from your local subnet (`remoteip=localsubnet`). If Administrator access is unavailable, it automatically falls back to a silent **Windows Startup folder** launcher (`%APPDATA%\...\Startup\Homebridge-AutoStart.vbs`) so Homebridge still starts automatically whenever you sign in.
5. Opens **`http://localhost:8581`** automatically in your browser!

> **Important:** Only leave **one** computer (either your MacBook Pro, your Windows PC, or your future NAS) actively running the same TELUS / Alarm.com login at a time so two servers do not compete for the same session or duplicate accessories in Apple Home.

## Start on macOS (MacBook Pro / Mac — Zero Manual Downloads)

Open **Terminal** (`Cmd + Space` -> type `Terminal` -> press Enter) and paste this **single command**—you do not need to manually download Node.js, plugins, or any files:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/JibrilAbdulkadir14/telus-apple-home/main/start-mac.command)
```

What [start-mac.command](start-mac.command) does automatically on its own:
1. Installs **Node.js 24 LTS** (SHA-256 verified) if Node 20+ is not already on your Mac.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, and **`homebridge-qolsys`**.
3. Prompts in Terminal for your **TELUS / Alarm.com Login Name** and **Password** (stored locally in `~/.homebridge/config.json` with `0600` permissions—never in Git) and sets up the **TELUS Security Child Bridge** with `Ciao` mDNS automatically.
4. Registers the `hb-service` background service so Homebridge stays running automatically, waits for port `8581`, and **opens `http://localhost:8581` automatically in your browser** so you can scan the QR code into Apple Home!

## Move to a NAS later (24/7 always-on server)

While testing on a Windows PC or MacBook Pro, bridged accessories are available in Apple Home whenever the computer is awake and connected to home Wi-Fi/Ethernet. When you get a NAS (Synology, UGREEN, QNAP, TrueNAS, Unraid) with Docker:

1. In your existing Homebridge UI (**... > Backup & Restore**), download a `.tar.gz` backup onto your home machine.
2. On the NAS, clone this repository (or point Portainer / Dockge at `https://github.com/JibrilAbdulkadir14/telus-apple-home.git`) and start [docker-compose.yml](docker-compose.yml):

   ```sh
   docker compose up -d
   ```

3. Open `http://<NAS-IPv4>:8581`, click **Restore from Backup**, upload your backup archive, and update **Settings > Network** to bind the NAS Ethernet interface—keeping your Qolsys pairing and Apple Home rooms intact.

## What `npm run setup` changes

- Installs `homebridge` and `homebridge-config-ui-x` globally via `npm`.
- Registers `hb-service` so Homebridge starts automatically in the background, storing all runtime data in `%USERPROFILE%\.homebridge` (Windows) or `~/.homebridge` (macOS), **outside** this Git checkout.
- Installs the verified [`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys) plugin into Homebridge.
- Sets `"advertiser": "ciao"` and `"bind": ["<selected adapter>"]` inside `.homebridge/config.json` (preserving all existing bridge credentials, accessories and plugin settings) so VPN and virtual adapters do not hijack HomeKit mDNS.
- On Windows, adds an idempotent inbound Windows Defender Firewall rule (`Homebridge (Node.js)`) restricted strictly to the **Private** network profile for `node.exe`.
- Does **not** change OS sleep settings, open router ports, store secrets in Git, or contact the Qolsys alarm panel.

## Scope and privacy

The scope with [`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys) is local security partition control (`Off`, `Home`/Stay, `Away`) and panel RF/wired sensors (door/window/tilt contact sensors, motion/occupancy sensors, water leak, smoke/CO, heat/freeze, glass break, and IQ doorbell sensor events). Panel Z-Wave devices and live camera video are not exposed by `homebridge-qolsys`; see [Cameras in Apple Home](cameras.md) for model-by-model details on `ADC-V723`, `ADC-V722W`, and `ADC-VDB105`.

Only setup code and container templates belong in this repository. Keep panel PIN codes, Control4 Secure Tokens, Homebridge `config.json` / `auth.json` files, backups, `./homebridge-data` and `./scrypted-data` on the home system. Ignore rules are a backstop, not a substitute for reviewing `git status` before committing. Local integration reduces the need for extra cloud polling; it does not remove any existing TELUS cloud service.

## Troubleshooting

- **"Open Command Prompt as Administrator":** right-click **Command Prompt** (or **Terminal**), choose **Run as administrator**, `cd` into the repository, and rerun `npm run setup`.
- **"No Response" in Apple Home on Windows:**
  1. Disconnect any active work VPN (such as Cisco AnyConnect / Secure Client) that blocks local LAN multicast/TCP traffic.
  2. Confirm your Windows Wi-Fi/Ethernet network profile is set to **Private network** (Settings > Network & internet > Properties) so the Private firewall rule applies.
  3. In Homebridge UI (**Settings > Network**), confirm **mDNS Advertiser** is **`Ciao`** and your physical home adapter is checked.
- **`EBADENGINE` warning on Node.js 26:** `homebridge-qolsys@0.5.2` lists Node `20 || 22 || 24` in `engines`. The npm engine warning on Node 26 is non-fatal; if any native module ever has trouble after a Node upgrade, install **Node.js 24 LTS** or run `hb-service rebuild`.
- **Control4 token expired before Homebridge connected:** the Qolsys panel only keeps the Control4 pairing slot open for about **10 minutes** after enabling it before disabling Control4 and rebooting. `npm run setup` pre-installs `homebridge-qolsys` first so you can paste the Secure Token and save right away.
- **Useful service commands:** check logs or restart anytime via Homebridge UI (`http://localhost:8581`), or from a terminal with `hb-service logs` and `hb-service restart` (`sudo hb-service restart` on macOS).

## Validation

Run `npm test` for unit tests (Node version validation, virtual/VPN adapter filtering, adapter selection, CLI flags, macOS `SUDO_USER` home resolution, and lossless `config.json` `ciao` + `bind` updates) and `npm run check` for a read-only local preflight check.

## Primary references

- [Homebridge](https://homebridge.io/)
- [`homebridge-qolsys` on npm (`Homebridge Qolsys Panel`)](https://www.npmjs.com/package/homebridge-qolsys)
- [`EHylands/homebridge-qolsys` documentation](https://github.com/EHylands/homebridge-qolsys)
- [Install Homebridge on Windows](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Windows-10)
- [Install Homebridge on macOS](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-macOS)
- [Install Homebridge on Docker (NAS)](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Docker)
