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
- If `probe` shows `"present": true` but the fan or RGB still do not react, check the cooling pad's external power supply and hardware power button first.

## Requirements

- `python3`
- optional: `python3-hid` for direct fan control
- optional: `udev` rules for non-root direct lighting and fan access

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
