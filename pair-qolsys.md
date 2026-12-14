# Pair Qolsys and Apple Home with Homebridge

First finish the setup in [README.md](README.md) and sign in to **Homebridge UI** (`http://localhost:8581` on Windows/macOS, or `http://<NAS-IPv4>:8581` on a NAS) from a device on the same home network.

This project uses the Homebridge Verified plugin **[`homebridge-qolsys`](https://www.npmjs.com/package/homebridge-qolsys)** (*Homebridge Qolsys Panel*, `QolsysPanel` platform), which connects locally over LAN to Qolsys IQ2, IQ2+ and IQ4 panels via the built-in Control4 interface.

## 1. Confirm `homebridge-qolsys` is installed first

Have the plugin installed **before** enabling Control4 on the Qolsys panel: once Control4 is turned on, Qolsys gives you roughly **10 minutes** to view the Secure Token and make the first connection before disabling Control4 and rebooting the panel.

- **Windows & macOS (`npm run setup`):** `homebridge-qolsys` is already installed automatically—verify it appears under the **Plugins** tab in Homebridge UI.
- **NAS Docker (`docker compose up -d`):** open the **Plugins** tab in Homebridge UI, search for `homebridge-qolsys` (**Homebridge Qolsys Panel** by `ehylands`), and click **Install** (or run `hb-service add homebridge-qolsys` in **... > Terminal**).

Leave **Plugins > Homebridge Qolsys Panel > Settings** ready.

## 2. Enable Control4 and reveal the Secure Token on the panel

You need dealer/installer-level access to the Qolsys panel (IQ2, IQ2+ or IQ4). Enter codes only on the panel or your local Homebridge UI; never put them in GitHub or chat. If TELUS has restricted that menu, ask TELUS for the supported way to enable `3rd Party Connections`.

1. **Enable 6-digit user codes (required on IQ2/IQ2+ >= 2.6.2 and IQ4 >= 4.2.0):**
   - On the panel, open **Settings > Advanced Settings > [Dealer Code] > Installation > Dealer Settings > 6 Digit User Code**.
   - Enabling 6-digit user codes appends `00` to existing 4-digit codes on the panel.
2. **Enable Control4:**
   - Open **Settings > Advanced Settings > [Dealer Code] > Installation > Devices > Wi-Fi Devices > 3rd Party Connections**.
   - Check **Control4** and allow the panel to reboot.
3. **Note the panel IPv4 address and reveal the token:**
   - Confirm the panel's local IPv4 address on the same home Wi-Fi/LAN as your Homebridge host.
   - Return to **Settings > Advanced Settings > [Dealer Code] > Installation > Devices > Wi-Fi Devices > 3rd Party Connections** and select **Reveal Secure Token**.

## 3. Configure `Homebridge Qolsys Panel`

1. In Homebridge UI, open **Plugins > Homebridge Qolsys Panel > Settings** (`"platform": "QolsysPanel"`):
   - **Name (`Name`):** `Qolsys Panel`
   - **Host (`Host`):** your Qolsys panel's local IPv4 address
   - **Port (`Port`):** `12345` (default)
   - **Secure Token (`SecureToken`):** the C4 Integration Secure Token shown on the panel
   - **User Pin Code (`UserPinCode`):** a valid panel user PIN code (6 digits if 6-digit codes are enabled)
   - **Security Panel & Sensor Options:** keep `ShowSecurityPanel`, `ShowContact`, and `ShowMotion` enabled as desired (and choose `Motion`, `Occupancy`, or `MotionOccupancy` for `MotionSensorMode`).
2. Click **Save** and restart Homebridge when prompted.
3. Optional: click the **Bridge Settings** icon on **Homebridge Qolsys Panel** to **Run as a Separate Child Bridge** if you want to isolate Qolsys polling onto its own HomeKit bridge (on Windows, because `npm run setup` allows `node.exe` on your Private network, child bridge ports are automatically permitted on Private Wi-Fi/Ethernet).
4. Open the Homebridge **Logs** tab and confirm you see:
   - `Qolsys Panel Information` (listing your partition and zones)
   - `Configuring Homebridge plugin accessories`
   - `Starting Controller Operation`

## 4. Verify one sensor in Homebridge

1. Open the **Accessories** tab in Homebridge UI.
2. With the alarm disarmed, open and close a door and confirm its contact state updates in Homebridge UI.

Configuring `homebridge-qolsys` and verifying your zones **before** enrolling the bridge in Apple Home lets iOS prompt you to assign each sensor's room and icon during pairing instead of placing newly discovered sensors into **Default Room**.

## 5. Add Homebridge to Apple Home

1. Connect your iPhone to the same home Wi-Fi network as your Homebridge host.
2. In Homebridge UI, open the **Status** tab so the HomeKit pairing QR code is visible.
3. On your iPhone, open **Home > + > Add Accessory**.
4. Scan the Homebridge QR code (and, if you enabled a Child Bridge for `homebridge-qolsys`, scan its separate Child Bridge QR code under **Bridge Settings**). Tap **Add Anyway** at the uncertified accessory prompt and finish the room and name prompts.
5. Open and close your test door and confirm its status updates in Apple Home.

### Notes on Apple Home operation

- **Sensor-only rooms in iOS Home:** rooms with only sensors (and no controllable lights/switches) do not appear in the main Home summary unless a sensor is actively triggered. Check the **Security** category when a door is open, select the specific room from the room list, or view **Home Settings > Home Hubs & Bridges > Homebridge > Accessories** to inspect all sensors at any time.
- **Arming behavior:** because Control4 acts like a local keypad, arming **Away** without opening a perimeter exit door triggers Qolsys **Auto Stay** by default and switches to **Stay (Home)**. Also, Qolsys requires disarming (`Off`) before switching between `Home` and `Away` unless `Arm Away Exit Delay` / `Arm Stay Exit Delay` is set to `0` in the plugin settings.
- **Continuous operation & remote access:** while running on a PC or MacBook, accessories require the computer to stay awake on the home network. Moving to a NAS ([README.md](README.md#move-to-a-nas-later-247-always-on-server)) provides 24/7 operation, and an Apple home hub (Apple TV or HomePod) enables away-from-home access, notifications and household sharing.

## Z-Wave devices and cameras are separate milestones

Because `homebridge-qolsys` uses the panel's local Control4 security interface, it exposes partitions and RF/wired security sensors (door/window/tilt, motion, water, heat/freeze, smoke/CO, glass break, and IQ doorbell sensor events), not panel Z-Wave devices or live camera video streams. See [Cameras in Apple Home](cameras.md) for exact compatibility and Scrypted setup notes for **`ADC-V723`**, **`ADC-V722W`**, and **`ADC-VDB105` (`ADCVDB105`)**.

## Sources

- [`homebridge-qolsys` on npm (`Homebridge Qolsys Panel`)](https://www.npmjs.com/package/homebridge-qolsys)
- [`EHylands/homebridge-qolsys` documentation](https://github.com/EHylands/homebridge-qolsys)
- [Homebridge documentation](https://homebridge.io/)
- [Homebridge mDNS options (`Ciao` advertiser)](https://github.com/homebridge/homebridge/wiki/mDNS-Options)
- [Apple home hubs](https://support.apple.com/en-ca/102557)
