# TELUS security in Apple Home

Use Home Assistant on a Windows PC to bring supported Qolsys sensors and devices into Apple Home. The first milestone is local access from an iPhone on the same home network. Continuous operation, remote access and household sharing are later milestones.

**Status:** Windows setup code and pairing instructions are prepared. Home Assistant still needs to be installed on the home PC, and neither the Qolsys panel nor Apple Home has been paired or tested in the home.

## Start on Windows

Use a personal Intel/AMD 64-bit Windows PC, on the home network, with virtualization enabled. Allow space for a growing VM disk; 32 GB free is a sensible starting point. Home Assistant receives 2 CPUs and 2 GB RAM, or 4 GB on a PC with at least 8 GB RAM.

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

4. Enter the number of the physical Wi-Fi or Ethernet adapter connected to your Qolsys panel's network. The script finds the newest stable x86-64 VM image, verifies GitHub's SHA-256 digest, extracts it and starts a new `HomeAssistant-TELUS` VM with UEFI and bridged networking. It skips releases that contain updates only for other hardware.

5. Wait for initial preparation, then open [Home Assistant](http://homeassistant.local:8123). If the name does not resolve, use `http://<VM IPv4 address>:8123`, with the address shown in the VirtualBox console. Create your local account and select the appropriate home time zone.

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
- **Home Assistant cannot be reached:** check the VM console for its IPv4 address, and that the selected adapter is the physical home network. A guest Wi-Fi network or client isolation may prevent device discovery.
- **Checksum error:** do not use the archive. Remove only the downloaded ZIP named in the setup output, then retry the official download.
- **Later starts:** open VirtualBox and click Start on `HomeAssistant-TELUS`. To shut down, use Home Assistant's system shutdown before closing the VM.

## Validation

Run `npm test`. Tests cover release selection, archive integrity, adapter input, existing VM protection and stopping before boot after a configuration failure. These checks do not replace a Windows VM boot or live panel-pairing test.

## Primary references

- [Home Assistant on Windows](https://www.home-assistant.io/installation/windows/)
- [Official Home Assistant OS releases](https://github.com/home-assistant/operating-system/releases)
- [Qolsys Panel community integration](https://github.com/EHylands/ha-qolsys-panel)
- [Home Assistant Marketplace](https://www.home-assistant.io/integrations/marketplace/)
- [HomeKit Bridge](https://www.home-assistant.io/integrations/homekit/)
