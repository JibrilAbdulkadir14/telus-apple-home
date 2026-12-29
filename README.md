# TELUS SmartHome Security in Apple Home (Homebridge)

Bring your **TELUS SmartHome Security** system (Qolsys IQ Panel, sensors, smart locks, thermostat, and smart home devices), **Sony Bravia TVs**, **Dyson Smart Home**, and **Whirlpool / Maytag Smart Washers & Dryers** into **Apple Home** using [Homebridge](https://homebridge.io/)—**with zero VirtualBox / VM required** on **macOS (MacBook Pro)** or **Windows**, strict **localhost-only sign-in & owner-only file read/write security**, automatic background startup after every reboot, and a 1-click backup path to an always-on **NAS** later.

> **Generic setup:** Each installation uses its owner's own Homebridge configuration and supported accounts. No credentials, IP addresses, serials, or pairing data are included in the repository.

---

## Security & Local Sign-In Architecture

Clone or download a reviewed revision, inspect the scripts, and run only the local copies from the repository directory. Do not pipe live internet downloads into Bash or PowerShell.

- **Local Computer Sign-In Required (`127.0.0.1` Only, Accessories Tab Preserved):** Homebridge UI (`http://localhost:8581`, with mandatory `auth: "form"` login and local Accessory Control enabled exclusively for same-machine loopback connections) and every guided pairing portal (`http://localhost:8999/pair`, `http://localhost:48000/pair`, `http://localhost:48001/pair`, `http://localhost:48002/pair`) bind strictly to `127.0.0.1` with loopback `Host` and `Origin` validation. No other phone, laptop, or guest on Wi-Fi can open your Homebridge dashboard, pairing websites, or unauthenticated HAP endpoints—you must be signed in on that computer.
- **Encrypted Bidirectional LAN Sync (`TCP 51825`, X25519 + AES-256-GCM):** MacBook Pro and Windows sync devices, Child Bridge pairings, Dyson purifiers, Whirlpool Washer & Dryer encrypted vaults, and Sony TV Functions automatically in both directions using mutual challenge-response authentication, ephemeral **X25519 ECDH** forward secrecy, **HKDF-SHA256** directional session keys, **AES-256-GCM** encryption, nonce replay protection, per-IP brute-force rate limiting, and a strict data-only file allowlist (blocking symlinks, path traversal, and executable/script extensions).
- **HomeKit-Only LAN Firewall:** On Windows, inbound firewall rules allow **only** encrypted Apple Home HAP Child Bridge & LAN Sync traffic (`TCP 51000-59999`) and discovery (`UDP 5353`, `UDP 51825`) on your private local network, blocking `8581`, `8998–8999`, `48000`, `48001`, and `48002` from the LAN.
- **Owner-Only Read/Write Rules:** Setup scripts enforce strict file system ACLs (`icacls /inheritance:r` granting access exclusively to the signed-in owner, `SYSTEM`, and `Administrators` on Windows; `umask 077` with `chmod 700` directories and `chmod 600` files on macOS) across `~/.homebridge` and local checkout files, and Whirlpool credentials are encrypted at rest with AES-256-GCM inside `plugin-persist`.
- **Private Backups:** Keep backups encrypted at rest and transfer them through a trusted encrypted channel or removable drive. No installer collects or transmits your provider password, session token, or MFA cookie.

---

## Full Setup — Set Up Everything (MacBook Primary + Windows Secondary)

### 1. Start on macOS (MacBook Pro / Mac — Primary, Zero Manual Downloads)

Open **Terminal** (`Cmd + Space` -> type `Terminal` -> press Enter) and paste this **single command**:

```sh
bash ./start-mac.command
```

What [start-mac.command](start-mac.command) does automatically:
1. Downloads, SHA-256-verifies, and installs **Node.js 24 LTS** if Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **[`homebridge-node-alarm-dot-com`](https://www.npmjs.com/package/homebridge-node-alarm-dot-com)** (TELUS / Alarm.com), **[`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys)** (local Qolsys Control4), **[`homebridge-bravia-enhanced`](https://www.npmjs.com/package/homebridge-bravia-enhanced)** (Sony Bravia TVs), **[`homebridge-dyson-pure-cool`](https://www.npmjs.com/package/homebridge-dyson-pure-cool)** (Dyson Smart Home with upgraded guided pairing UI), and bundled **`homebridge-whirlpool-laundry`** (Whirlpool, Maytag & KitchenAid Smart Washers & Dryers), locking UI/pairing servers to `127.0.0.1` and `~/.homebridge` to `chmod 700`/`600`.
3. Leaves your TELUS / Alarm.com login to your local Homebridge UI; existing configurations are preserved.
4. Registers the macOS **`launchd` background service** (`hb-service`) so Homebridge **starts automatically every time your MacBook turns on**, then opens **`http://localhost:8581`** in your browser.
5. Follow [Pair TELUS / Qolsys and Apple Home](pair-qolsys.md) to scan the **Child Bridge QR code** into Apple Home on your iPhone.

---

### 2. Start on Windows (Secondary Standby Valve — Zero Manual Downloads & Auto-Starts on Boot)

Open **PowerShell** (Start -> type `PowerShell`) on a Windows 10/11 PC connected to your home Wi-Fi/Ethernet and paste this **single command**:

```powershell
powershell -File .\start-windows.ps1
```

*(Or clone the repository and double-click [start-windows.cmd](start-windows.cmd).)*

What [start-windows.ps1](start-windows.ps1) does automatically:
1. Installs **Node.js LTS** automatically (`winget` first, with a direct **SHA-256-verified Node.js 24 LTS `.msi`** fallback if `winget` is unavailable) when Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, **`homebridge-qolsys`**, **`homebridge-bravia-enhanced`**, **`homebridge-dyson-pure-cool`** (with upgraded guided pairing UI), and bundled **`homebridge-whirlpool-laundry`** using Windows OS root certificates (`--use-system-ca`) when supported.
3. Optionally restores a trusted, locally transferred Homebridge backup, detects your physical home Wi-Fi/Ethernet adapter (skipping VPN, WSL, Hyper-V, and VirtualBox `192.168.56.1` adapters), sets **`Ciao` mDNS**, locks Homebridge UI & pairing portals to **`127.0.0.1`**, and enforces owner-only NTFS read/write ACLs on `%USERPROFILE%\.homebridge`.
4. Registers automatic startup via your Windows **Startup folder** (`%APPDATA%\...\Startup\Homebridge-AutoStart.vbs`) or user logon **Scheduled Task** (`Homebridge-AutoStart`), configures HomeKit-only local-subnet Windows Firewall rules (`TCP 51000-59999` & `UDP 5353`), and opens **`http://localhost:8581`** in your browser.

> **Important:** Windows includes the automatic **MacBook-First Standby Valve**—whenever your MacBook Pro wakes up on Wi-Fi, Windows pauses Homebridge within ~10 seconds so both computers never sign into Alarm.com at the same time.

---

## Sony Bravia TVs, Dyson & Whirlpool Laundry — Quick Scripts (Option A & Option B)

When **TELUS Security** is already set up, rerunning the scripts below **never modifies or touches** your TELUS / Alarm.com login, 2FA cookie, or configured security accessories—it **only** discovers/updates your isolated **Sony Bravia TV Bridge** (`http://localhost:8999/pair`), **Dyson Smart Home Bridge** (`http://localhost:48000/pair`), and **Whirlpool Laundry Bridge** (`http://localhost:48001/pair`).

- **Option A — Discover / update directly on each machine (MacBook can stay closed when updating Windows locally):**
  - **MacBook Pro:**
    ```sh
    bash ./start-mac.command
    ```
  - **Windows PC:**
    ```powershell
    powershell -File .\start-windows.ps1
    ```
    *(Or from local clone: `powershell -File "$env:USERPROFILE\telus-apple-home\start-windows.ps1"`)*

- **Option B — Add / pair on MacBook Pro first, then restore a trusted local backup on Windows:**
  - **1. MacBook Pro (Primary — discovers powered-on Sony TVs & configures Sony/Dyson/Whirlpool Child Bridges):**
    ```sh
    bash ./start-mac.command
    ```
  - **2. Windows PC (Secondary — restores a trusted local backup exported on Mac):**
    ```powershell
    powershell -File .\start-windows.ps1 -ResyncFromMac -BackupPath "C:\path\to\your\homebridge-backup.tar.gz"
    ```
    *(Or from local clone: `powershell -File "$env:USERPROFILE\telus-apple-home\start-windows.ps1" -ResyncFromMac -BackupPath "C:\path\to\your\homebridge-backup.tar.gz"`)*

### Family Room TELUS input and TV volume

[Mac remote and setup instructions](SONY-TELUS.md) · [Node script](sony-telus.cjs)

Use your Sony TV's active HDMI input for TELUS and test channel forwarding. The browser remote offers speaker sliders for both TVs. Sony installers no longer create HomeKit fan or lamp volume tiles.

### Optional — Individual Sony Bravia Navigation, Volume, Mute & Playback Buttons in Apple Home

By default, iPhone / iPad **Control Center → Remote** already gives you D-pad navigation, Play/Pause, Back, and physical side-button volume. If you **also** want clickable individual buttons (**`Nav Up`**, **`Nav Down`**, **`Nav Left`**, **`Nav Right`**, **`Select OK`**, **`Back`**, **`Home Menu`**, **`Exit`**, **`Volume Up`**, **`Volume Down`**, **`Mute Toggle`**, **`Play`**, **`Pause`**, **`Stop`**, **`Rewind`**, **`Fast Forward`**, **`Previous Track`**, **`Next Track`**) and a **`<TV Name> Mute` switch** directly inside the **Apple Home** app (Mac, iPhone, iPad, and Siri), run:

- **MacBook Pro (Primary):**
  ```sh
  bash ./sony-buttons-mac.command
  ```
  *(Pass `--disable` anytime to turn the extra tiles off: `./sony-buttons-mac.command --disable`)*

- **Windows PC (Secondary):**
  ```powershell
  powershell -File .\sony-buttons-windows.ps1
  ```
  *(Pass `-Disable` anytime to turn the extra tiles off: `powershell -File .\sony-buttons-windows.ps1 -Disable`)*

After running on your Primary machine, open **Apple Home → `+` → Add Accessory → More Options...**, tap **`<TV Name> Mute`** and **`<TV Name> Functions`**, and enter the **8-digit Homebridge setup PIN** from `http://localhost:8581`. Your **TELUS Security** login, 2FA cookie, and 15 security devices are never touched.

---

## What Works in Apple Home (Current Setup)

| Category | Devices in Apple Home | How It Connects |
| :--- | :--- | :--- |
| **Security System** | Qolsys IQ Panel (`Stay`, `Away`, `Night`, `Off`) | `homebridge-node-alarm-dot-com` (WebSocket real-time updates) |
| **Doors, Windows & Locks** | Front Door Lock, Front Door, Garage Door, Patio Door, Washroom Window | `homebridge-node-alarm-dot-com` |
| **Climate & Safety** | Home Thermostat, Living Room & Basement Motion, Upstairs Smoke, Basement CO | `homebridge-node-alarm-dot-com` |
| **Cameras & Video Doorbell** | Live Video Tiles (`ADC-V723`, `ADC-V722W`) + Doorbell Picture-in-Picture Popups (`ADC-VDB105`) & Motion Alerts | Native built-in Janus WebRTC (`werift` + `ffmpeg-for-homebridge`) & snapshot streaming inside `TELUS Security Bridge` (zero Docker/NAS required); see [cameras.md](cameras.md) |
| **Sony Bravia TVs (Multi-TV)** | Power, Volume, HDMI Inputs, Apps (`Netflix`, `YouTube`, `Prime Video`, `Disney+`, `Apple TV`), iOS Control Center Remote | Auto-discovered on Wi-Fi via `homebridge-bravia-enhanced` in its own isolated **Sony Bravia TV Bridge** (localhost-only pairing at `http://localhost:8999/pair`) |
| **Dyson Smart Home** | Air Purifiers, Fans, Heaters & Humidifiers (`Pure Cool`, `Hot+Cool`, `Humidify+Cool`, `Big+Quiet`), Air Quality & Humidity | `homebridge-dyson-pure-cool` in its own isolated **Dyson Smart Home Bridge** (1-click OTP + auto-IP pairing at `http://localhost:48000/pair`) |
| **Whirlpool / Maytag Laundry** | Smart Washers & Dryers (Active/Idle tile with live cycle countdown timer, Door Open/Closed sensor, Cycle Complete iPhone/Watch alert, Dryer Drum Light) | Bundled `homebridge-whirlpool-laundry` (supports both 6th Sense Cloud & AWS IoT models) in its own isolated **Whirlpool Laundry Bridge** (`http://localhost:48001/pair`) |
| **Peloton Smart Bike** | Active Ride Occupancy Sensor (with post-ride fan cooldown hold to auto-trigger Dyson fans/lights) & Ride Complete notification sensor | Bundled `homebridge-peloton-bike` (Auth0 PKCE + token refresh & AES-256-GCM vault) in its own isolated **Peloton Smart Bike Bridge** (`http://localhost:48003/pair`) |
| **Other Smart Brands** | LG webOS, Samsung Tizen, Roku, Govee, Kasa/Tapo, Vacuums, etc. | Install verified plugins in `http://localhost:8581` -> **Plugins** (enable **Child Bridge** per brand so TELUS Security stays 100% isolated) |

---

## Guided Pairing Portals — Sony Bravia, Dyson & Whirlpool Washer/Dryer

Sony Bravia (`Sony Bravia TV Bridge`), Dyson (`Dyson Smart Home Bridge`), and Whirlpool (`Whirlpool Laundry Bridge`) each run in **their own isolated Child Bridges**, and all three use the **same guided localhost pairing experience** (`127.0.0.1` only), so your existing **TELUS / Alarm.com** login, 2FA cookie, and configured security accessories are **never** modified or affected.

### Step 1 — Run Setup on Your Computer

1. **Turn on your Sony TVs** first, and on each TV enable **Settings -> Network -> Remote Start -> On** (so Apple Home can wake the TV when it is off).
2. Run the setup command for your OS:
   - **macOS (Primary):** `bash ./start-mac.command`
   - **Windows (Secondary / Standalone):** `powershell -File .\start-windows.ps1`

### Step 2 — Pair Your Sony TVs (`http://localhost:8999/pair`)

1. Look at your Sony TV screen for the **4-digit PIN**, then open **`http://localhost:8999/pair?tv=<Your%20TV%20Name>`** on that computer to enter the PIN (`http://localhost:8998/pair` for TV #2).
2. On your iPhone **Home** app, tap **`+` -> Add Accessory -> More Options...**, tap each Sony TV, and enter the **8-digit Homebridge setup PIN** shown in `http://localhost:8581` (after signing in locally).

### Step 3 — Pair Your Dyson Automatically (`http://localhost:48000/pair`)

1. Make sure your Dyson is plugged in and connected to home Wi-Fi (visible in the **MyDyson** app).
2. Open **`http://localhost:48000/pair`** on your computer, enter your **MyDyson** email to receive a 6-digit code, type the 6 digits + password, and click **Pair Dyson Automatically**—the portal automatically discovers your Dyson's Wi-Fi IP over local MQTT, saves the configuration to Homebridge, and loads the accessory with zero copy-pasting.
3. In **`http://localhost:8581` -> Plugins -> Dyson -> Bridge Settings (wrench icon)**, scan the **Dyson Smart Home Bridge** QR code in **Apple Home -> `+` -> Add Accessory**.

### Step 4 — Pair Your Whirlpool / Maytag Washer & Dryer (`http://localhost:48001/pair`)

1. Make sure your Washer and Dryer are connected to Wi-Fi in the **Whirlpool** or **Maytag** mobile app.
2. Open **`http://localhost:48001/pair`** on your computer, choose your brand (`Whirlpool`, `Maytag`, or `KitchenAid`) and region (`North America` or `Europe`), enter your account email and password, and click **Pair Washer & Dryer**.
   - Credentials are encrypted locally with AES-256-GCM inside `~/.homebridge/plugin-persist/homebridge-whirlpool-laundry/` and never written to `config.json`.
   - Both **6th Sense Cloud** and newer **AWS IoT** washers and dryers are discovered automatically and appear live on the page with cycle state, countdown minutes, and door status.
3. In **`http://localhost:8581` -> Plugins -> Whirlpool Laundry -> Bridge Settings (wrench icon)**, scan the **Whirlpool Laundry Bridge** QR code in **Apple Home -> `+` -> Add Accessory**.

### Step 4b — Pair Your Peloton Bike (`http://localhost:48003/pair`)

1. Open **`http://localhost:48003/pair`** on your computer and sign in with your Peloton email & password (or paste a Bearer/Refresh token if your Peloton account uses Apple/Google SSO).
   - Tokens are encrypted locally with AES-256-GCM inside `~/.homebridge/plugin-persist/homebridge-peloton-bike/`, automatically refreshed before expiry, and synced automatically between MacBook & Windows.
2. In **`http://localhost:8581` -> Plugins -> Peloton Bike -> Bridge Settings (wrench icon)**, scan the **Peloton Smart Bike Bridge** QR code in **Apple Home -> `+` -> Add Accessory**.
3. *(Optional Apple Home Automation):* In **Apple Home -> Automation -> `+` -> A Sensor Detects Something**, select **`Peloton Bike Active` -> Detects Occupancy** to automatically turn on your **Dyson** fan whenever you start a ride (and turn it off automatically after the 2-minute post-ride cooldown)!

### Step 5 — Automatic Encrypted Bidirectional Sync (MacBook ↔ Windows)

Once both computers share the same 256-bit `HBSYNC1-...` key (one-time link), **any device, plugin, Dyson, Whirlpool Washer/Dryer, or Sony TV Function added on EITHER MacBook OR Windows syncs automatically** in the background while keeping OS-specific network bindings (`Wi-Fi` vs `en0`) and `127.0.0.1` security intact.

1. **One-Time Key Link (run once to pair MacBook & Windows):**
   - On Windows PowerShell, print your local sync token:
     ```powershell
     powershell -File .\sync-homebridge.ps1 -ShowToken
     ```
   - On MacBook Terminal, link with that token and sync immediately:
     ```sh
     bash ./sync-homebridge.command --pair "HBSYNC1-..."
     ```
   *(Or open `http://localhost:48002/pair` locally on either computer.)*

2. **Instant On-Demand Sync Anytime (e.g., right after adding Whirlpool Washer & Dryer, Dyson, or Sony TV Functions):**
   - **MacBook Pro:**
     ```sh
     bash ./sync-homebridge.command
     ```
   - **Windows PC:**
     ```powershell
     powershell -File .\sync-homebridge.ps1
     ```

*(Offline air-gapped `.tar.gz` backup restore remains supported via `powershell -File .\start-windows.ps1 -ResyncFromMac -BackupPath "C:\path\to\your\homebridge-backup.tar.gz"`.)*

---

## Trusted local backup transfer (Mac to Windows)

1. On the primary Mac, open the local Homebridge UI at `http://localhost:8581` and export your own backup using Backup & Restore.
2. Connect a private encrypted removable drive or use another trusted encrypted transfer method. From your reviewed local checkout run:

   ```sh
   bash ./prepare-trusted-backup.command "$HOME/Downloads/homebridge-backup-example.tar.gz" "/Volumes/YourEncryptedDrive"
   ```

3. On Windows, copy the backup **and** its matching `.sha256` sidecar to a private local folder, then run:

   ```powershell
   powershell -File .\start-windows.ps1 -ResyncFromMac -BackupPath "C:\path\to\homebridge-backup-example.tar.gz"
   ```

The checksum confirms the archive matches the trusted checksum; it is not a signature. Only use an archive and checksum you personally created. Keep backups off GitHub and delete redundant copies when no longer needed. The primary/standby logic is unchanged.

## Restarting & Day-to-Day Operation

### MacBook Pro — Just Open Your MacBook and It Runs (`launchd` Verified)
Once [start-mac.command](start-mac.command) has been run once, Homebridge is registered in macOS at `/Library/LaunchDaemons/com.homebridge.server.plist` with both **`RunAtLoad = true`** and **`KeepAlive = true`**:
- **Opening the lid (wake from sleep):** You do **nothing**—don't open Terminal and don't open a browser. As soon as your MacBook wakes up and reconnects to your home Wi-Fi (~5–15 seconds), Homebridge reconnects in the background and your configured TELUS devices come online on your iPhone automatically.
- **After a full Shut Down / Restart:** Turn your MacBook on and unlock the initial macOS login screen (required on FileVault-encrypted Macs to unlock your SSD). `launchd` immediately starts Homebridge silently in the background, and if Homebridge ever crashes `KeepAlive` restarts it automatically.
- **While the lid is closed (asleep) or away from home:** Devices in Apple Home simply pause (*"No Response"*) until you open your MacBook on home Wi-Fi again—you never have to re-scan QR codes.

### Windows PC — Automatic Boot / Sign-In Startup
Once [start-windows.ps1](start-windows.ps1) has been run once, Homebridge starts automatically via the Windows `Homebridge` Service (on boot) or `%APPDATA%\...\Startup\Homebridge-AutoStart.vbs` (on Windows sign-in) with zero scripts to rerun.

### Dashboard & Optional Manual Commands
- **Open settings anytime (on the local computer only):** Visit **`http://localhost:8581`** in Safari, Chrome, or Edge and sign in with your local Homebridge account.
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

4. Use an SSH local tunnel (`ssh -L 8581:127.0.0.1:8581 <nas-user>@<NAS-IPv4>`) or local NAS browser to open `http://localhost:8581`, click **Restore from Backup**, and upload your `.tar.gz` archive—bringing all TELUS devices, TVs, Dyson, and Whirlpool appliances over in one step.

---

## Troubleshooting

- **Homebridge paired in Apple Home, but the 15 accessories aren't showing:** You scanned the empty main bridge QR code instead of the **Child Bridge** QR code! In `http://localhost:8581`, go to **Plugins** -> click the **wrench icon (`Bridge Settings`)** on **`Homebridge Node Alarm Dot Com`** -> scan **that Child Bridge QR code** in **Apple Home > + > Add Accessory**.
- **Alarm.com login rejected (`No afg cookie` / invalid credentials) on TELUS:** Primary TELUS emails often use **My TELUS SSO**. Log into `https://www.alarm.com`, go to **Users > Manage Logins > + Add a Login**, create a dedicated secondary login (`Full Control`, using a second email without a `+` sign or a Gmail dot alias), set its standalone Alarm.com password, and use **that exact `Login Name`** in Homebridge. See [pair-qolsys.md](pair-qolsys.md) for 2FA cookie steps.
- **"Accessory Not Found" on Windows:** Ensure Windows Firewall allows `Homebridge HomeKit (Local Wi-Fi)` (`TCP 51000-59999`) and `Homebridge mDNS (UDP 5353)` inbound from `localsubnet` on `Domain` and `Private` profiles (handled automatically when you click **Yes** on the UAC prompt in `start-windows.ps1`), and disconnect any active corporate VPN.

---

## Repository Files & Validation

- [start-mac.command](start-mac.command) — 1-command automatic setup & auto-start launcher for macOS (MacBook Pro / Mac)
- [start-windows.ps1](start-windows.ps1) & [start-windows.cmd](start-windows.cmd) — 1-command automatic setup & auto-start launcher for Windows
- [lan-sync.cjs](lan-sync.cjs), [mac-sync-daemon.cjs](mac-sync-daemon.cjs), [sync-homebridge.command](sync-homebridge.command), & [sync-homebridge.ps1](sync-homebridge.ps1) — Bidirectional X25519 + AES-256-GCM encrypted LAN sync daemon, localhost pairing portal (`http://localhost:48002/pair`), and 1-command sync CLI for MacBook & Windows
- [plugins/homebridge-whirlpool-laundry](plugins/homebridge-whirlpool-laundry/index.js) — Bundled Whirlpool, Maytag & KitchenAid Smart Washer & Dryer Child Bridge plugin with AES-256-GCM credential vault and localhost pairing UI (`http://localhost:48001/pair`)
- [plugins/dyson-pair-ui](plugins/dyson-pair-ui/credentials-generator-website.js) — Guided localhost-only Dyson OTP + automatic MQTT IP pairing portal (`http://localhost:48000/pair`)
- [sony-buttons-mac.command](sony-buttons-mac.command) & [sony-buttons-windows.ps1](sony-buttons-windows.ps1) — Optional 1-command installers to expose individual Sony Bravia Navigation, Volume buttons, Mute, and Playback buttons directly in Apple Home (macOS & Windows)
- [pair-qolsys.md](pair-qolsys.md) — Step-by-step TELUS (`Alarm.com`) & local Qolsys pairing + Child Bridge QR guide
- [cameras.md](cameras.md) — Hardware & live-video guide for `ADC-V723`, `ADC-V722W`, and `ADC-VDB105` (`ADCVDB105`)
- [docker-compose.yml](docker-compose.yml) — Always-on NAS Docker Compose stack (Homebridge + bundled Whirlpool plugin + optional Scrypted `cameras` profile)
- [setup-homebridge.mjs](setup-homebridge.mjs), [setup-lib.mjs](setup-lib.mjs), & [setup.test.mjs](setup.test.mjs) — Node CLI helper & unit tests (`npm test` / `npm run check`)
- [status.py](status.py) & [tests/test_status.py](tests/test_status.py) — Read-only Python health & MacBook/Windows Standby Valve status inspector (`python status.py` / `python -m unittest discover -s tests -v`)

Only setup scripts and templates belong in this repository. Keep all passwords, `2FA` cookies, PIN codes, Homebridge `config.json` / `auth.json` files, and backups strictly in local runtime folders (`~/.homebridge`, `./homebridge-data`, `./scrypted-data`) outside Git.

## Primary References

- [Homebridge](https://homebridge.io/)
- [`homebridge-node-alarm-dot-com` on npm](https://www.npmjs.com/package/homebridge-node-alarm-dot-com)
- [`homebridge-qolsys` on npm (`Homebridge Qolsys Panel`)](https://www.npmjs.com/package/homebridge-qolsys)
- [Install Homebridge on macOS](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-macOS)
- [Install Homebridge on Windows](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Windows-10)
- [Install Homebridge on Docker (NAS)](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Docker)
