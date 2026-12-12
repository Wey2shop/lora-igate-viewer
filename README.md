# LoRa iGate Viewer

A Windows desktop app for people running a **LoRa APRS iGate or digipeater on [CA2RXU's LoRa_APRS_iGate firmware](https://github.com/richonguzman/LoRa_APRS_iGate)**.

It turns your iGate's raw packet log into something you can actually read, puts every LoRa station on a live map, and lets you send APRS messages through your own iGate.

```
N0CALL-9>APLRT1,WIDE1-1:=/4r$ZMp@z[ $G     →   N0CALL-9 · Position (person / tracker) · 2.3 km NE of your iGate
                                                RSSI ▂▄▆█ -40   SNR ▂▄▆_ -0.5
```

> **Not an official CA2RXU project.** This is an independent companion app. It reads the iGate's own web interface and uses its KISS port; it contains no CA2RXU code. All credit for the firmware goes to Ricardo Guzmán, CA2RXU, and its contributors.

## Screenshots

People (walkers and hikers with trackers) within 1000 km:

![The viewer showing LoRa trackers carried by people, with the packet log on the left and the map on the right](docs/screenshots/people.png)

Cars and other vehicles, filtered from the map key:

![The viewer filtered to cars and vehicles across the UK and northern Europe](docs/screenshots/cars.png)

*Callsigns and packet details are blurred in these screenshots.*

---

## What it does

| | |
|---|---|
| **Plain-English packet log** | Every packet decoded into a sentence: positions with distance and direction from your iGate, messages, acks, weather, telemetry, status. |
| **Signal bars** | RSSI and SNR shown as 4-bar meters (tuned for LoRa SF12) on every packet your iGate heard. |
| **Live map** | Leaflet map (street or terrain) with the standard APRS symbols, tracks for moving stations, distance rings, and a station panel with full packet history. |
| **LoRa-only** | Shows LoRa stations near you (detected by device type, or because a LoRa iGate gated them), everything your iGate gated, and messages to you. 2 m / internet-only stations are left out. |
| **Filters** | People, cars, bikes, boats/aircraft, fixed stations, "only moving", "only mine". |
| **Coverage map** | Heatmap and outline of every position your iGate has heard, over 7 days, 30 days or all time. |
| **Replay** | Slide back through time and watch stations move. |
| **Messaging** | Send and receive APRS messages over **RF via your iGate** (KISS TCP) and/or **the internet** (APRS-IS). Acks, retries and "RF first, then internet" fallback included. |
| **History** | Everything is saved locally, so history builds up across restarts. |
| **Start with Windows** | Optional, so the log never has gaps. |

---

## What you need

1. **A LoRa APRS iGate / digipeater running CA2RXU firmware** on your home network, with its **web interface reachable** from your PC (you can open `http://<iGate IP>/` in a browser).
   The viewer reads the iGate's **Received Packets** data (`/received-packets.json`) and station list (`/stations.json`). These are part of the firmware's web interface; if your firmware is old and doesn't have a received-packets page, update it first.
2. **To send messages over RF (optional):** the iGate's **TNC / KISS TCP server** enabled (port `8001` by default) in its web configuration, and the iGate's **transmitter enabled**.
3. **To send messages over the internet (optional):** your **APRS-IS passcode** for your callsign.
4. **Windows 10 or 11.** The window uses Microsoft Edge WebView2, which Windows already has.
5. **An amateur radio licence** if you transmit. Receiving and viewing needs nothing extra.

The map tiles, symbols and map library load from the internet, so the PC needs an internet connection.

---

## Install

### Option A: download the program
1. Download **`LoRa-iGate-Viewer.exe`** from the [Releases](../../releases) page.
2. Put it in its own folder, e.g. `Documents\LoRa iGate Viewer\`. It saves its settings and history **next to the .exe**.
3. Double-click it. The first time, Windows SmartScreen may say *"Windows protected your PC"* because the program isn't code-signed. Click **More info → Run anyway**.

### Option B: build it yourself
Needs [Python 3.10+](https://www.python.org/downloads/) on your PATH.
```bat
git clone https://github.com/Wey2shop/lora-igate-viewer.git
cd lora-igate-viewer
build.bat
```
This creates `LoRa-iGate-Viewer.exe` in the same folder. To run from source instead: `python lora_viewer.py`.

---

## First-run setup

The first time it opens, a setup screen asks for your details. You can change them later with the **⚙** button.

**1 · You and your iGate**
- **Your callsign**: without an SSID, e.g. `N0CALL`. Anything with this callsign is shown as "yours".
- **iGate callsign**: exactly as your iGate beacons it, with SSID, e.g. `N0CALL-10`.

**2 · iGate on your network**
- **IP address**: the address you use to open the iGate's web page, e.g. `192.168.1.50`. Tip: give the iGate a fixed IP address in your router so it doesn't change.
- **Web port**: normally `80`.
- **KISS TCP port**: normally `8001`. Set `0` if you don't want to transmit from the viewer.
- Click **Test connection**. You want *"✓ Web page OK"*, plus *"✓ KISS port open"* if you plan to send over RF.
- **The iGate's clock is set to UTC**: leave ticked unless your iGate is set to local time (packet times will look an hour off in summer if it's wrong).

**3 · Location**
- Your iGate's latitude and longitude in decimal degrees, or leave blank and it will use the iGate's next beacon.
- **Area to show**: how far around you to show LoRa stations from APRS-IS (default 150 km).

**4 · Messaging**
- **Send messages as**: a callsign + SSID for the viewer, e.g. `N0CALL-7`. Use an SSID **no other app or device of yours uses**, otherwise two programs will both answer the same messages.
- **Default route**: *Auto* (RF first, internet if no reply), *RF only*, or *Internet only*.
- **APRS-IS passcode**: only needed to send over the internet. Leave blank for receive-only.
- **RF path**: `WIDE1-1` is right for most people.

**5 · Windows**
- **Start automatically when I sign in to Windows**, and optionally **start minimised**. Recommended: the iGate only remembers its last ~10 packets, so anything heard while the viewer is closed is missed.

Click **Save** and you're running.

---

## Using it

- **Top bar:** green dots show the iGate and APRS-IS are connected. Hover them for details. Pick how much history to show (last hour to everything).
- **Log (left):** newest first. **All** or **Heard by my iGate**. Click a line to jump to that packet on the map.
- **Map (right):** click a station for its panel: last heard, distance, best signal, every packet with signal bars, and a **Message** button.
  While a station is open, its track has a dot at every place it reported. Click a dot, or a
  packet in the panel or log, to move the station's icon to where it was then and highlight
  that packet. Click the icon to return it to the latest position.
  Drag the panel by its top to move it anywhere (over the log too), and drag its bottom-right
  corner to resize it. Double-click that corner to put it back.
- **Map key:** tick station types on/off, "only moving", "only mine", coverage and distance rings. Click **Map key ▾** to tuck it away.
- **Divider:** drag the bar between the log and the map to resize. Double-click it to reset.
- **Minimise to tray:** tick it in Settings → Appearance and minimising puts the viewer in the
  system tray by the clock instead of the taskbar. Click the icon to bring it back; right-click → Exit.
- **Pin / auto-hide the log:** the pin at the right of the log tabs unpins the log so the map
  fills the window; move the mouse to the left edge and the log slides out, then away again.
- **Replay:** drag the slider or press ▶ to play back the period; **Live** returns to now.
  Hold **Shift** while dragging for fine control (a tenth of the speed). With the slider
  selected, ← → step through time, and Shift + ← → take smaller steps.
  To look at a set stretch of time, fill in **From** and **To** (UTC) under the slider and
  press **Set**: the log, map and replay then cover just that range. **Live** clears it.
  Shortcut: click a track dot to copy its time, then click **From** or **To** to paste it.
  With a station open, **Journey** shows how far it travelled in the period, and (once a From/To
  period is Set) the graph button opens a small window, which you can drag anywhere and resize
  from its bottom-right corner (double-click the corner to reset), with elevation, speed, distance from your iGate, RSSI and SNR overlaid on one timeline
  (each line scaled to its own range, so their shapes compare). Tick each on or off, hover for
  the values, click to jump to that packet, or switch to **Separate** lanes or a **Table**.
  Elevation is the ground height at each position, from [Open-Meteo](https://open-meteo.com/)
  (Copernicus DEM): only the coordinates are sent, and each place is looked up once and saved.
- **What loads:** everything your iGate heard, your own callsign and every moving station
  (people, vehicles, bikes, boats) always load in full. For fixed stations (iGates, digis,
  weather, homes), back-to-back identical beacons are folded to the first and latest, so long
  periods stay quick. Nothing is deleted: the station panel shows the true packet count.
- **Theme:** Settings → Appearance: Match Windows, Light or Dark.
- **One copy at a time:** opening the app while it's already running brings the existing
  window to the front instead of starting a second copy.
- **Messages tab:** conversations on the left, chat on the right. Ticks show *Sent*, *✓ Delivered* (the other station acknowledged) or *No acknowledgement*, with **Try again**. Messages are limited to 67 characters (APRS standard).

---

## Files it creates (next to the .exe)

| File | What it is |
|---|---|
| `config.json` | Your settings, including your APRS-IS passcode if you entered one. **Don't share this file.** |
| `lora-viewer.db` | Packet and message history. Internet packets are pruned after 30 days (configurable); packets your iGate heard are kept. |
| `lora-viewer.log` | Diagnostic log. |
| `window-data\` | Remembers your map-key choices and window layout. |

To move to another PC, copy the whole folder. To start fresh, delete `config.json` and `lora-viewer.db`.

---

## How it talks to your iGate

| | Direction | What |
|---|---|---|
| `GET /received-packets.json` | read | Every 10 s (configurable). Packets with RSSI/SNR. |
| `GET /stations.json` | read | Once a minute. |
| KISS TCP (port 8001) | **transmit** | Only when you send a message or acknowledge one sent to you. Connects, sends one frame, disconnects. |
| APRS-IS (`rotate.aprs2.net:14580`) | receive (+ send with passcode) | Filtered server-side to your area, your iGate and your callsign. Roughly 2-3 MB a day. |

The viewer **never** changes your iGate's configuration, reboots it, or triggers its beacon. It only reads the two pages above and, when you send a message, hands a frame to the KISS port. Messages are sent with the experimental tocall `APZLVW`.

---

## Troubleshooting

| Problem | Try |
|---|---|
| **"iGate offline"** | Check the IP address in ⚙ and that `http://<IP>/` opens in a browser on the same PC. |
| **"KISS port not answering"** | Enable the TNC/KISS server in the iGate's web configuration and check the port number. |
| **Sent over RF but "No acknowledgement"** | The other station may be out of range or not running a messaging-capable device. With a passcode set, *Auto* retries over the internet. |
| **"APRS-IS receive only"** | No passcode set, or it was rejected (hover the pill to see which). |
| **Times are an hour off** | Untick *The iGate's clock is set to UTC* (or set the iGate to UTC). |
| **Another program uses KISS too** | Fine: the viewer only connects for a moment when it sends. Give each program its own SSID. |
| **Window is blank** | Install or repair the [WebView2 runtime](https://developer.microsoft.com/microsoft-edge/webview2/). |

---

## Credits

- **[CA2RXU LoRa_APRS_iGate](https://github.com/richonguzman/LoRa_APRS_iGate)**, by Ricardo Guzmán CA2RXU and contributors: the firmware this app is built around.
- **[aprslib](https://github.com/rossengeorgiev/aprs-python)**: APRS parsing and APRS-IS.
- **[Leaflet](https://leafletjs.com/)** and **[Leaflet.heat](https://github.com/Leaflet/Leaflet.heat)**: map.
- **[OpenStreetMap](https://www.openstreetmap.org/copyright)** contributors and **[OpenTopoMap](https://opentopomap.org/)**: map tiles.
- **[APRS symbols](https://github.com/hessu/aprs-symbols)** by Heikki Hannikainen OH7LZB (CC BY-SA 2.0).
- **[pywebview](https://pywebview.flowrl.com/)**: desktop window.

## Licence

MIT. See [LICENSE](LICENSE). Transmitting is your responsibility under your licence conditions.
