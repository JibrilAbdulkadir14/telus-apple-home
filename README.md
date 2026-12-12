# TELUS security in Apple Home

Use Home Assistant on a Windows PC to bring supported Qolsys sensors and devices into Apple Home. The first milestone is local access from an iPhone on the same home network. Continuous operation, remote access and household sharing are later milestones.

**Status:** Windows VM setup, Home Assistant OS 18.4 (`2026.12.2`) boot over bridged Wi-Fi, local onboarding, and `EHylands/ha-qolsys-panel` installation from Marketplace are verified on Windows 11 with VirtualBox 7.2. Home Assistant has generated its local PKI client key and is ready to pair; physical touchscreen pairing on the Qolsys panel (`IQ Remote Devices > Pair`) and Apple HomeKit Bridge setup are the remaining steps.

## Start on Windows

Use a personal Intel/AMD 64-bit Windows PC, on the home network, with virtualization enabled. Allow space for a growing VM disk; 32 GB free is a sensible starting point. Home Assistant receives 2 CPUs and 2 GB RAM, or 4 GB on a PC with at least 8 GB RAM and sufficient free memory.

1. Install [Oracle VirtualBox for Windows](https://www.virtualbox.org/wiki/Downloads). The base package is sufficient; the Extension Pack is not needed for this project. If using Windows Package Manager, run this from an administrator Command Prompt:

   ```bat
   winget install --exact --id Oracle.VirtualBox --source winget
   ```

   Finish the installer and restart Windows if requested.

2. Open a regular Command Prompt. Git and Node.js 20 or newer are needed for the commands below. Check them with `git --version` and `node --version`; get them from [Git](https://git-scm.com/downloads/win) and [Node.js](https://nodejs.org/en/download) if missing.

3. Clone this project into a new folder, then run setup:

   ```bat
   cd /d "%USERPROFILE%"
   git clone https://github.com/JibrilAbdulkadir14/telus-apple-home.git
   cd telus-apple-home
   npm run setup
   ```

   No `npm install` is needed: the setup uses Node.js built-in modules only.

4. Enter the number (or exact name) of the physical Wi-Fi or Ethernet adapter connected to your Qolsys panel's network, or pass `npm run setup -- --adapter 1` (or `--adapter "<Adapter Name>"`) for non-interactive runs. The script loads Windows system root CAs alongside Node's defaults (supporting networks with endpoint TLS inspection), finds the newest stable x86-64 VM image, verifies GitHub's SHA-256 digest, extracts the VDI disk, sizes RAM automatically based on available host memory (4 GB when at least 5 GB is free on an 8 GB+ PC, otherwise 2 GB so VirtualBox can lock memory reliably), and starts `HomeAssistant-TELUS` with UEFI, `vmsvga` graphics, UTC clock, and bridged networking (`--nic-promisc1 allow-all` for mDNS discovery). It skips releases that contain updates only for other hardware.

5. Wait a few minutes for initial preparation, then open [Home Assistant](http://homeassistant.local) (Home Assistant OS 18.4 / Core 2026.12+ serves the web UI directly on port `80`; older releases use `http://homeassistant.local:8123`). You can check supervisor readiness at `http://homeassistant.local:4357` (`Supervisor: Connected`, `Health: Healthy`). If `.local` mDNS does not resolve, use `http://<VM IPv4 address>` from the VirtualBox console. Create your local account and select the appropriate home time zone.

6. Follow [Pair Qolsys and Apple Home](pair-qolsys.md).

## What the script changes

It creates a new VM and its disk under `%USERPROFILE%\HomeAssistant-TELUS`, outside the Git checkout. It asks which home network adapter to bridge. An existing VM with the same name stops setup before any VM is changed. Setup does not install software, change Windows sleep settings, open router ports or contact the alarm panel.

While testing, leave the PC awake and the VM running. When either stops, bridged accessories become unavailable in Apple Home. Later, the installation can move to dedicated hardware; continuous service is not configured by this project yet.

## Scope and privacy

The starting scope is door/window status, supported motion events and compatible lights. Live camera video needs a separate check of each TELUS camera model and a usable stream; the Qolsys connection does not establish that automatically.

Only setup code belongs in this repository. Keep panel codes, pairing certificates, Home Assistant configuration, backups, videos and tokens on the home system. Ignore rules are a backstop, not a substitute for reviewing files before committing. Local integration reduces the need for additional cloud connections; it does not remove any existing TELUS cloud service.

## Troubleshooting

- **Virtualization error:** check Task Manager > Performance > CPU > Virtualization. If disabled, enable Intel VT-x or AMD-V in the PC firmware using the PC manufacturer's instructions.
- **VM already exists:** open VirtualBox and inspect or start `HomeAssistant-TELUS`. Do not rerun setup to recreate it.
- **VM setup failed part way through:** inspect that VM in VirtualBox. Keep its disk; the script does not delete anything automatically. Share the error text before changing or removing it.
- **TLS / certificate error (`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`):** setup automatically loads Windows OS root CAs via `node:tls` when supported (Node.js 22.15+ / 24+). On older Node 20 builds behind corporate/endpoint TLS inspection, run `node --use-system-ca setup-home-assistant.mjs` or upgrade Node.js.
- **Home Assistant cannot be reached:** on Home Assistant OS 18.4+ (`2026.12+`), open `http://homeassistant.local` or `http://<VM IPv4>` without `:8123` (and check Observer health at `http://<VM IPv4>:4357`). Verify in the VM console that an IPv4 address was assigned and that the selected adapter is the physical home network, not a guest Wi-Fi network with client isolation.
- **Qolsys Panel missing from Add Integration:** after installing **Qolsys Panel** from **Settings > Marketplace**, do a full Home Assistant restart (**Settings > System > Restart** in the top-right) so Core loads `custom_components/qolsys_panel`.
- **Checksum error:** do not use the archive. Remove only the downloaded ZIP named in the setup output, then retry the official download.
- **Later starts:** open VirtualBox and click Start on `HomeAssistant-TELUS`. To shut down, use Home Assistant's system shutdown before closing the VM.

## Validation

Run `npm test`. Unit tests cover release selection, archive SHA-256 integrity, adapter number/name selection, `--adapter` CLI argument parsing, dynamic host RAM sizing, existing VM protection, and stopping before boot after a configuration failure. These checks do not replace a Windows VM boot or live panel-pairing test.

## Primary references

- [Home Assistant on Windows](https://www.home-assistant.io/installation/windows/)
- [Official Home Assistant OS releases](https://github.com/home-assistant/operating-system/releases)
- [Qolsys Panel community integration](https://github.com/EHylands/ha-qolsys-panel)
- [Home Assistant Marketplace](https://www.home-assistant.io/integrations/marketplace/)
- [HomeKit Bridge](https://www.home-assistant.io/integrations/homekit/)
