# TELUS SmartHome Security in Apple Home (Homebridge)

Bring your **TELUS SmartHome Security** system (Qolsys IQ Panel, sensors, smart locks, thermostat, and smart home devices) into **Apple Home** using [Homebridge](https://homebridge.io/)—**with zero VirtualBox / VM required** on **macOS (MacBook Pro)** or **Windows**, automatic background startup after every reboot, and a 1-click backup path to an always-on **NAS** later.

> **Verified Live Setup:** Running natively on **MacBook Pro** (`launchd` auto-start) and paired with **iPhone Apple Home**, bridging **15 TELUS devices**: Qolsys Security Panel (`Stay` / `Away` / `Off`), Front Door Smart Lock, Front / Garage / Patio Door & Window Contact Sensors, Living Room & Basement Motion Sensors, Upstairs Smoke & Basement CO Detectors, Home Thermostat, and Camera / Doorbell Motion Alerts.

---

## Start on macOS (MacBook Pro / Mac — Zero Manual Downloads)

Open **Terminal** (`Cmd + Space` -> type `Terminal` -> press Enter) and paste this **single command**:

```sh
bash <(curl -fsSL https://raw.githubusercontent.com/JibrilAbdulkadir14/telus-apple-home/main/start-mac.command)
```

What [start-mac.command](start-mac.command) does automatically:
1. Downloads, SHA-256-verifies, and installs **Node.js 24 LTS** if Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **[`homebridge-node-alarm-dot-com`](https://www.npmjs.com/package/homebridge-node-alarm-dot-com)** (TELUS / Alarm.com), and **[`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys)** (local Qolsys Control4).
3. Optionally pre-configures your TELUS / Alarm.com login and **TELUS Security Child Bridge** (`Ciao` mDNS) locally in `~/.homebridge/config.json` (`0600` permissions—never stored in Git).
4. Registers the macOS **`launchd` background service** (`hb-service`) so Homebridge **starts automatically every time your MacBook turns on**, then opens **`http://localhost:8581`** in your browser.
5. Follow [Pair TELUS / Qolsys and Apple Home](pair-qolsys.md) to scan the **Child Bridge QR code** into Apple Home on your iPhone.

---

## Start on Windows (Zero Manual Downloads — Auto-Starts on Boot)

Open **PowerShell** (Start -> type `PowerShell`) on a Windows 10/11 PC connected to your home Wi-Fi/Ethernet and paste this **single command**:

```powershell
irm https://raw.githubusercontent.com/JibrilAbdulkadir14/telus-apple-home/main/start-windows.ps1 | iex
```

*(Or clone the repository and double-click [start-windows.cmd](start-windows.cmd).)*

What [start-windows.ps1](start-windows.ps1) does automatically:
1. Installs **Node.js LTS** via `winget` if Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, and **`homebridge-qolsys`**.
3. Detects your physical home Wi-Fi/Ethernet adapter (skipping VPN, WSL, and VirtualBox adapters), sets **`Ciao` mDNS**, and configures the **TELUS Security Child Bridge** in `%USERPROFILE%\.homebridge\config.json`.
4. **Configures automatic startup on every reboot:**
   - **With Administrator UAC:** registers the native **`Homebridge` Windows Service** and adds a local-subnet Windows Firewall rule (`remoteip=localsubnet profile=domain,private`) so iPhones on home Wi-Fi can pair immediately.
   - **Without Administrator rights (managed laptops):** automatically installs a silent launcher in your Windows **Startup folder** (`%APPDATA%\...\Startup\Homebridge-AutoStart.vbs`) so Homebridge starts automatically whenever you sign in.
5. Opens **`http://localhost:8581`** automatically in your browser.

> **Important:** Only leave **one** computer (either your MacBook Pro, your Windows PC, or your future NAS) actively running the same TELUS / Alarm.com login at a time so two servers do not compete for the same session or duplicate accessories in Apple Home.

---

## What Works in Apple Home (Current Setup)

| Category | Devices in Apple Home | How It Connects |
| :--- | :--- | :--- |
| **Security System** | Qolsys IQ Panel (`Stay`, `Away`, `Night`, `Off`) | `homebridge-node-alarm-dot-com` (WebSocket real-time updates) |
| **Doors, Windows & Locks** | Front Door Lock, Front Door, Garage Door, Patio Door, Washroom Window | `homebridge-node-alarm-dot-com` |
| **Climate & Safety** | Home Thermostat, Living Room & Basement Motion, Upstairs Smoke, Basement CO | `homebridge-node-alarm-dot-com` |
| **Camera / Doorbell Alerts** | Front Doorbell (`ADC-VDB105`), Backyard & Garage (`ADC-V723` / `ADC-V722W`), Panel Camera | Motion / doorbell event triggers via `homebridge-node-alarm-dot-com`; see [cameras.md](cameras.md) for live video options |
| **Smart TVs & Other Brands** | LG webOS, Samsung Tizen, Sony/Google TV, Roku, Govee, Kasa/Tapo, Vacuums, etc. | Install verified plugins in `http://localhost:8581` -> **Plugins** (enable **Child Bridge** per brand; add TVs in Apple Home via **+ > Add Accessory > More Options...**) |

---

## Restarting & Day-to-Day Operation

- **Turning your MacBook or PC off and back on:** You do **not** need to rerun any script. The background service starts Homebridge automatically on boot/login; within ~15–30 seconds of reconnecting to home Wi-Fi, all accessories come back online in Apple Home automatically.
- **Opening the dashboard anytime:** Visit **`http://localhost:8581`**.
- **Manual service controls (optional):**
  - macOS Terminal: `sudo hb-service restart` | `sudo hb-service stop` | `sudo hb-service start` | `hb-service logs`
  - Windows (Admin Command Prompt): `hb-service restart` | `hb-service stop` | `hb-service start` | `hb-service logs`

---

## Move to a NAS Later (24/7 Always-On Server)

While running on a MacBook Pro or Windows PC, accessories show *"No Response"* only when the computer is asleep, powered off, or away from home Wi-Fi. When you get a NAS (Synology, UGREEN, QNAP, TrueNAS, Unraid) with Docker:

1. Open `http://localhost:8581` -> **`...` (top-right) > Backup & Restore > Download Backup Archive** (`.tar.gz`).
2. Stop Homebridge on your laptop (`sudo hb-service stop` on macOS) so both machines do not share the same login simultaneously.
3. On the NAS, clone this repository (or point Portainer / Dockge at `https://github.com/JibrilAbdulkadir14/telus-apple-home.git`) and run [docker-compose.yml](docker-compose.yml):

   ```sh
   docker compose up -d
   ```
   *(Or `docker compose --profile cameras up -d` to also start **Scrypted** alongside Homebridge; see [cameras.md](cameras.md).)*

4. Open `http://<NAS-IPv4>:8581`, click **Restore from Backup**, and upload your `.tar.gz` archive—bringing all TELUS devices, TVs, and plugins over in one step.

---

## Troubleshooting

- **Homebridge paired in Apple Home, but the 15 accessories aren't showing:** You scanned the empty main bridge QR code instead of the **Child Bridge** QR code! In `http://localhost:8581`, go to **Plugins** -> click the **wrench icon (`Bridge Settings`)** on **`Homebridge Node Alarm Dot Com`** -> scan **that Child Bridge QR code** in **Apple Home > + > Add Accessory**.
- **Alarm.com login rejected (`No afg cookie` / invalid credentials) on TELUS:** Primary TELUS emails often use **My TELUS SSO**. Log into `https://www.alarm.com`, go to **Users > Manage Logins > + Add a Login**, create a dedicated secondary login (`Full Control`, using a second email without a `+` sign or a Gmail dot alias), set its standalone Alarm.com password, and use **that exact `Login Name`** in Homebridge. See [pair-qolsys.md](pair-qolsys.md) for 2FA cookie steps.
- **"Accessory Not Found" on Windows:** Ensure Windows Firewall allows `C:\Program Files\nodejs\node.exe` inbound from `localsubnet` on both `Domain` and `Private` profiles (handled automatically when you click **Yes** on the UAC prompt in `start-windows.ps1`), and disconnect any active corporate VPN.

---

## Repository Files & Validation

- [start-mac.command](start-mac.command) — 1-command automatic setup & auto-start launcher for macOS (MacBook Pro / Mac)
- [start-windows.ps1](start-windows.ps1) & [start-windows.cmd](start-windows.cmd) — 1-command automatic setup & auto-start launcher for Windows
- [pair-qolsys.md](pair-qolsys.md) — Step-by-step TELUS (`Alarm.com`) & local Qolsys pairing + Child Bridge QR guide
- [cameras.md](cameras.md) — Hardware & live-video guide for `ADC-V723`, `ADC-V722W`, and `ADC-VDB105` (`ADCVDB105`)
- [docker-compose.yml](docker-compose.yml) — Always-on NAS Docker Compose stack (Homebridge + optional Scrypted `cameras` profile)
- [setup-homebridge.mjs](setup-homebridge.mjs), [setup-lib.mjs](setup-lib.mjs), & [setup.test.mjs](setup.test.mjs) — Node CLI helper & unit tests (`npm test` / `npm run check`)

Only setup scripts and templates belong in this repository. Keep all passwords, `2FA` cookies, PIN codes, Homebridge `config.json` / `auth.json` files, and backups strictly in local runtime folders (`~/.homebridge`, `./homebridge-data`, `./scrypted-data`) outside Git.

## Primary References

- [Homebridge](https://homebridge.io/)
- [`homebridge-node-alarm-dot-com` on npm](https://www.npmjs.com/package/homebridge-node-alarm-dot-com)
- [`homebridge-qolsys` on npm (`Homebridge Qolsys Panel`)](https://www.npmjs.com/package/homebridge-qolsys)
- [Install Homebridge on macOS](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-macOS)
- [Install Homebridge on Windows](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Windows-10)
- [Install Homebridge on Docker (NAS)](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Docker)
