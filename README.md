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
1. Installs **Node.js LTS** automatically (`winget` first, with a direct **SHA-256-verified Node.js 24 LTS `.msi`** fallback if `winget` is unavailable) when Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, and **`homebridge-qolsys`** using Windows OS root certificates (`--use-system-ca`) when supported.
3. Detects your physical home Wi-Fi/Ethernet adapter (skipping VPN, WSL, Hyper-V, and VirtualBox `192.168.56.1` adapters), sets **`Ciao` mDNS**, and configures (or preserves) the **TELUS Security Child Bridge** in `%USERPROFILE%\.homebridge\config.json`.
4. **Configures automatic startup on every reboot:**
   - **With Administrator UAC:** pre-fetches `nssm.exe`, registers and verifies the native **`Homebridge` Windows Service** (inheriting your user `npm` plugin path and Windows CA store), and adds a local-subnet Windows Firewall rule (`remoteip=localsubnet profile=domain,private`) so iPhones on home Wi-Fi can pair immediately.
   - **Without Administrator rights (managed laptops):** automatically registers a silent launcher in your Windows **Startup folder** (`%APPDATA%\...\Startup\Homebridge-AutoStart.vbs`) or user logon **Scheduled Task** (`Homebridge-AutoStart`) and starts Homebridge immediately in the background.
5. Opens **`http://localhost:8581`** automatically in your browser.

### One-Time Windows Admin / Firewall Command (Fixes iPhone "No Response" on Windows)

Once you have temporary or full Administrator rights on your Windows PC, open normal **PowerShell** (Start -> type `PowerShell` under your regular Windows account) and run **one** of the commands below, then click **Yes** / enter Admin credentials on the Windows UAC prompt **once**:

- **Option A — Enable Windows Firewall for existing TELUS setup (MacBook can stay closed/off):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\telus-apple-home\start-windows.ps1"
  ```
- **Option B — Enable Windows Firewall AND pull any new Sony TV / Dyson pairings from MacBook (leave MacBook open on Wi-Fi for 30s):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\telus-apple-home\start-windows.ps1" -ResyncFromMac
  ```
- **Option C — Firewall-only command (if you or IT open a separate Administrator Command Prompt directly):**
  ```cmd
  netsh advfirewall firewall add rule name="Homebridge (Node.js)" dir=in action=allow program="C:\Program Files\nodejs\node.exe" remoteip=localsubnet profile=domain,private enable=yes & netsh advfirewall firewall add rule name="Homebridge mDNS (UDP 5353)" dir=in action=allow protocol=UDP localport=5353 remoteip=localsubnet profile=domain,private enable=yes & netsh advfirewall firewall add rule name="Homebridge HomeKit (Local Wi-Fi)" dir=in action=allow protocol=TCP localport=51000-59999,8581,8995-8999,48000 remoteip=localsubnet profile=domain,private enable=yes
  ```

Once approved that single time, Windows permanently saves the firewall rules—even after temporary Admin rights expire, your iPhone **Home** app will connect to Windows automatically whenever your MacBook lid is closed!

> **Important:** Windows includes the automatic **MacBook-First Standby Valve**—whenever your MacBook Pro wakes up on Wi-Fi, Windows pauses Homebridge within ~10 seconds so both computers never sign into Alarm.com at the same time.

---

## What Works in Apple Home (Current Setup)

| Category | Devices in Apple Home | How It Connects |
| :--- | :--- | :--- |
| **Security System** | Qolsys IQ Panel (`Stay`, `Away`, `Night`, `Off`) | `homebridge-node-alarm-dot-com` (WebSocket real-time updates) |
| **Doors, Windows & Locks** | Front Door Lock, Front Door, Garage Door, Patio Door, Washroom Window | `homebridge-node-alarm-dot-com` |
| **Climate & Safety** | Home Thermostat, Living Room & Basement Motion, Upstairs Smoke, Basement CO | `homebridge-node-alarm-dot-com` |
| **Camera / Doorbell Alerts** | Front Doorbell (`ADC-VDB105`), Backyard & Garage (`ADC-V723` / `ADC-V722W`), Panel Camera | Motion / doorbell event triggers via `homebridge-node-alarm-dot-com`; see [cameras.md](cameras.md) for live video options |
| **Sony Bravia TVs (Multi-TV)** | Power, Volume, HDMI Inputs, Apps (`Netflix`, `YouTube`, `Prime Video`, `Disney+`, `Apple TV`), iOS Control Center Remote | Auto-discovered on Wi-Fi via `homebridge-bravia-enhanced` in its own isolated **Sony Bravia TV Bridge** (`http://localhost:8999`) |
| **Dyson Smart Home** | Air Purifiers, Fans, Heaters & Humidifiers (`Pure Cool`, `Hot+Cool`, `Humidify+Cool`, `Big+Quiet`), Air Quality & Humidity | `homebridge-dyson-pure-cool` (`v2.12+`) in its own isolated **Dyson Smart Home Bridge** (2FA wizard at `http://localhost:48000`) |
| **Other Smart Brands** | LG webOS, Samsung Tizen, Roku, Govee, Kasa/Tapo, Vacuums, etc. | Install verified plugins in `http://localhost:8581` -> **Plugins** (enable **Child Bridge** per brand so TELUS Security stays 100% isolated) |

---

## Adding Sony Bravia TVs & Dyson Smart Home (Step-by-Step)

Both Sony Bravia (`Sony Bravia TV Bridge`) and Dyson (`Dyson Smart Home Bridge`) run in **their own isolated Child Bridges**, so your existing **TELUS / Alarm.com** login, 2FA cookie, and 15 security accessories are **never** modified or affected.

### Step 1 — Run on Your MacBook Pro (Primary)

1. **Turn on all your Sony TVs** first, and on each TV enable **Settings -> Network -> Remote Start -> On** (so Apple Home can wake the TV when it is off).
2. Open **Terminal** on your MacBook (`Cmd + Space` -> type `Terminal` -> press Enter) and run:

   ```sh
   bash <(curl -fsSL https://raw.githubusercontent.com/JibrilAbdulkadir14/telus-apple-home/main/start-mac.command)
   ```

3. Enter your **Mac login password** if prompted. The script automatically discovers all powered-on Sony Bravia TVs on your Wi-Fi and assigns each TV its own port (`8999`, `8998`, ...).

### Step 2 — Pair Your Sony TVs in Apple Home

1. Look at your Sony TV screen for the **4-digit PIN**, then open **`http://localhost:8999`** in your browser to enter that PIN (`http://localhost:8998` for TV #2).
   - *(Tip: If another Sony TV was off earlier, turn it on anytime and open **`http://localhost:8999`** -> **Discover TVs** tab to add it in one click, or rerun the command above.)*
2. On your iPhone **Home** app, tap **`+` -> Add Accessory -> More Options...**, tap each Sony TV, and enter the **8-digit Homebridge setup PIN** shown at the top of `http://localhost:8581`.

### Step 3 — Pair Your Dyson Wi-Fi Purifier / Fan / Heater

1. Make sure your Dyson is plugged in and connected to home Wi-Fi (visible in the **MyDyson** app).
2. Open **`http://localhost:48000`** on your computer and sign in once with your **MyDyson** email, password, and 2FA email code to display your Dyson's **Serial Number** and **Credentials** string.
3. Open **`http://localhost:8581` -> Plugins -> Dyson -> Settings**, paste your Dyson's **IP Address**, **Serial**, and **Credentials**, save, and restart the Dyson Child Bridge.
4. Click the **wrench icon (`Bridge Settings`)** on **Dyson** in `http://localhost:8581` -> **Plugins** and scan the **Dyson Smart Home Bridge** QR code in **Apple Home -> `+` -> Add Accessory**.

### Step 4 — Sync to Windows Secondary & Approve One-Time Firewall Rule

Whenever you have Administrator rights on your Windows PC (and want Windows to pull your latest MacBook pairings over Wi-Fi + permanently save the local Wi-Fi firewall rule for your iPhone), leave your MacBook open for 30 seconds and run this in Windows **PowerShell**:

```powershell
powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\telus-apple-home\start-windows.ps1" -ResyncFromMac
```

Click **Yes** on the one-time Windows UAC firewall prompt. Once saved, Windows keeps the firewall rule and pairings permanently—you never need Admin rights or to touch your MacBook on future startups.

---

## Restarting & Day-to-Day Operation

### MacBook Pro — Just Open Your MacBook and It Runs (`launchd` Verified)
Once [start-mac.command](start-mac.command) has been run once, Homebridge is registered in macOS at `/Library/LaunchDaemons/com.homebridge.server.plist` with both **`RunAtLoad = true`** and **`KeepAlive = true`**:
- **Opening the lid (wake from sleep):** You do **nothing**—don't open Terminal and don't open a browser. As soon as your MacBook wakes up and reconnects to your home Wi-Fi (~5–15 seconds), Homebridge reconnects in the background and all 15 TELUS devices come online on your iPhone automatically.
- **After a full Shut Down / Restart:** Turn your MacBook on and unlock the initial macOS login screen (required on FileVault-encrypted Macs to unlock your SSD). `launchd` immediately starts Homebridge silently in the background, and if Homebridge ever crashes `KeepAlive` restarts it automatically.
- **While the lid is closed (asleep) or away from home:** Devices in Apple Home simply pause (*"No Response"*) until you open your MacBook on home Wi-Fi again—you never have to re-scan QR codes.

### Windows PC — Automatic Boot / Sign-In Startup
Once [start-windows.ps1](start-windows.ps1) has been run once, Homebridge starts automatically via the Windows `Homebridge` Service (on boot) or `%APPDATA%\...\Startup\Homebridge-AutoStart.vbs` (on Windows sign-in) with zero scripts to rerun.

### Dashboard & Optional Manual Commands
- **Open settings anytime:** Visit **`http://localhost:8581`** in Safari, Chrome, or Edge.
- **Manual service controls (only if ever needed):**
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
