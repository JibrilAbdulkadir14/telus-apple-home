# Local Sony TV Browser Remote (macOS & Windows)

Use Node 20+ with the Sony plugin already paired. This is an optional temporary browser remote—it does not install a background service or add a new Apple Home accessory.

1. Switch your primary Sony Bravia TV to the active cable/receiver HDMI input and leave Homebridge running.
2. In this folder, run `node sony-telus.cjs --phone`. Confirm the detected HDMI port by typing `YES` only if live TV is visible on screen.
3. Open the full private link printed in Terminal on a browser on the same trusted Wi-Fi. The fragment after `#` authorizes control—do not share it. Omit `--phone` for `127.0.0.1` local-computer-only use.
4. Adjust each TV speaker slider slightly and press **Refresh** to verify the level. Use `node sony-telus.cjs --audio --phone` if you only want speaker volume controls without HDMI channel buttons.
5. Press `CH +` once to test whether your receiver accepts HDMI-CEC / IRCC channel forwarding (`CH −` and `Input` return to the confirmed HDMI port during this session).
6. Press `Ctrl + C` to stop the temporary remote server.

## Optional Apple Home Slider Cleanup

If you previously enabled extra HomeKit fan/lightbulb volume sliders on Sony TVs, close any open Homebridge config editors, run `node sony-telus.cjs --clean`, and restart only the Sony Child Bridge in Homebridge. This disables `volumeAccessory` while preserving native TV speaker control, remote functions, mute switches, and all other Child Bridges.

The local backup path printed by `--clean` contains your local Homebridge config—keep it private and outside Git.

## Offline Tests

Run `node --test sony-telus.test.cjs`. Tests use temporary directories and simulated mock TVs only.
