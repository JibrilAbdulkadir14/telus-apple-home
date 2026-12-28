# Pair TELUS / Qolsys and Apple Home with Homebridge

First run the automatic macOS or Windows launcher in [README.md](README.md) so **`http://localhost:8581`** is open (or `http://<NAS-IPv4>:8581` on a NAS).

Both connection plugins are pre-installed automatically. **Use Method 1 (recommended for TELUS)** unless TELUS has given you your Qolsys panel's private Dealer Code:

- **Method 1 — `homebridge-node-alarm-dot-com` (Verified & Working with TELUS):** Connects via your TELUS / Alarm.com login with real-time WebSocket updates. No panel Dealer Code required, and exposes **everything**: Qolsys Alarm Panel, Door/Window/Motion/Smoke/CO/Leak sensors, **Z-Wave Smart Locks**, **Garage Doors**, **Smart Thermostats**, **Lights**, and **Camera/Doorbell motion alerts**.
- **Method 2 — `homebridge-qolsys` (Optional Local Control4):** Connects directly to the Qolsys panel (`Port 12345`) if you have the panel's Dealer Code (`3rd Party Connections > Control4`). Exposes the alarm partition and panel RF sensors only (does **not** expose Z-Wave locks, thermostats, or lights).

---

## Method 1: TELUS / Alarm.com Setup (`homebridge-node-alarm-dot-com`)

### 1. Create a Dedicated Homebridge Login in Alarm.com (Bypasses My TELUS SSO)

Primary TELUS accounts often sign in via **My TELUS Single Sign-On (SSO)**, which Alarm.com's API rejects. Creating a dedicated Alarm.com login takes 1 minute:

1. Sign in at **`https://www.alarm.com`** on your computer.
2. On the left sidebar, click **`Users`** -> click the **`Manage Logins`** tab at the top -> click **`+ Add a Login`**.
   - *(Note: be sure to click the **`Manage Logins`** tab at the top, not `+ Add User` on the keypad PIN tab!)*
3. Enter a secondary email address (avoid `+` signs—use a second email like `@icloud.com` or a Gmail dot alias) and choose a **Login Name** (e.g., `my-homebridge`), select the least-privileged role that supports the devices and controls you actually need, and click **Save**. Use full control only if necessary and understood.
4. Open the welcome/reset link emailed by Alarm.com in an Incognito window (`Ctrl/Cmd + Shift + N`) and set a standalone password.
5. **If Two-Factor Authentication (2FA) is enabled on that login:**
   - Sign into `https://www.alarm.com/login.aspx` on your computer, enter the 2FA code, and check **"Trust this device"**.
   - Right-click the page -> **Inspect** -> click **`>>` > `Application`** -> expand **`Cookies` > `https://www.alarm.com`**.
   - Filter for **`twoFactorAuthenticationId`**, copy its **Cookie Value**, and close the tab *(do **not** click Log Out, or Alarm.com cancels the cookie)*.

### 2. Configure `Homebridge Node Alarm Dot Com`

*(Configure your own account in the local Homebridge UI. The public installer never asks for a provider password or MFA cookie.)*

1. In **`http://localhost:8581`**, open **`Plugins`** -> on **`Homebridge Node Alarm Dot Com`**, click **`Plugin Config`**.
2. Fill in:
   - **Name:** `TELUS Security`
   - **Username:** your exact Alarm.com **`Login Name`** *(not an email address unless your Login Name itself is an email)*
   - **Password:** your Alarm.com password *(enter only in Homebridge UI—never commit to Git)*
   - **Use Two Factor:** check if 2FA is active on that login, and paste **`twoFactorAuthenticationId`** into **`2FA Cookie`**
3. Click **Save**.
4. Click the **wrench icon (`Bridge Settings`)** on **`Homebridge Node Alarm Dot Com`**, enable **Run as a Separate Child Bridge**, click **Save**, and click **Restart** (top-right).
5. Confirm all your TELUS sensors, locks, and thermostat appear under the **`Accessories`** tab!

---

## Pair with Apple Home on Your iPhone (Important: Scan the Child Bridge QR Code!)

Because your TELUS devices run inside their own **Child Bridge**, scanning only the main `Status` page QR code pairs an empty parent hub. Scan the **Child Bridge QR code** instead:

1. Connect your **iPhone** to the **same home Wi-Fi** as your MacBook Pro / PC / NAS.
2. In **`http://localhost:8581`**, click **`Plugins`** -> click the **wrench icon (`Bridge Settings`)** on **`Homebridge Node Alarm Dot Com`** so the **Child Bridge QR code** pops up.
3. On your iPhone, open **Apple Home** -> tap **`+` > `Add Accessory`** -> scan **that Child Bridge QR code**.
4. Tap **`Add to Home`** -> **`Add Anyway`** (*Uncertified Accessory*), then assign each of your TELUS devices (Panel, Locks, Doors, Windows, Motion, Smoke/CO, Thermostat) to its room!

### Tips in Apple Home

- **Sensor-only rooms:** In iOS Home, rooms that contain only sensors (no lights, locks, or thermostats) only show active alerts on the main Home summary. Tap **Security** at the top of the Home tab, open the specific room from the room menu, or check **Home Settings > Home Hubs & Bridges > Accessories** to see every sensor regardless of state.
- **Adding Smart TVs later:** After installing a TV plugin (such as `homebridge-webos-tv` or `homebridge-samsung-tizen`), open **Apple Home > `+` > `Add Accessory` > `More Options...`**, select the TV, and enter the 8-digit Homebridge setup code.
- **Live Camera Video:** See [Cameras in Apple Home](cameras.md) for **`ADC-V723`**, **`ADC-V722W`**, and **`ADC-VDB105` (`ADCVDB105`)**.

---

## Method 2 (Alternative): Local Qolsys Control4 (`homebridge-qolsys`)

Only use this instead of Method 1 if you have your Qolsys panel's **Dealer Code** (TELUS often customizes the factory `2222` Dealer Code) and do not need panel Z-Wave locks/thermostats:

1. On the Qolsys panel (**Settings > Advanced Settings > [Dealer Code] > Installation > Dealer Settings**), enable **6 Digit User Code** *(appends `00` to existing 4-digit codes)*.
2. Open **Installation > Devices > Wi-Fi Devices > 3rd Party Connections**, check **Control4**, let the panel reboot, then return within **10 minutes** and tap **Reveal Secure Token**.
3. In `http://localhost:8581` (**Plugins > Homebridge Qolsys Panel > Plugin Config**), enter your panel's local IPv4 (`Host`), `Port` (`12345`), `Secure Token`, and 6-digit personal disarm PIN (`User Pin Code`), save, restart, and scan its Child Bridge QR code into Apple Home.

## Sources

- [`homebridge-node-alarm-dot-com` documentation](https://github.com/node-alarm-dot-com/homebridge-node-alarm-dot-com)
- [`homebridge-qolsys` documentation](https://github.com/EHylands/homebridge-qolsys)
- [Homebridge Child Bridges guide](https://github.com/homebridge/homebridge/wiki/Child-Bridges)
- [Apple home hubs](https://support.apple.com/en-ca/102557)
