# Family Room remote for Mac

Use Node 20+ with the Sony plugin already paired. This is a temporary browser remote. It does not install a service or add a new Apple Home accessory.

1. Switch the Family Room Sony XBR-75X800H to live TELUS television. Leave Homebridge running.
2. In this folder, run `node sony-telus.cjs --phone`. Confirm the HDMI port by typing YES only if you see live TELUS.
3. Open the entire private link from Terminal in Safari on the same trusted Wi-Fi. The fragment after # authorizes control. Do not share it. This uses unencrypted local HTTP. Never forward the port. Omit --phone for Mac-only use.
4. Adjust each TV speaker slider slightly and press Refresh to check the level. Turn a sleeping TV on and tap Refresh. Use `node sony-telus.cjs --audio --phone` if HDMI detection is unavailable.
5. Press CH + once and check the actual channel number. If it changes, try CH −. The TELUS button returns to the confirmed HDMI port during this session. The buttons send Sony IRCC commands. A successful response only confirms Sony accepted the request. A receiver that ignores forwarded keys requires separate control hardware or a supported box integration. This script cannot configure Sony's IR database, pair the receiver, or prove HDMI-CEC compatibility.
6. Control+C stops the session. Restart to get a new link. Leave the Mac awake during use.

## Apple Home cleanup

After testing the sliders, close any open Homebridge config editors. Run `node sony-telus.cjs --clean` and restart only the Sony child bridge in Homebridge. This disables the extra fan/light slider on each configured Sony TV. It preserves the native TV speaker, existing functions, mute setting, Dyson and security configuration. If enabled, mute can appear as a separate accessory requiring pairing. Apple Home controls its own TV interface. Only remove stale standalone Sony Volume tiles after verifying the replacement controls. Do not remove the TVs or the Dyson bridge.

The backup path printed by cleanup contains secrets. Keep it local. For rollback, restore the original Volume Accessory toggle for the affected TVs in the Sony plugin and restart the Sony child bridge. The before.json file is a complete snapshot and restoring it also reverts any subsequent edits. Use the updated button installers on both computers to avoid bringing the sliders back.

## Offline tests
Run `node --test sony-telus.test.cjs`. Tests use temporary settings and simulated TVs.
