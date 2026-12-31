# TELUS SmartHome Security, Live Cameras & Smart Appliances in Apple Home

Bring your **TELUS SmartHome Security** system (Qolsys IQ Panel, sensors, smart locks, garage doors, and thermostat), **Live TELUS Outdoor Cameras & Video Doorbell** (`ADC-V723`, `ADC-V722W`, `ADC-VDB105`), **Sony Bravia TVs** (with TELUS Optik TV HDMI-CEC remote controls), **Dyson Smart Home**, **Whirlpool / Maytag Smart Washers & Dryers**, and **Peloton Smart Bike** into **Apple Home** using [Homebridge](https://homebridge.io/)—**with zero VirtualBox / VM required** on **macOS (MacBook Pro)** or **Windows**, encrypted **MacBook ↔ Windows ↔ NAS bidirectional sync**, strict **localhost-only sign-in & owner-only file ACLs**, and a turnkey **24/7 Always-On NAS Docker setup** so your computers never have to stay awake.

> **Generic setup:** Each installation uses its owner's own Homebridge configuration and supported accounts. No credentials, IP addresses, serials, or pairing data are included in the repository.

---

## Security & Local Sign-In Architecture

Clone or download a reviewed revision, inspect the scripts, and run only the local copies from the repository directory. Do not pipe live internet downloads into Bash or PowerShell.

- **Local Computer Sign-In Required (`127.0.0.1` Only, Accessories Tab Preserved):** Homebridge UI (`http://localhost:8581`, with mandatory `auth: "form"` login and local Accessory Control enabled exclusively for same-machine loopback connections) and every guided pairing portal (`http://localhost:8999/pair`, `http://localhost:48000/pair`, `http://localhost:48001/pair`, `http://localhost:48002/pair`, `http://localhost:48003/pair`) bind strictly to `127.0.0.1` with loopback `Host` and `Origin` validation. No other phone, laptop, or guest on Wi-Fi can open your Homebridge dashboard, pairing websites, or unauthenticated HAP endpoints—you must be signed in on that computer.
- **Encrypted Bidirectional LAN Sync (`TCP 51825`, X25519 + AES-256-GCM):** MacBook Pro, Windows, and NAS nodes sync devices, Child Bridge pairings, Dyson purifiers, Whirlpool Washer & Dryer encrypted vaults, Peloton Bike encrypted vaults, and Sony TV Functions automatically using mutual challenge-response authentication, ephemeral **X25519 ECDH** forward secrecy, **HKDF-SHA256** directional session keys, **AES-256-GCM** encryption, nonce replay protection, per-IP brute-force rate limiting, and a strict data-only file allowlist (blocking symlinks, path traversal, and executable/script extensions).
- **Zero-Disk In-Memory Camera Streaming:** Live TELUS camera feeds ([plugins/telus-camera-stream/adc-camera-streamer.cjs](plugins/telus-camera-stream/adc-camera-streamer.cjs)) stream purely in RAM over loopback UDP (`127.0.0.1`) to HomeKit SRTP—writing **0 bytes** of video or `.sdp` files to your computer's storage, while recorded motion clips remain stored in TELUS SmartHome Cloud.
- **HomeKit-Only LAN Firewall:** On Windows, inbound firewall rules allow **only** encrypted Apple Home HAP Child Bridge & LAN Sync traffic (`TCP 51000-59999`) and discovery (`UDP 5353`, `UDP 51825`) on your private local network, blocking `8581`, `8998–8999`, `48000`, `48001`, `48002`, and `48003` from the LAN.
- **Owner-Only Read/Write Rules:** Setup scripts enforce strict file system ACLs (`icacls /inheritance:r` granting access exclusively to the signed-in owner, `SYSTEM`, and `Administrators` on Windows; `umask 077` with `chmod 700` directories and `chmod 600` files on macOS/Linux) across `~/.homebridge` and local checkout files, and both Whirlpool and Peloton credentials are encrypted at rest with AES-256-GCM inside `plugin-persist`.

---

## What Works in Apple Home

| Category | Devices in Apple Home | How It Connects |
| :--- | :--- | :--- |
| **Security System** | Qolsys IQ Panel (`Stay`, `Away`, `Night`, `Off`) | `homebridge-node-alarm-dot-com` (WebSocket real-time updates) |
| **Doors, Windows & Locks** | Front Door Lock, Front Door, Garage Door, Patio Door, Windows | `homebridge-node-alarm-dot-com` |
| **Climate & Safety** | Home Thermostat (Fahrenheit/Celsius auto-healed), Motion, Smoke & CO Detectors | `homebridge-node-alarm-dot-com` |
| **Live Cameras & Doorbell** | Live Video Feeds (`ADC-V723`, `ADC-V722W`, `ADC-VDB750` native Janus WebRTC) + Doorbell Chimes, Motion & PiP Popups (`ADC-VDB750` live video; legacy SkyBell `ADC-VDB105` snapshot fallback) | Native built-in streamer (`werift` + `ffmpeg-for-homebridge`) sharing the single `TELUS Security Bridge` login (zero Docker/NAS required for live feeds); see [cameras.md](cameras.md) |
| **Sony Bravia TVs + Optik TV** | Power, Volume, HDMI Inputs, Apps (`Netflix`, `YouTube`, `Prime Video`, `Disney+`, `Apple TV`), IRCC & HDMI-CEC Optik Cable Box Controls | Auto-discovered via `homebridge-bravia-enhanced` in its own isolated **Sony Bravia TV Bridge** (`http://localhost:8999/pair`); see [SONY-TELUS.md](SONY-TELUS.md) |
| **Dyson Smart Home** | Air Purifiers, Fans, Heaters & Humidifiers (`Pure Cool`, `Hot+Cool`, `Humidify+Cool`, `Big+Quiet`), Air Quality & Humidity | `homebridge-dyson-pure-cool` in its own isolated **Dyson Smart Home Bridge** (1-click OTP + local MQTT IP discovery at `http://localhost:48000/pair`) |
| **Whirlpool / Maytag Laundry** | Smart Washers & Dryers (Active/Idle tile with live cycle countdown timer, Door Open/Closed sensor, Cycle Complete iPhone/Watch alert, Dryer Drum Light) | Bundled `homebridge-whirlpool-laundry` (`6th Sense` + `AWS IoT` SigV4 MQTT, AES-256-GCM vault) in its own isolated **Whirlpool Laundry Bridge** (`http://localhost:48001/pair`) |
| **Peloton Smart Bike & Entertainment** | **Peloton Netflix**, **Peloton Disney+**, **Peloton YouTube** & **Peloton Home** 1-tap command tiles, **Peloton Screen** Remote/Input switcher, **Peloton Live Screen** camera feed, plus Active Ride Occupancy Sensor (with post-ride Dyson fan cooldown) & Ride Complete sensor | Bundled `homebridge-peloton-bike` (Google Platform-Tools for Wireless debugging + `Auth0 PKCE` & AES-256-GCM vault) in its own isolated **Peloton Smart Bike Bridge** (`http://localhost:48003/pair`) |
| **MacBook Pro & Windows PC** | Live Awake/Asleep Switch Tiles, `MacBook Pro Active` & `Windows PC Active` Occupancy Sensors, Wake-on-LAN, and safe Lock/Sleep controls | Bundled `homebridge-computer-control` (auto-discovers IPs & MACs from Standby Valve, LAN Sync & ARP) in its own isolated **Computers Bridge** (`http://localhost:48004/pair`) |
| **Other Smart Brands** | LG webOS, Samsung Tizen, Roku, Govee, Kasa/Tapo, Robot Vacuums, etc. | Install verified plugins in `http://localhost:8581` -> **Plugins** (enable **Child Bridge** per brand so TELUS Security stays 100% isolated) |

---

## Full Setup — One-Command Master Installer (`setup_all.py`)

### Recommended: Install & Configure Everything in 1 Command (macOS, Windows, or Linux/NAS)

Clone this repository and run [setup_all.py](setup_all.py)—it automatically detects **macOS**, **Windows**, or **Linux/NAS Docker** and sets up **every single integration in one shot** (Node.js 24 LTS, Homebridge, TELUS Security, Live Outdoor Cameras via `werift` + `FFmpeg`, Sony Bravia TVs + individual Remote Function & Mute tiles, Dyson, Whirlpool Washer & Dryer, Peloton Smart Bike, Encrypted Bidirectional Sync, Standby Valve, `127.0.0.1` security hardening, and reboot auto-start):

```sh
git clone <your-repo-url> telus-apple-home
cd telus-apple-home
python3 setup_all.py
```

*(On Windows PowerShell where Python is `python`: run `python .\setup_all.py`. Setting up a 2nd computer or 24/7 NAS? Pass `--pair-sync "HBSYNC1-..."` on the same command to pull all paired devices and encrypted vaults automatically: `python3 setup_all.py --pair-sync "HBSYNC1-..."`.)*

---

### Or Run the OS-Specific Scripts Directly

#### 1. Start on macOS (MacBook Pro / Mac — Primary, Zero Manual Downloads)

Open **Terminal** (`Cmd + Space` -> type `Terminal` -> press Enter) and run:

```sh
bash ./start-mac.command
```

What [start-mac.command](start-mac.command) does automatically:
1. Downloads, SHA-256-verifies, and installs **Node.js 24 LTS** if Node 20+ is not already installed.
2. Installs **Homebridge**, **Homebridge UI**, **`homebridge-node-alarm-dot-com`**, **`homebridge-qolsys`**, **`homebridge-bravia-enhanced`**, **`homebridge-dyson-pure-cool`** (with 1-click OTP pairing UI), **`werift`** + **`ffmpeg-for-homebridge`** (native TELUS live camera streaming), bundled **`homebridge-whirlpool-laundry`**, and bundled **`homebridge-peloton-bike`**, locking UI/pairing servers to `127.0.0.1` and `~/.homebridge` to `chmod 700`/`600`.
3. Starts the background **Encrypted LAN Sync daemon** (`mac-sync-daemon.cjs`) and registers the macOS **`launchd` service** (`hb-service`) so Homebridge starts automatically whenever your MacBook wakes up or reboots.
4. Follow [pair-qolsys.md](pair-qolsys.md) to scan the **Child Bridge QR codes** into Apple Home on your iPhone.

---

#### 2. Start on Windows (Secondary Standby Failover — Auto-Starts on Boot)

Open **PowerShell** on a Windows 10/11 PC connected to home Wi-Fi/Ethernet and run:

```powershell
powershell -File .\start-windows.ps1
```

*(Or double-click [start-windows.cmd](start-windows.cmd).)*

What [start-windows.ps1](start-windows.ps1) does automatically:
1. Installs **Node.js LTS** (`winget` or SHA-256-verified `.msi`), **Homebridge**, **Homebridge UI**, all TELUS / Sony / Dyson / Whirlpool / Peloton plugins, and **`werift` + `ffmpeg-for-homebridge`** live camera streaming using Windows OS root certificates (`--use-system-ca`).
2. Detects your physical Wi-Fi/Ethernet adapter (skipping VPN, WSL, Hyper-V, and VirtualBox adapters), sets **`Ciao` mDNS** + native Windows `dnsapi.dll` mDNS advertisement, locks all web portals to **`127.0.0.1`**, and applies owner-only NTFS ACLs on `%USERPROFILE%\.homebridge`.
3. Registers automatic startup (`Homebridge-AutoStart.vbs` / Scheduled Task), sets HomeKit-only local-subnet Windows Firewall rules (`TCP 51000-59999`, `UDP 5353`, `UDP 51825`), and runs the **MacBook-First Standby Valve**—pausing Windows Homebridge within ~10s whenever your MacBook wakes up and taking over ~30s after your MacBook sleeps so both computers never double-login to Alarm.com.

---

## Guided Localhost Pairing Portals (`127.0.0.1` Only)

Each brand runs inside its **own isolated Child Bridge**, so adding or updating TVs, Dyson, Whirlpool, or Peloton **never** modifies or touches your TELUS Security login, 2FA cookie, or security sensors.

1. **Sony Bravia TVs (`http://localhost:8999/pair`):** Turn on your Sony TVs (`Settings -> Network -> Remote Start -> On`), enter the 4-digit TV PIN at `http://localhost:8999/pair` (`:8998/pair` for TV #2), and add the TVs in **Apple Home -> `+` -> Add Accessory -> More Options...**.
   - **Optional Individual Remote & Cable Box Buttons:** Run `bash ./sony-buttons-mac.command` (macOS) or `powershell -File .\sony-buttons-windows.ps1` (Windows) to expose `Nav Up/Down/Left/Right`, `Select OK`, `Back`, `Home Menu`, `Volume`, `Mute`, and `Play/Pause` tiles in Apple Home. *(Note: HDMI-CEC-enabled Optik boxes forward Sony remote keys automatically; older non-CEC boxes ignore HDMI-CEC keys in firmware—see [SONY-TELUS.md](SONY-TELUS.md).)*
2. **Dyson Smart Home (`http://localhost:48000/pair`):** Enter your MyDyson email + 6-digit OTP + password and click **Pair Dyson Automatically**—auto-discovers your Dyson's local MQTT IP and saves credentials with zero copy-pasting. Scan the **Dyson Smart Home Bridge** QR code in `http://localhost:8581` -> **Plugins**.
3. **Whirlpool / Maytag Washer & Dryer (`http://localhost:48001/pair`):** Choose `Whirlpool`, `Maytag`, or `KitchenAid`, sign in once (encrypted with AES-256-GCM inside `plugin-persist/homebridge-whirlpool-laundry/`), and scan the **Whirlpool Laundry Bridge** QR code in `http://localhost:8581` -> **Plugins**.
4. **Peloton Smart Bike — Netflix, Disney+, YouTube & Live Screen (`http://localhost:48003/pair`):**
   - **Touchscreen Entertainment & Live Screen (Wireless ADB):** On the computer running Homebridge, install [Google Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools). On macOS, put the extracted `adb` binary in `~/.local/bin/adb` so the service can find it even when Terminal is closed. If you extracted the ZIP in Downloads, run:

     ```bash
     mkdir -p "$HOME/.local/bin"
     install -m 755 "$HOME/Downloads/platform-tools/adb" "$HOME/.local/bin/adb"
     "$HOME/.local/bin/adb" version
     ```

   - **Pair once:** On the Peloton, enable **Developer options → Wireless debugging**, then open **Pair device with pairing code**. In Terminal on the Homebridge host, run `adb pair IP:PAIRING_PORT` (on macOS use `"$HOME/.local/bin/adb"` if needed). Replace `IP:PAIRING_PORT` with the address in the popup, and enter the six-digit code when prompted.
   - **Connect and verify:** Close the pairing popup and use the **IP address & port** on the main **Wireless debugging** screen. Enter the IP and connection port separately at `http://localhost:48003/pair`, then select **Connect Peloton Screen → Preview Live Screen**.
   - **If the setup page times out:** Check the current connection port on the Peloton because it can change after a restart. If your computer is listed under **Paired devices**, reuse the pairing. Run `adb connect IP:CONNECTION_PORT` and `adb devices -l` on the Homebridge host to verify the device is reachable. If Terminal connects but the page times out, update the plugin from this repository and check that Homebridge can find the Platform-Tools binary.
   - **Active Ride Detection:** Sign in with your Peloton email & password (or Bearer/Refresh token for SSO accounts; encrypted with AES-256-GCM inside `plugin-persist/homebridge-peloton-bike/`), then scan the **Peloton Smart Bike Bridge** QR code in `http://localhost:8581` -> **Plugins**. Create an Apple Home Automation (`Peloton Bike Active -> Detects Occupancy`) to turn on your **Dyson** fan automatically when a ride starts and turn it off after the 2-minute post-ride cooldown.
5. **MacBook Pro & Windows PC (`http://localhost:48004/pair`):** Zero-login auto-discovery! Exposes **MacBook Pro** and **Windows PC** tiles + Occupancy Sensors in an isolated **Computers Bridge** (tap **On** for Wake-on-LAN; tap **Off** to lock/sleep; scan the **Computers Bridge** QR code in `http://localhost:8581` -> **Plugins**).
6. **TELUS Live Cameras (`Outdoor Cameras` & `Video Doorbell`):** Automatically attached inside your existing **TELUS Security Bridge**—no extra QR codes to scan! Live video streams on-demand in Apple Home with zero local storage used (see [cameras.md](cameras.md)). **For Front Doorbell live video:** swap the legacy SkyBell `ADC-VDB105` to the **`ADC-VDB750` Doorbell Camera** so it streams native Janus WebRTC live video + chimes automatically.

---

## Encrypted Bidirectional Sync (MacBook ↔ Windows ↔ NAS)

Once paired with the same 256-bit `HBSYNC1-...` token (one-time setup), **any device, Child Bridge pairing, Dyson, Whirlpool Washer/Dryer, Peloton Bike, or Sony TV Function added on one machine syncs automatically** to the other—even if only one computer was open when you added the device (they catch up automatically within ~15s the next time both are awake on Wi-Fi).

1. **One-Time Key Pairing:**
   - Print the sync token on Windows (or MacBook):
     ```powershell
     powershell -File .\sync-homebridge.ps1 -ShowToken
     ```
   - Pair the other computer once using that token:
     ```sh
     bash ./sync-homebridge.command --pair "HBSYNC1-..."
     ```
   *(Or open `http://localhost:48002/pair` locally on either computer.)*

2. **Instant On-Demand Sync Anytime:**
   - **MacBook Pro:** `bash ./sync-homebridge.command`
   - **Windows PC:** `powershell -File .\sync-homebridge.ps1`

---

## Next Phase / Roadmap — 24/7 Always-On NAS Migration (Keep Both MacBook & Windows Asleep)

> **Up Next:** Moving the primary bridge onto a dedicated low-power (~10–15W) **24/7 NAS / Home Server** plugged straight into the router so **both the MacBook Pro and Windows PC can stay completely shut down or asleep 24/7** with zero *"No Response"* downtime in Apple Home.

### Hardware Options Ready to Drop In

| Option | Recommended Hardware | Best For |
| :--- | :--- | :--- |
| **2-Bay NAS (Storage + 24/7 Apple Home)** | **UGREEN NASync DXP2800** or **Synology DS224+** | Running the full 24/7 Apple Home Docker stack **plus** personal cloud storage, Time Machine / Windows backups, and optional local camera recording |
| **Compact Silent Home Server (No Hard Drives Needed)** | **Intel N100 Mini PC** or **Raspberry Pi 5** | Pure 24/7 Apple Home + live camera streaming at minimum cost & ~8–12W power draw (since live TELUS streams run in RAM and clips stay in TELUS Cloud) |

### Turnkey 1-Step Migration (`docker-compose.yml` + `nas-startup.sh`)

[docker-compose.yml](docker-compose.yml) + [nas-startup.sh](nas-startup.sh) are already pre-built to automatically install **all plugins, patches, Whirlpool, Peloton, Dyson, Sony Bravia, encrypted LAN Sync, and native TELUS Live Camera streaming (`werift` + `ffmpeg`)** on first boot:

1. **Start the stack on your NAS / Mini PC:** Clone this repository and run:
   ```sh
   docker compose up -d
   ```
   *(Optional: run `docker compose --profile cameras up -d` if you also want **Scrypted** for Apple iCloud HomeKit Secure Video 10-day timeline clips or local NVR recording.)*
2. **Pull your entire setup over in 1 command (zero QR codes to re-scan):**
   - **Option A — Encrypted LAN Sync (Fastest):** Run one command with your existing `HBSYNC1-...` token while your MacBook or Windows PC is awake on Wi-Fi—it transfers your entire TELUS, Sony, Dyson, Whirlpool, and Peloton configuration & pairings automatically:
     ```sh
     docker exec homebridge-telus node /homebridge/lan-sync.cjs --storage /homebridge --role nas --pair "HBSYNC1-..."
     docker restart homebridge-telus
     ```
   - **Option B — Backup Archive Restore:** Download a `.tar.gz` backup from `http://localhost:8581` on your MacBook, open `http://localhost:8581` on the NAS (via `ssh -L 8581:127.0.0.1:8581 <nas-user>@<NAS-IP>`), and click **Restore from Backup**.
3. **Let both computers sleep 24/7:** Stop the background service on MacBook (`sudo hb-service stop`) and Windows once the NAS is live so two machines don't sign into Alarm.com simultaneously. Every Apple Home tile, automation, and live camera feed stays online 24/7!

---

## Sharing Apple Home with Family & Friends (Apple Home Hub Requirement)

On Apple's upgraded HomeKit architecture, **inviting family members or friends** to control your home in the Apple Home app (`Home -> ... -> Home Settings -> Invite People`), accessing your devices remotely on cellular/5G away from home Wi-Fi, and running Apple Home automations (such as Peloton -> Dyson fan triggers) require **one Apple Home Hub** plugged in at home:

- **HomePod mini 2** *(or HomePod mini)*
- **HomePod** *(full-size)*
- **Apple HomeView** *(Apple smart home display)*

Once **any one of those 3 devices** is signed into your Apple ID on home Wi-Fi, Apple automatically registers it as your Home Hub—unlocking multi-user family/guest sharing, remote control from anywhere in the world, smart automations, and Doorbell chime/announcement support across the house with zero extra Homebridge configuration required.

---

## Checking Health & Status (`status.py`)

Run the read-only **Python** status inspector anytime to verify configured Child Bridges, live camera hardware (`ADC-V723`, `ADC-V722W`, `ADC-VDB105`), Whirlpool & Peloton encrypted vaults, MacBook-First Standby Valve mode, and LAN Sync health (without ever reading or printing passwords, tokens, or 2FA cookies):

```sh
python3 status.py
```
*(Or `python status.py --json` for machine-readable output.)*

---

## Troubleshooting

- **Homebridge paired in Apple Home, but accessories aren't showing:** Make sure you scan each brand's **Child Bridge** QR code in `http://localhost:8581` -> **Plugins -> Bridge Settings (wrench icon)** rather than only the empty main bridge.
- **Sync says `Sync key mismatch`:** Run the one-time `--pair "HBSYNC1-..."` command shown in the sync output so both computers share the same 256-bit key.
- **Alarm.com login rejected (`No afg cookie`) on TELUS:** Create a dedicated secondary login (`Full Control`) in `https://www.alarm.com` -> **Users > Manage Logins > + Add a Login** rather than using a My TELUS SSO login; see [pair-qolsys.md](pair-qolsys.md).
- **Front Doorbell (`ADC-VDB105` -> `ADC-VDB750`) live video:** Legacy SkyBell `ADC-VDB105` firmware blocks cloud WebRTC and local RTSP even on Alarm.com's own website (restricted to the mobile app), so `ADC-VDB105` provides doorbell chimes, motion alerts, and snapshot popups only. **To get full live Front Doorbell video natively in Apple Home, change the SkyBell camera to the `ADC-VDB750` Doorbell Camera**—`adc-camera-streamer.cjs` automatically enables full Janus WebRTC live video and Apple TV / iPhone Picture-in-Picture popups for `ADC-VDB750` (see [cameras.md](cameras.md)).

### Peloton Live Screen on macOS

If Homebridge logs `FFmpeg could not start: spawn ffmpeg ENOENT` when you open Peloton Live Screen, install FFmpeg on the Mac that runs Homebridge. This uses a temporary npm project and cache, which also avoids permission errors from a root-owned `~/.npm` cache.

```bash
tmp="$(mktemp -d)" &&
printf '%s\n' '{"private":true,"allowScripts":{"ffmpeg-static":true}}' > "$tmp/package.json" &&
npm install --prefix "$tmp" --cache "$tmp/npm-cache" ffmpeg-static &&
"$tmp/node_modules/ffmpeg-static/ffmpeg" -version &&
sudo install -d /usr/local/bin &&
sudo install -m 755 "$tmp/node_modules/ffmpeg-static/ffmpeg" /usr/local/bin/ffmpeg &&
sudo hb-service restart
```

After Homebridge restarts, wake the bike and open the existing **Peloton Live Screen** tile in Apple Home.

---

## Repository Files & Validation

- [setup_all.py](setup_all.py) & [tests/test_setup_all.py](tests/test_setup_all.py) — Cross-platform 1-command master Python installer (`macOS`, `Windows`, and `Linux/NAS Docker`) that installs and enables every plugin, camera stream, Sony TV button, and optional `HBSYNC1` sync in one run
- [start-mac.command](start-mac.command) — 1-command automatic setup & auto-start launcher for macOS (MacBook Pro / Mac)
- [start-windows.ps1](start-windows.ps1) & [start-windows.cmd](start-windows.cmd) — 1-command automatic setup, native mDNS & Standby Valve launcher for Windows
- [docker-compose.yml](docker-compose.yml) & [nas-startup.sh](nas-startup.sh) — Turnkey 24/7 Always-On NAS Docker stack with automatic plugin/patch bootstrap & optional Scrypted profile
- [plugins/telus-camera-stream/adc-camera-streamer.cjs](plugins/telus-camera-stream/adc-camera-streamer.cjs) & [cameras.md](cameras.md) — Native zero-disk Janus WebRTC (`ADC-V723`, `ADC-V722W`), WebSocket proxy relay, and snapshot streaming delegate for Apple Home
- [plugins/homebridge-whirlpool-laundry](plugins/homebridge-whirlpool-laundry/index.js) — Bundled Whirlpool, Maytag & KitchenAid Smart Washer & Dryer Child Bridge plugin (`6th Sense` + `AWS IoT`, AES-256-GCM vault, `http://localhost:48001/pair`)
- [plugins/homebridge-peloton-bike](plugins/homebridge-peloton-bike/index.js) — Bundled Peloton Smart Bike Child Bridge plugin (`Netflix`, `Disney+`, `YouTube` & `Peloton Home` command tiles, `Peloton Live Screen` camera stream over Wireless ADB, `Auth0 PKCE`, AES-256-GCM vault, Dyson cooldown hold, `http://localhost:48003/pair`)
- [plugins/homebridge-computer-control](plugins/homebridge-computer-control/index.js) — Bundled MacBook Pro & Windows PC Child Bridge plugin (auto-discovered Awake/Asleep tiles, Occupancy Sensors, Wake-on-LAN & Lock/Sleep controls, `http://localhost:48004/pair`)
- [plugins/dyson-pair-ui](plugins/dyson-pair-ui/credentials-generator-website.js) — Guided localhost-only Dyson OTP + automatic local MQTT IP pairing portal (`http://localhost:48000/pair`)
- [lan-sync.cjs](lan-sync.cjs), [mac-sync-daemon.cjs](mac-sync-daemon.cjs), [sync-homebridge.command](sync-homebridge.command), & [sync-homebridge.ps1](sync-homebridge.ps1) — Bidirectional X25519 + AES-256-GCM encrypted LAN sync across MacBook, Windows & NAS (`http://localhost:48002/pair`)
- [sony-telus.cjs](sony-telus.cjs), [SONY-TELUS.md](SONY-TELUS.md), [sony-buttons-mac.command](sony-buttons-mac.command), & [sony-buttons-windows.ps1](sony-buttons-windows.ps1) — Sony Bravia remote controls, TELUS Optik HDMI-CEC helpers, and Apple Home function button installers
- [pair-qolsys.md](pair-qolsys.md) & [prepare-trusted-backup.command](prepare-trusted-backup.command) — TELUS / Qolsys Child Bridge pairing guide and SHA-256 offline backup helper
- [setup-homebridge.mjs](setup-homebridge.mjs), [setup-lib.mjs](setup-lib.mjs), & [setup.test.mjs](setup.test.mjs) — Core setup/patching library & Node test suite (`node --test setup.test.mjs`)
- [status.py](status.py) & [tests/test_status.py](tests/test_status.py) — Read-only Python health, camera, vault, sync & Standby Valve inspector (`python -B -m unittest discover -s tests -v`)

Only generic setup scripts, plugins, and documentation belong in this repository. Keep all passwords, `2FA` cookies, PIN codes, `HBSYNC1` tokens, Homebridge `config.json` / `auth.json` files, and backups strictly inside local runtime folders (`~/.homebridge`, `./homebridge-data`, `./scrypted-data`) outside Git.
