# Razer Cooling Pad

A standalone Python wrapper plus bundled HID helper for managing the `Razer Laptop Cooling Pad` (USB `1532:0f43`).

This is **not** a GNOME Shell extension: there is no `extension.js` or `metadata.json`, and the installer does not place anything under `~/.local/share/gnome-shell/extensions/`. Instead it copies the helper to `~/.local/lib/razer-cooling-pad/` and installs a user `systemd` service, similar to the boot-restore script bundled with [`razer-keyboard-rgb-control`](../razer-keyboard-rgb-control/).

This folder lives in this repository at `extensions/razer-cooling-pad/`:

- Source: [github.com/mauragas/gnome-shell-extensions](https://github.com/mauragas/gnome-shell-extensions)
- License: [`../../LICENSE`](../../LICENSE) (MIT)

It provides two actions:

- `apply` — store the default profile, set fan speed to `18%`, and keep RGB lighting solid red when the pad appears later or reconnects
- `shutdown` — stop the active profile daemon, release fan control, switch the LEDs off, and return the pad to normal mode when it is still connected

The included installer copies the wrapper plus the helper into `~/.local/lib/razer-cooling-pad/` and installs a persistent user `systemd` service so the profile daemon runs for the full user session and releases control automatically when the service stops.

## Runtime behavior

- The user service now runs the keepalive loop as the main `systemd` process instead of spawning a detached background helper.
- If the cooling pad is unplugged and replugged, or powered on after login, the profile daemon retries automatically and restores the default red profile.
- When the profile daemon receives `SIGINT` or `SIGTERM`, it releases fan control back to the pad before exiting.
- This avoids relying on a separate shutdown oneshot service, which did not run reliably during poweroff on this setup.

## Hardware note

- The script treats USB detection as the cooling pad being "on" enough to manage.
- If `probe` shows `"present": true` but the fan or RGB still do not react, check the cooling pad's external power supply and hardware power button first. With `python3-hid` installed the daemon also detects this powered-off-but-plugged-in case (known fan readback at 0 RPM) for the alerts below; without it, only the USB-unplugged case is detectable.

## Off / overheating alerts

The profile daemon also watches whether the pad is actually cooling:

- **Off** means USB absent, or USB present with a known fan readback of 0 RPM while the daemon is commanding the fan. USB present with unknown fan readback (e.g. no `python3-hid`) is not treated as off.
- After boot/login, and again on every later on→off transition, there is a **20s grace period**. If the pad is on by then, no notification is sent. If it is still off, exactly **one** notification is sent, including a snapshot of current temperatures when sensors are readable.
- While the pad stays off, temperatures are polled every 5s. When any component reaches its threshold, a critical notification listing the offending temperatures is sent and repeated at most every **60s**, replacing the previous notification instead of stacking new ones.
- Turning the pad back on stops the alerts silently (no confirmation notification) and resets the episode, so the next off period gets a fresh grace period and initial notification.

| Component | Threshold |
| --- | --- |
| CPU | 80°C |
| GPU | 80°C |
| SSD (NVMe Composite) | 70°C |

Temperatures are read unprivileged from `hwmon` sysfs by driver name — CPU: `k10temp`, `coretemp`, `zenpower`; GPU: `amdgpu`, `nouveau`; SSD: `nvme` — with an `nvidia-smi` fallback when no GPU hwmon sensor exists. Notifications are sent with `notify-send` and need an active desktop session; if they cannot be shown, the daemon logs to the journal and keeps running. If no sensors are readable, the initial "pad is off" notification still fires, but no overheating repeats can trigger.

All tunables (`OFF_GRACE_SECONDS`, `WATCH_POLL_SECONDS`, `OVERHEAT_REPEAT_SECONDS`, `CPU_TEMP_THRESHOLD_C`, `GPU_TEMP_THRESHOLD_C`, `SSD_TEMP_THRESHOLD_C`) are constants at the top of `cooling-pad-hid.py`.

## Requirements

- `python3`
- optional: `python3-hid` for direct fan control
- optional: `udev` rules for non-root direct lighting and fan access
- optional: `notify-send` (`libnotify-bin`) for off/overheating desktop notifications

## Install

```bash
bash install.sh
```

The installer:

1. Copies `razer_cooling_pad.py` into `~/.local/lib/razer-cooling-pad/`
2. Copies the bundled `cooling-pad-hid.py` next to it
3. Copies the optional `udev` rules into `~/.local/lib/razer-cooling-pad/udev/`
4. Installs `razer-cooling-pad.service` into `~/.config/systemd/user/`
5. Stops any previously running detached helper left by older installs
6. Removes the legacy `razer-cooling-pad-shutdown.service` if it exists
7. Reloads the user `systemd` manager, enables the persistent service, and restarts it immediately

## Verify

Safe probe:

```bash
python3 ~/.local/lib/razer-cooling-pad/razer_cooling_pad.py probe
```

Expected result:

- JSON output is printed
- `"present": true` means the pad is detected over USB
- if write access is missing, the JSON explains whether you need the bundled `udev` rules and `python3-hid`

Check whether the reconnectable profile daemon is active:

```bash
python3 ~/.local/lib/razer-cooling-pad/razer_cooling_pad.py apply
python3 ~/.local/lib/razer-cooling-pad/cooling-pad-hid.py fan-status
```

Expected result:

- `apply` returns JSON with either `"ok": true` or `"deferred": true`
- `fan-status` shows `"keepaliveActive": true` after the profile has been applied
- if the pad is powered on later or replugged, the keepalive process reapplies the red profile automatically

Check the temperatures and off/on state the alert watcher uses (sends no notifications):

```bash
python3 ~/.local/lib/razer-cooling-pad/cooling-pad-hid.py thermal-status
```

Expected result:

- JSON with `"padOff": false` while the pad is cooling, `"padOff": true` when it is off
- a `readings` list with CPU, GPU, and each NVMe SSD temperature in °C
- the active `thresholds` (CPU/GPU 80°C, SSD 70°C)

Inspect the installed services:

```bash
systemctl --user status razer-cooling-pad.service
journalctl --user -u razer-cooling-pad.service -n 50 --no-pager
```

## Optional hardware access rules

For direct lighting writes without root:

```bash
sudo install -Dm644 \
  ~/.local/lib/razer-cooling-pad/udev/70-razer-laptop-cooling-pad-hidraw.rules \
  /etc/udev/rules.d/70-razer-laptop-cooling-pad-hidraw.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=hidraw
```

For direct fan control through the optional Python `hid` backend:

```bash
sudo apt install python3-hid
sudo install -Dm644 \
  ~/.local/lib/razer-cooling-pad/udev/71-razer-laptop-cooling-pad-usb.rules \
  /etc/udev/rules.d/71-razer-laptop-cooling-pad-usb.rules
sudo udevadm control --reload-rules
sudo udevadm trigger --subsystem-match=usb --attr-match=idVendor=1532 --attr-match=idProduct=0f43
```

Replug the cooling pad after installing the USB rule.

## Tests

```bash
python3 -m unittest discover -s tests -v
```

Run the command from this directory (`extensions/razer-cooling-pad/`).

## Default profile

The default profile is fan `18%` with solid red (`255 0 0`) lighting. It is defined in two places that must be kept in sync:

- `DEFAULT_FAN_PERCENT` / `DEFAULT_RED_RGB` in `razer_cooling_pad.py` (used by manual `apply`)
- the `profile-daemon 18 255 0 0` arguments in `systemd/razer-cooling-pad.service` (used at login)
