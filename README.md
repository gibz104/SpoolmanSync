# SpoolmanSync

**Automatic Bambu Lab and Creality filament tracking for Spoolman via Home Assistant.**

![Build Status](https://github.com/gibz104/SpoolmanSync/actions/workflows/docker-publish.yml/badge.svg)
[![GitHub stars](https://img.shields.io/github/stars/gibz104/SpoolmanSync?style=social)](https://github.com/gibz104/SpoolmanSync)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE.txt)
[![Ko-Fi](https://img.shields.io/badge/Ko--fi-Support%20this%20project-ff5f5f?logo=ko-fi)](https://ko-fi.com/gibz104)

SpoolmanSync is a web app for AMS filament management and [Spoolman](https://github.com/Donkie/Spoolman) inventory sync. It tracks which spool is loaded in each printer slot, deducts filament used during every print, monitors AMS/CFS humidity, and warns you before a spool runs out.

Works with **Bambu Lab** (X1C, P1S, P2S, A1, A2L, H2D, H2C, X2D, H3C, P3C with AMS, AMS 2 Pro, AMS HT, AMS Lite, AMS 3H, AMS 3P) and **Creality** (K1, K2, K2 Plus, Hi, Ender 3 V3 with CFS or external spool). Supports filament from **any brand**. No YAML editing required.

[Install](#installation) · [Features](#features) · [Compare Tools](#how-spoolmansync-compares) · [Screenshots](#screenshots) · [FAQ](#faq)

![SpoolmanSync dashboard showing Bambu Lab AMS with live drying controls and Creality CFS side by side, assigning a third-party spool to a Bambu tray](docs/images/hero-demo.gif)

## Features

### Printers and Spools
- **Unified dashboard**: View Bambu Lab AMS units, Creality CFS units, external spools, and virtual dry boxes on one screen.
- **Any filament brand**: Works with Polymaker, Sunlu, Elegoo, Hatchbox, eSUN, Bambu Lab, and generic spools.
- **Click, QR, NFC, and OpenPrintTag assignment**: Assign spools from the web UI, print QR label sheets, write NFC stickers, scan Spoolman 0.27+ spool/filament tags and slot tags, decode OpenPrintTag spools (Spoolman 0.27.1+), or pair ESPHome/PN532 hardware readers via Spoolman's tag scan relay.
- **Quick scale weigh-in & AMS estimates**: Enter a spool's gross scale weight inside the tray dialog (`Weigh`) to sync its remaining weight in Spoolman without leaving the dashboard, or apply a one-click Bambu AMS weight estimate (`Use AMS est.`) on RFID spools when your printer reports `remaining_weight_g`.
- **Bambu RFID auto-match & re-read**: Remembers each Bambu spool serial (`tray_uuid`) without stealing or overwriting existing serials, auto-assigns spools on future swaps, supports disabling automatic learning in Settings, and offers a one-click **Re-read RFID** action inside Bambu AMS tray dialogs (`bambu_lab.read_rfid`).
- **Bambu AMS and Creality CFS write-back (opt-in)**: Push third-party spool material, color, and nozzle temperatures back to non-RFID Bambu slots (`bambu_lab.set_filament`, with a live searchable profile picker from `bambu_lab.get_filament_data`) or Creality CFS slots (`ha_creality_ws.set_cfs_material`, requires `ha_creality_ws` 0.9.9+, experimental).
- **Home Assistant tray spool sensors (opt-in)**: Publish one `sensor.spoolmansync_*` entity per printer tray to Home Assistant via its REST API with remaining weight in grams and filament details (material, vendor, color, remaining %, spool ID, location, last dried), ready for HA dashboards and `ha-bambulab`'s AMS Card (`Custom Remaining Sensor`).
- **Per-printer auto-clear & empty-tray debounce**: Disable automatic empty-tray clearing globally or per printer (while keeping Bambu RFID auto-matching active), or add a server-side empty-tray debounce (up to 5 minutes) to ignore brief filament-loading flickers.
- **Multi-unit and localized HA**: Supports multiple AMS/CFS units per printer and non-English Home Assistant installs (German, Dutch, Spanish, Italian, French, and more).

### Usage Tracking, Safety, and Moisture
- **Automatic usage tracking**: Deducts filament live during prints and settles finished Bambu prints to slicer per-tray weights (including purge and prime tower). Cancelled prints are charged only for what printed.
- **Print history**: Lists every print under **Reports -> Recent Prints** with per-spool deductions. Unaccounted prints are flagged instead of guessed.
- **Pre-print runout guard**: Warns when a print starts if an assigned spool will run out, while ignoring trays covered by a matching backup spool on the same printer. Warn only. Never pauses printers.
- **AMS, CFS, and dry-box moisture monitoring and drying**: Live humidity and temperature pills on Bambu AMS (including AMS 3H/3P zones), Creality CFS, and Virtual Printers linked to Home Assistant sensors. Includes material-aware humidity warnings (PA/Nylon 20%, TPU/PC 25%, PETG/ABS/ASA 35%, PLA 50%), one-click AMS drying start/stop on AMS 2 Pro, AMS HT, and AMS 3H with material-safe temperature caps, and Spoolman `last_dried` tracking.
- **Flexible alerts**: Send low-stock, runout, and humidity alerts via Home Assistant persistent notifications, HA `notify.*` mobile targets, or direct Discord, ntfy, and JSON webhooks.
- **Kiosk mode**: Touchscreen layout for a dedicated spool-scanning station (such as a Raspberry Pi or tablet by your printer), working with USB readers or ESPHome/PN532 readers connected to Spoolman 0.27+.

## Screenshots

### Pre-Print Runout Guard, Moisture Monitoring, and AMS Drying
Live humidity and temperature pills for Bambu AMS, Creality CFS, and linked virtual dryer sensors, one-click AMS drying controls, and instant warnings when a print needs more filament than is left.

![Pre-print filament runout guard, AMS/CFS moisture warnings, and AMS drying controls](docs/images/alerts-and-moisture.png)

### Usage Reports and Recent Prints
Per-spool usage charts, daily usage trends, and a print-by-print deduction log across Bambu Lab and Creality printers.

![Usage reports and recent prints history](docs/images/reports-recent-prints.png)

### QR Labels, NFC, and Slot Tags
Print custom QR label sheets, write NFC sticker tags, and tag AMS trays or storage slots for tap-to-assign workflows.

![QR code label printing, NFC writing, and slot tags](docs/images/qr-nfc-labels.png)

## How SpoolmanSync Compares

| Feature | SpoolmanSync | OpenSpoolMan | SpoolEase | CFSync | Manual HA YAML |
|---|---|---|---|---|---|
| **Printers** | Bambu Lab + Creality | Bambu Lab | Bambu Lab | Creality CFS | Depends on scripts |
| **Database** | Spoolman | Spoolman | Built-in | Spoolman | Spoolman |
| **Any filament brand** | Yes | Yes | Yes | Yes | Yes |
| **Extra hardware** | None (optional phone QR/NFC) | None (optional NFC) | Dedicated console / scale | None (optional CFTag RFID) | None |
| **Install modes** | HA Add-on, Embedded Docker, External HA | Docker | Custom hardware + slicer fork | Docker | Manual YAML + Marketplace |
| **YAML editing** | None (add-on/embedded) / paste once (external) | None | None | None | Extensive |
| **Slicer-settled usage** | Yes (Bambu per-tray + Creality length) | Yes | Yes (scale + progress) | Yes | Manual templates |
| **AMS / CFS write-back** | Yes (Bambu + Creality opt-in via HA) | Bambu only | Bambu only | Creality only | Manual automation |
| **Runout, moisture & drying** | Yes (alerts + AMS 2 Pro/HT/3H drying) | No | Pre-print check (custom slicer) | No | Manual automation |
| **QR, NFC, OpenPrintTag & Kiosk** | Yes (Spoolman 0.27+ tags, relay, OpenPrintTag, slot tags) | QR / NFC | NFC + console | RFID writer (CFTag) | DIY |

> Pick **SpoolEase** if you want dedicated scale/console hardware with a custom slicer, or **OpenSpoolMan** / **CFSync** for a single-brand Docker tool without Home Assistant. Pick **SpoolmanSync** if you want one zero-YAML web app for Bambu Lab and Creality backed by Spoolman and Home Assistant.

## Installation

Choose the option that fits your setup:

### Option 1: Home Assistant Add-on (recommended for HA OS / Supervised)

[![Open your Home Assistant instance and show the add app repository dialog with a specific repository URL pre-filled.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fgibz104%2FSpoolmanSync)

1. Open **Settings -> Apps -> Install app -> ⋮ -> Repositories** (before HA 2026.2: **Settings -> Add-ons -> Add-on Store -> ⋮ -> Repositories**).
2. Add `https://github.com/gibz104/SpoolmanSync`.
3. Install **SpoolmanSync**, start it, and enable **Show in sidebar**.
4. Open SpoolmanSync from the sidebar and enter your Spoolman URL in **Settings**.

Requires [Spoolman](https://github.com/Donkie/Spoolman) plus [ha-bambulab](https://github.com/greghesp/ha-bambulab) (for Bambu Lab) or [ha_creality_ws](https://github.com/3dg1luk43/ha_creality_ws) (for Creality), both available in the Home Assistant Marketplace (formerly [HACS](https://hacs.xyz/)).

### Option 2: Embedded Mode (no Home Assistant needed)

Includes a pre-configured Home Assistant container with `ha-bambulab` and `ha_creality_ws` pre-installed.

```bash
curl -O https://raw.githubusercontent.com/gibz104/SpoolmanSync/main/docker-compose.prebuilt.yml
docker compose -f docker-compose.prebuilt.yml --profile embedded up -d
```

Open `http://localhost:3000`, then go to **Settings -> Add Printer** to add your Bambu Lab or Creality printer.

### Option 3: External Mode (existing Home Assistant)

Connects to your existing Home Assistant instance (with `ha-bambulab` or `ha_creality_ws` installed).

```bash
curl -O https://raw.githubusercontent.com/gibz104/SpoolmanSync/main/docker-compose.prebuilt.yml
docker compose -f docker-compose.prebuilt.yml --profile external up -d
```

Open `http://localhost:3000` and connect your Home Assistant in **Settings**. Printers appear automatically.

## Initial Setup

1. **Connect Spoolman**: Enter your Spoolman URL in **Settings**.
2. **Add printers**: Click **Add Printer** in add-on or embedded mode. External mode discovers printers automatically.
3. **Assign spools**: Click any tray on the dashboard and pick a spool from Spoolman.
4. **Configure tray automations**: Open **Automations** and click **Configure Automations** (one click in add-on/embedded mode; copy YAML once and restart HA in external mode). These handle Bambu RFID auto-matching and clearing empty trays. Usage tracking works without them. You can optionally enable **Reference webhook token from secrets.yaml** on the Automations page to store the webhook token as `!secret spoolmansync_token` in Home Assistant's `secrets.yaml`, and rotate the token at any time with **Regenerate token** in Settings.

> [!NOTE]
> **Upgrading from 1.x?** Re-run **Configure Automations** (or replace your external YAML) to remove legacy usage helpers. Legacy usage webhooks are ignored so nothing is deducted twice. Run only one SpoolmanSync instance per Home Assistant + Spoolman pair, since every connected instance deducts print usage.

## How It Works

```text
Printer -> Home Assistant (ha-bambulab / ha_creality_ws) -> SpoolmanSync -> Spoolman
```

SpoolmanSync stores tray assignments in Spoolman's `extra.active_tray` field using each tray's stable Home Assistant `unique_id`.

### Filament Usage Tracking
SpoolmanSync reads printer entities directly over the Home Assistant WebSocket API. No HA helpers or templates are needed.

- **Bambu Lab**: Multiplies ha-bambulab's *Print weight* sensor by progress from when extrusion starts (heating, leveling, and calibration are excluded). Finished prints settle to the slicer's per-tray grams, including purge and prime tower.
- **Creality**: Converts the printer's extruded length using the filament's density and diameter from Spoolman.
- **Multi-color & backups**: Charges each tray while it feeds and settles finished Bambu prints to the slicer split.
- **Cancelled or failed prints**: Charges only what printed. Cancelling during startup charges nothing.
- **Offline Spoolman**: Unwritten deductions are saved locally and retried once Spoolman is reachable.

### Spool Matching and Printer Write-Back
- **Manual assignment (all brands)**: Click any tray and pick a spool.
- **RFID auto-match (Bambu Lab)**: Saves each Bambu spool's serial (`tray_uuid`) on its first print, or immediately when **Suggest spools for new Bambu spools** is enabled in Settings. Automatic print-time learning never steals a serial from another spool or overwrites a different serial already stored on the spool (logging a warning on conflict). If you manage tags yourself with an NFC reader, enable **Never auto-learn Bambu RFID serials** in Settings to turn off print-time learning while keeping auto-assignment for existing tags. Creality CFS reports material-type codes rather than unique spool serials, so Creality spools match by tray assignment.
- **Automatic RFID spool creation (opt-in)**: Enable **Automatically add new RFID spools to Spoolman** in Settings to create and assign previously unseen Bambu AMS RFID spools already loaded when enabled, at startup, on reconnect, during printer discovery and dashboard refreshes, and on subsequent tray changes. Uses the reported filament name, material, color, and available remaining-weight estimate once, at creation. Uses the matching filament’s nominal weight (or assumes 1 kg) for percentage-only readings or when no weight estimate is available. A manually assigned spool without a learned serial is kept. Currently, Bambu AMS provides the required unique serial; Creality CFS uses shared material codes. Configured tray automations handle subsequent tray changes.
- **QR, NFC, OpenPrintTag, and hardware readers (all brands)**: Scan printed QR labels (including Spoolman v2 links), tap NFC stickers, scan a spool followed by a tray/slot tag, or pair an ESPHome/PN532 reader through Spoolman 0.27+'s tag scan relay (works on iOS, desktop, and Kiosk mode). Supports Spoolman 0.27+ spool and filament tags, plus OpenPrintTag decoding and one-tap spool creation on Spoolman 0.27.1+. Spoolman and Labelyard spool links (`/spool/show/<id>`) redirect directly to `/scan/spool/<id>` (preserving the Home Assistant ingress path) when pointed at SpoolmanSync's address.
- **Bambu AMS write-back (opt-in)**: Enable **Sync assigned spools to Bambu Lab printer** in Settings to push material, color, and nozzle temperatures to non-RFID Bambu slots via `bambu_lab.set_filament` (or use **Sync to printer** inside a tray dialog). Pick exact built-in or custom slicer profiles via the searchable **Bambu profile** picker (`bambu_lab.get_filament_data`) and save them to Spoolman's `bambu_profile_id` extra field for future assignments. Official Bambu RFID slots are never overwritten.
- **Creality CFS write-back (opt-in, experimental)**: Enable **Sync assigned spools to Creality CFS (experimental)** in Settings to push spool material, color, vendor, and temperatures via `ha_creality_ws.set_cfs_material` (requires `ha_creality_ws` 0.9.9+; or use **Sync to printer** inside a CFS slot dialog).

### Alerts, Moisture Tracking, and AMS Drying
Configure delivery once under **Settings -> Notification Channels**:
- **Home Assistant**: Persistent sidebar notifications and any auto-discovered HA `notify.*` service (mobile app, Pushover, etc.).
- **Direct webhooks**: Paste a Discord webhook URL, ntfy topic URL, or generic JSON endpoint directly in SpoolmanSync Settings. SpoolmanSync posts to it directly with no Home Assistant setup needed.

Supported alert types and drying controls:
- **Pre-Print Runout Guard**: Compares starting print weight (Bambu slicer + margin, or Creality minimum weight) against remaining spool weight. Ignores trays covered by a matching backup spool on the same printer. Warn only.
- **AMS, CFS, and Dry-Box Humidity**: Displays live humidity and temperature pills on Bambu AMS (exact `%`, AMS 3H/3P zone worst-case `%`, or 1-5 index), Creality CFS, and Virtual Printers linked to HA sensors. Optional alerts warn when humidity exceeds material limits (PA/Nylon 20%, TPU/PC 25%, PETG/ABS/ASA 35%, PLA 50%). Tracks `last_dried` in Spoolman via one-tap **Mark dried**, automatic detection when Bambu AMS 2 Pro / AMS HT / AMS 3H drying finishes, or when removing a spool from a Virtual Printer marked as a dryer.
- **AMS Drying Control**: Start or stop filament drying directly from the dashboard on AMS 2 Pro, AMS HT, and AMS 3H units (`bambu_lab.start_filament_drying` / `stop_filament_drying`). Temperature defaults to the safest limit for the lowest-temperature filament loaded in that AMS, caps at the hardware maximum (65 C on AMS 2 Pro, 85 C on AMS HT and AMS 3H), and displays printer-reported drying blockers (`drying_blocked`) when available on `ha-bambulab` 3.0.2+.
- **Low Stock Alerts**: Fires only when you are down to your last spool of a filament group below your percentage or gram threshold.

## Troubleshooting

- **No printers appear**: Verify `ha-bambulab` or `ha_creality_ws` is installed in Home Assistant and check the **Logs** page.
- **Nothing deducted after a print**: Open **Reports -> Recent Prints** to check the Home Assistant connection status and any warning notes on the print.
- **Tray changes not detected**: Tray changes use the generated webhook automations. In external mode, restart Home Assistant after adding `rest_command` (reloading automations is not enough), then click **Mark as Configured**. Use your host IP instead of `localhost` if HA runs on another machine. If you rotated the webhook token with **Regenerate token** in Settings, re-run **Reconfigure Automations** (or update `secrets.yaml` / `configuration.yaml` and restart HA in external mode).
- **Cannot connect to Spoolman on a custom domain (HTTP 400)**: Spoolman 0.26+ blocks unknown hostnames by default. Add your Spoolman domain to `SPOOLMAN_ALLOWED_HOSTS` in Spoolman and reconnect.
- **QR scanner or Web NFC not working**: Browsers require HTTPS for camera and Web NFC on non-`localhost` hosts. Web NFC is Android-only (Chrome, Edge, Opera, Samsung Internet) and does not run inside the HA sidebar iframe; open SpoolmanSync directly over HTTPS (and set **Settings -> QR Code / NFC URL**). On iOS or desktop, use the NFC link copy fallback or pair a hardware reader through Spoolman 0.27+'s tag scan relay.
- **Creality weight looks wrong**: Usage is converted from extruded length using the filament's density and diameter in Spoolman. Verify those values in Spoolman.
- **Print shows a warning in Recent Prints**: SpoolmanSync flags unaccounted prints instead of guessing (for example: unassigned tray, skipped objects, unconfirmed Spoolman write, power-loss resume, or HA never reporting a new weight). On `ha-bambulab` 2.2.26 or earlier, a missing print file can reuse an earlier print's weight ([ha-bambulab#2155](https://github.com/greghesp/ha-bambulab/issues/2155), fixed in 2.3.0).

## FAQ

**Does SpoolmanSync require Home Assistant?**
Yes. It reads printer data from `ha-bambulab` or `ha_creality_ws`. If you do not run Home Assistant, use Embedded Docker mode (which bundles a pre-configured HA instance).

**Does it work with non-Bambu filament?**
Yes. Filament from any brand works via click-to-assign, QR codes, or NFC tags. Only Bambu Lab RFID spools auto-match by serial.

**How accurate is filament usage tracking?**
Finished Bambu Lab prints settle to the exact slicer per-tray weight (including purge, prime tower, and AMS 3H/3P trays on `ha-bambulab` 3.0.0+; older versions split rack AMS totals by which tray fed). Cancelled prints use print progress. Creality prints use the printer's reported extruded length.

**Do I need to edit YAML?**
No for add-on and embedded modes. External mode requires pasting generated YAML once for tray-change automations. Usage tracking needs no YAML in any mode.

**Why is SpoolmanSync not in the Home Assistant Marketplace (formerly HACS)?**
The Home Assistant Marketplace only installs in-process integrations, dashboard cards, themes, and templates. SpoolmanSync runs in its own container as a Home Assistant app (add-on), so it is installed from its add-on repository under **Settings -> Apps**.

**Can I run more than one SpoolmanSync instance?**
Run one instance per Home Assistant + Spoolman pair. Every connected instance deducts print usage.

## Links

- [Changelog](CHANGELOG.md)
- [GitHub Issues](https://github.com/gibz104/SpoolmanSync/issues)
- [Home Assistant Community Thread](https://community.home-assistant.io/t/spoolmansync-automatic-filament-tracking-for-bambu-lab-printers-beginner-friendly/977383)
- [Docker Hub](https://hub.docker.com/r/gibz104/spoolmansync)

## License

MIT. See [LICENSE.txt](LICENSE.txt).
