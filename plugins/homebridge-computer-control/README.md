# homebridge-computer-control

Homebridge dynamic platform plugin exposing **MacBook Pro** and **Windows PC** tiles and **Occupancy Sensors** in **Apple Home**, with automatic LAN discovery, **Wake-on-LAN**, and safe local **Lock / Sleep** controls.

## Features

- **Zero-Config Discovery:** Automatically learns your MacBook Pro and Windows PC IP & MAC addresses from local network interfaces, ARP tables, and `telus-apple-home` LAN Sync / Standby Valve metadata.
- **Live Switch + Occupancy Sensor Tiles:** Shows whether your MacBook Pro and Windows PC are Awake (`On`) or Asleep (`Off`), plus companion Occupancy Sensors (`MacBook Pro Active`, `Windows PC Active`) to automate desk lamps, Dyson fans, or office scenes.
- **Wake-on-LAN & Safe Off Action:** Tapping `On` sends UDP Wake-on-LAN magic packets; tapping `Off` on the active host locks the screen/display by default (`lock`) or sleeps the computer (`sleep`).
