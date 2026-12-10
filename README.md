# MGU Wi-Fi Tune (`mgu-wifi-tune`)

RAM-only NXP `88W9098` (`moal`) Wi-Fi driver tuning and iDrive 7 control app for BMW MGU head units, packaged for the [mgu Store](https://github.com/robertnisipeanu/mgu-store).

## Why this exists

On BMW iDrive 7 MGU head units equipped with the NXP `88W9098` (`moal` / `mlan`) Wi-Fi radio, Wireless Android Auto over 5 GHz P2P (`p2p-wfd0-0`) can suffer from heavy UI stutter, slow idle-to-pan ramp-up, TCP `cwnd` collapse, and video frame drops—especially with Qualcomm `WCN7861` (Wi-Fi 7) phones.

Three RAM-only NXP `moal` driver tweaks (`SIOCDEVPRIVATE+1` / `0x89F1`) mitigate the driver-side bottlenecks without modifying `/` or any stock BMW binaries:

| Setting | Stock | Tuned (default) | Effect |
|---|---|---|---|
| **TCP ACK coalescing/dropping** (`tcpackenh`) | `1` (on) | `0` (off) | Eliminates ~56–59% driver-side TCP ACK dropping (`tcp_ack_drop_cnt` → `0`), allowing TCP `cwnd` to grow smoothly. |
| **RX Block-Ack window** (`addbapara` `rxwinsize`) | `64` | `16` *(also supports `32`, `64`)* | Reduces A-MPDU reorder stalls and cuts 1080p queue-overflow frame drops in half. |
| **A-MSDU aggregation** (`addbapara` `tx/rx amsdu` + `amsduaggrctrl`) | `1` (on) | `0` (off) | Avoids A-MSDU framing overhead and retries over the asymmetric phone → MGU link. |

> **Note:** Changing `rx_win_size` or `disable_amsdu` updates `Tx BA` immediately, while the active `Rx reorder table` (`Phone → MGU`) renegotiates when the phone toggles Wi-Fi off/on (or reconnects on the next drive). `tcpackenh` takes effect immediately with no reconnect.

## Components

| Path | Component ID | Kind | Description |
|---|---|---|---|
| [`native/mgu-wifi-tune`](native/mgu-wifi-tune) | `mgu-wifi-tune` | `tool` | Root systemd daemon (`mgu-wifi-tune.service`) + 2.5 KB static x86_64 ELF `mgu-wifi-ioctl` helper. Auto-applies tweaks on boot and whenever `p2p-wfd0-0` is created/recreated via `NETLINK_ROUTE`. Restores stock RAM parameters on uninstall (`deactivate`). |
| [`apps/mgu_wifi_tune`](apps/mgu_wifi_tune) | `mgu_wifi_tune` | `app` | iDrive 7 RHMI control panel (**MGU Wi-Fi Tune**). Lets you toggle each tweak live, restore stock defaults, and view live NXP driver readback, TCP ACK drops, active RX Block-Ack negotiation, PHY errors, and RX/TX throughput. |

## Install via mgu Store

1. Open **mgu Store** in the car (or via the Store phone page) → **Settings → Sources → Add source**.
2. Add GitHub repository **`beele/mgu-wifi-tune`** (channel: **Releases**).
3. Install **MGU Wi-Fi Tune** (`mgu_wifi_tune`). The Store installs the `mgu-wifi-tune` background daemon first automatically.
4. Restart the head unit if prompted so `mgu-wifi-tune.service` starts on boot. (The `activate` hook already applies the tweaks in RAM during installation.)

To revert everything completely, remove **MGU Wi-Fi Tune** from the Store—the `deactivate` hook immediately restores stock NXP RAM parameters (`tcpackenh=1`, `addbapara 65535 64 64 1 1`, `amsduaggrctrl=1`).

## Configuration (optional, via SSH)

Persistent configuration lives at `/var/opt/mgu-wifi-tune/mgu-wifi-tune.conf`:

```ini
interface = p2p-wfd0-0
disable_tcp_ack_drop = on
rx_win_size = 16
disable_amsdu = on
```

Changes made in the iDrive 7 app are saved to this file atomically and applied immediately.

## Development & Publishing

### Build & Test

Requires Node.js, Python 3, and `clang` (no Docker needed):

```sh
make -C native/mgu-wifi-tune test
node apps/mgu_wifi_tune/tools/test_control.js
node apps/mgu_wifi_tune/tools/test_page.js
node release/release.js check
```

### Publish a Catalog Release

1. Push commits to `main`.
2. Run **Actions → Release** (`workflow_dispatch`) on GitHub:
   - First run with **Dry run = true** to verify versions and reproducible artifact hashes.
   - Run with **Dry run = false** to publish `mgu-wifi-tune@<ver>`, `mgu_wifi_tune@<ver>`, and the `catalog` release (`catalog.json` + `mgu_wifi_tune.png`).

For offline USB stick testing:

```sh
MGU_PUBLISH=dir:release/usb node release/release.js publish
```

## Safety

- **Zero rootfs modifications:** never remounts `/` read-write, never modifies `/etc/aapd.conf`, never restarts `aapd` or `carplay`, and never touches `band_80211ax` or ConnMan channel settings.
- **Hardware guarded:** checks `/proc/mwlan` before issuing any IOCTL; cleanly reports *Unsupported (no NXP Wi-Fi)* on non-NXP head units without errors.
- **Zero background polling overhead when closed:** uses passive `NETLINK_ROUTE` (`RTMGRP_LINK`) watching and only reads `/proc/mwlan` counters while the iDrive 7 app screen is open.

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)). Build/release tooling under `tools/` and `release/` is derived from [robertnisipeanu/idrive-apps](https://github.com/robertnisipeanu/idrive-apps) (GPL-3.0-or-later).
