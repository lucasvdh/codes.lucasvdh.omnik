# Omnik WiFi module protocols

How the app talks to the WiFi module. The code links here instead of repeating these tables.

## Binary protocol, TCP port 8899

Used for polling when it works, because it has more data than HTTP.

### Request (16 bytes, `OmnikProtocol.buildRequest`)

| Bytes | Content |
| --- | --- |
| 0–3 | header `68 02 40 30` |
| 4–7 | WiFi module S/N as 4 bytes, little-endian |
| 8–11 | the same S/N again |
| 12–13 | command `01 00` |
| 14 | checksum: low byte of 115 + sum of bytes 4–11 |
| 15 | end `16` |

The S/N must fit in 32 bits. Some modules with a S/N starting with 604 or 646 have a larger number; those can't use this protocol and are polled over HTTP.

### Response (`OmnikProtocol.parseResponse`)

Offsets follow the InverterMsg format from Woutrrr/Omnik-Data-Logger. A response of 70 bytes or less is an error or acknowledgement, not data.

| Offset | Field | Encoding |
| --- | --- | --- |
| 15–30 | inverter name | ASCII, 16 bytes |
| 31 | temperature | Int16BE, /10 °C |
| 51, 53, 55 | AC voltage L1/L2/L3 | Int16BE, /10 V; the app averages the positive phases |
| 57 | AC frequency | UInt16BE, /100 Hz |
| 59, 63, 67 | AC power L1/L2/L3 | Int16BE, W; the app sums the positive phases |
| 69 | energy today | UInt16BE, /100 kWh |
| 71 | energy lifetime | UInt32BE, /10 kWh |

Sensors a model doesn't have report `0xFFFF` (UInt16), `0xFFFFFFFF` (UInt32) or `-1` (Int16). The parser turns them into `NaN`; written as-is they would show up as 655.35 kWh.

An offline inverter whose module still answers sends temperature `0xFF2E` (-21.0 °C) with all other live values 0; that temperature becomes `NaN` too.

The module can also send text messages (byte 3 is `0xF0` instead of `0xB0`). The parser skips those in front of the data frame; anything after it is ignored. A message is as long as its length byte (byte 1) plus 14. Both cases come from klaasnicolaas/python-omnikinverter.

A response can arrive in several TCP chunks, so the client collects chunks until the stream is quiet for 500 ms.

## HTTP, `/js/status.js` on port 80

Used during pairing (it contains the WiFi module S/N) and as fallback for polling. It has no voltage, frequency or temperature.

- `var m2mMid = "..."`: WiFi module S/N
- `var wlanMac = "..."`, `var version = "..."`: MAC address and WiFi firmware
- the inverter fields are in `webData = "..."` (older firmware) or `myDeviceArray[0] = "..."` (newer firmware, #1), comma-separated:

| Index | Field |
| --- | --- |
| 0 | inverter S/N |
| 1 | master firmware |
| 2 | slave firmware |
| 3 | model, e.g. `omnik3000tl` |
| 4 | rated power (W) |
| 5 | current AC power (W) |
| 6 | energy today, 0.01 kWh |
| 7 | energy lifetime, 0.1 kWh |
| 9 | status (1 idle, 2 or 3 generating) |

An empty `myDeviceArray` or `yz_device_num = "0"` while `m2mMid` is present means the inverter is asleep, not that the firmware is unsupported. The page can also hold the home Wi-Fi name and key; the diagnostic report redacts those.

Some modules require basic auth (often `admin`/`admin`, on the NS series `admin`/`500005`).

## HTTP, `/status.html` on port 80

Some modules answer `/js/status.js` with a 404 or a blank page and have separate variables in `/status.html` instead (#30). The app only requests this page when `status.js` is unusable: any HTTP error (401 included), no answer after connecting, a dropped connection, a response that isn't valid HTTP or unusable content. If the module can't be reached at all, the app stops right away. A 401 only leads to a login prompt when no page gives readings. The device stays on protocol `http`.

| Variable | Field |
| --- | --- |
| `cover_mid` | WiFi module S/N |
| `webdata_sn` | inverter S/N, not usable as WiFi module S/N |
| `webdata_msvn`, `webdata_ssvn` | master and slave firmware |
| `webdata_pv_type` | model |
| `webdata_now_p` | current AC power (W) |
| `webdata_today_e` | energy today, kWh (not scaled, unlike `status.js`) |
| `webdata_total_e` | energy lifetime, kWh (not scaled) |
| `cover_ver`, `cover_sta_mac` | WiFi firmware and MAC address |

- Source: the Omnik2500tl fixture in klaasnicolaas/python-omnikinverter, and the script and page of an Omniksol-3k-TL3-S-NS (#30). That page leaves the model, firmware and rated power empty. On that module `/js/status.js` gives a response browsers can't parse as HTTP (Safari error -1017), and `cover_mid` is the 10-digit number on the stick without its leading zero.
- Another variant (an Omniksol 3000TL, also in #30) has no `var webdata_*` at all: `status.html` is an empty template that loads `js/slave.js`, `js/status.js` and `js/utils.js`. Not supported through this page; where its readings come from is unknown. It holds the Wi-Fi name in `addCfg('sta_ssid', ...)`, which the diagnostic report redacts.
- At night the module is normally off together with the inverter, so the page is unreachable. An empty `webdata_now_p` is treated as asleep too, as a precaution; it has not been seen in practice.

## HTTP, `/status.json?CMD=inv_query` on port 80

Tried last, when both other pages are unusable. Seen on an omnik2000tl2 (fixture in the same Python library), not yet on a module of our own users.

| Key | Field |
| --- | --- |
| `i_sn` | inverter S/N, can be empty |
| `i_ver_m`, `i_ver_s` | master and slave firmware |
| `i_modle` | model (spelled like this) |
| `i_pow_n` | current AC power (W) |
| `i_eday`, `i_eall` | energy today and lifetime, kWh (not scaled) |
| `g_ver` | WiFi firmware |

- There is no WiFi module S/N on this page, so pairing asks the user for it. With a manual S/N the app tries TCP first and then the status pages.
- `i_eday` and `i_eall` can both be `0.0` while the inverter is producing. Equal values are ignored.

Not supported: `inverter.cgi` (newer Solis sticks), and old modules that only have `home.html` or `home.asp` when TCP doesn't work either.

## Discovery

The modules don't announce themselves (no mDNS or SSDP), so the app uses Homey's **MAC discovery strategy** (`.homeycompose/discovery/omnik-wifi-module.json`). Homey finds devices via ARP by MAC prefix.

- Prefixes seen on Omnik modules: `AC:CF:23` and `F0:FE:6B`, both Hi-Flying, the WiFi chip vendor. Other IoT devices use the same chip, so a result is only a candidate; pairing probes it.
- The strategy is deliberately **not** linked to the driver with `"discovery"`. A linked strategy makes Homey manage availability, and the module disappears every night while the device must stay available. The driver uses it the way Athom's own apps use an unlinked strategy: `getDiscoveryResults()`, `strategy.on("result")` and `result.on("addressChanged")`.
- The device's MAC is in the store (`mac`), set at pairing (discovery result or ARP) or learned after the first successful poll for older devices. When Homey sees that MAC at another address, the device switches its `ip` setting.
- Not used: XtheOne/Inverter-Data-Logger finds modules with a UDP broadcast of `WIFIKIT-214028-READ` to port 48899 (answer `IP,MAC,S/N`). That would be a custom mechanism next to Homey's own discovery.
