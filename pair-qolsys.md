# Pair Qolsys and Apple Home

First finish the Windows setup and open Home Assistant from a device on the same home network. This guide uses the **EHylands Qolsys Panel** integration, which pairs as an IQ Remote. It is a community integration.

## 1. Add the Qolsys integration

On Home Assistant 2026.11 or newer, go to **Settings > Marketplace**, find **Qolsys Panel** by EHylands, install it, and **restart Home Assistant** (**Settings > System > Restart**). A full Core restart is required after Marketplace downloads `custom_components/qolsys_panel` before **Qolsys Panel** will appear in **Add integration**. The Marketplace replaces the separate HACS installation. If missing from search, follow the Marketplace instructions for adding `https://github.com/EHylands/ha-qolsys-panel` as a custom repository.

On an older Home Assistant version, follow the [official HACS setup instructions](https://www.hacs.xyz/docs/use/download/download/) or update Home Assistant first. The Qolsys integration requires Home Assistant 2026.5 or newer.

## 2. Pair the panel

You need installer-level access to the panel. Enter any code on the panel itself; do not put it in GitHub or chat. If TELUS has restricted that access, ask TELUS for the supported way to enable IQ Remote pairing.

On the Qolsys panel, open:

**Settings > Advanced Settings > Installation > Devices > Wi-Fi Devices > IQ Remote Devices**

In Home Assistant:

1. Open **Settings > Devices & services > Add integration**.
2. Select **Qolsys Panel**.
3. Choose **Automatic Panel Discovery and Pairing** and follow the pairing prompts.

The panel and VM must be on the same subnet for this method. Note that **initial pairing cannot be triggered purely remotely** using only the panel's IP or MAC address: by Qolsys security design, Home Assistant generates a local client key/CSR (`qolsys_panel/pki/<random_mac>/`) and waits while someone physically taps **Pair** on the panel touchscreen (`IQ Remote Devices`) to sign the certificate. Once paired, ongoing local connections happen automatically without touching the panel again. The **3rd Party Connections > Control4** menu belongs to a different integration method; it is not the pairing procedure used here.

## 3. Verify one sensor

Find a door contact under the Qolsys device in Home Assistant. With the alarm disarmed, open and close that door and confirm its displayed state changes. Then check any desired light controls. Only devices exposed by the panel to the integration will be available.

## 4. Add devices to Apple Home

1. In Home Assistant, open **Settings > Devices & services > Add integration > HomeKit Bridge**.
2. Configure its inclusion filter to select the specific working door/window/motion sensors and lights you want to publish. Keep this first test limited to those devices.
3. On an iPhone connected to the same home network, open **Home > + > Add Accessory**.
4. Scan the pairing QR code supplied by Home Assistant. It may appear in Home Assistant's notifications. Complete the room and name prompts in Apple Home.
5. Check that opening the test door updates its status in Apple Home.

This is a local control test while the PC and VM are running. Apple Home notifications, automations, shared access and away-from-home access have additional home-hub requirements; verify those separately when choosing the continuous setup.

## Cameras are a separate milestone

Camera/doorbell events, still images and live video are different capabilities. First confirm which events Home Assistant actually receives. Live video additionally requires a working camera entity and stream, verified for the exact camera model. HomeKit cameras are then configured individually in accessory mode as described in the [HomeKit Bridge documentation](https://www.home-assistant.io/integrations/homekit/#accessory-mode).

## Sources

- [Qolsys integration pairing and requirements](https://github.com/EHylands/ha-qolsys-panel)
- [Marketplace setup](https://www.home-assistant.io/integrations/marketplace/)
- [HomeKit Bridge configuration and pairing](https://www.home-assistant.io/integrations/homekit/)
- [Apple home hubs](https://support.apple.com/en-ca/102557)
