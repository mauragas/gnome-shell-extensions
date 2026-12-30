# audio-device-switcher

GNOME Shell extension that lets you select and persist default audio output and input devices from the top bar. Automatically applies saved defaults when devices reconnect (e.g., after reboot or dock connect).

## Features

- **Panel indicator** with dropdown listing all audio output and input devices
- **Persistent defaults** — saved by a stable device identifier derived from the audio device origin plus the monitor/device label, so ALSA/PipeWire HDMI renumbering does not break preferences after reboot
- **Auto-apply** on device connect — when your preferred device appears, it becomes the default automatically
- **Saved-output stabilization toggle** — optionally writes a targeted WirePlumber rule that disables suspend and adds ALSA headroom for choppy HDMI/DisplayPort monitor audio
- **Playback-safe device disabling** — disabling or re-enabling devices no longer restarts WirePlumber immediately, avoiding broken live streams in media apps
- **WirePlumber restart** workaround — if the preferred HDMI/DisplayPort audio sink doesn't appear after a dock connects, restarts WirePlumber to force device re-enumeration

## How it works

Uses the **Gvc (GNOME Volume Control)** API — the same one GNOME Shell's own quick settings use — for reliable, event-driven audio device management. No CLI tools or text parsing needed.

Preferences are keyed on a stable device ID derived from GVC metadata such as the audio device origin and the monitor/device label (for example, `Example Monitor`) and only fall back to port-specific metadata when two devices would otherwise collide. This avoids relying on PipeWire `node.name` or HDMI slot labels, which can change when ALSA renumbers HDMI/DisplayPort outputs after reboot.

If you already have an older saved preference based on `HDMI 1` / `HDMI 2` style identifiers, select your monitor once from the panel menu to migrate it to the newer monitor-based key.

### Stable output matching

The diagram below shows how the extension identifies the exact output device, how it avoids unstable `HDMI 1` / `HDMI 3` numbering, and why the saved preference still matches after reboot.

```mermaid
flowchart TD
    A["GNOME Shell GVC reports live UIDevice objects"] --> B["For each output, read monitor metadata:<br/>origin + device label + stream metadata"]
    B --> C{"Is origin + device label unique<br/>among current live outputs?"}
    C -- Yes --> D["Stable key = origin + desc<br/>Example: origin:GPU audio + desc:Example Monitor"]
    C -- No --> E["Add tie-breakers:<br/>sysfs-path + port"]
    D --> F["Save preferred output key in GSettings"]
    E --> F
    F --> G["After reboot or reconnect,<br/>rebuild the live output list"]
    G --> H["For each live output, generate aliases:<br/>new stable key<br/>legacy key<br/>label-only key<br/>WirePlumber description key"]
    H --> I{"Does the stored key match<br/>any alias for this live device?"}
    I -- Yes --> J["Apply this exact live output"]
    I -- No --> K{"Is the stored key an old<br/>HDMI-slot key such as HDMI1?"}
    K -- Yes --> L["Skip pointless WirePlumber restart<br/>and ask for one-time reselect"]
    K -- No --> M["Use normal missing-device handling<br/>including optional WirePlumber restart"]
    J --> N["Result: if a monitor moves from HDMI 1 to HDMI 3,<br/>the saved monitor label still matches after reboot"]
```

### What is considered the exact same monitor output

- The extension does **not** trust transient output labels such as `HDMI 1`, `HDMI 2`, or `HDMI 3` as the primary identity.
- The primary identity is built from:
  - the audio device **origin** such as the GPU or dock audio device
  - the user-visible **device label** exposed by GVC and PipeWire, for example `Example Monitor`
- In a setup where each monitor exposes a distinct label, this is enough to keep the same monitor output stable across reboot even if ALSA renumbers the HDMI slot.
- If two live outputs have the same origin **and** the same visible label, the extension appends `sysfs-path` and port metadata as a tie-breaker so both outputs can still be distinguished while they are connected at the same time.

### Why it survives reboot better than the old approach

- **Old behavior:** saved keys could be based on values like `sysfs:...;port:[Out] HDMI1`, which break when the same monitor later appears as `HDMI3`.
- **New behavior:** the preferred key is usually based on monitor identity, for example `origin:...;desc:Example Monitor`, so the match still succeeds after reboot when the HDMI slot number changes.
- **One-time migration:** if you already saved a legacy `HDMI 1` style key, select the monitor once from the panel menu to rewrite it using the newer monitor-based key.

### Current limitation

This strategy is exact and reboot-safe when monitors expose distinct labels. If two monitors present the same label on the same audio origin, the extension has to fall back to port-specific tie-breakers, which are less reboot-stable than a true EDID or serial-based mapping.

## Files

| File                    | Description                                         |
|-------------------------|-----------------------------------------------------|
| `extension.js`          | Panel menu, device switching, auto-apply            |
| `selection.js`          | Device selection handling and menu labels           |
| `shared.js`             | Monitor/ALSA/PipeWire metadata, WirePlumber helpers |
| `shared-pure.js`        | Pure parsing and config helpers                     |
| `device-key.js`         | Shared device-key parsing and formatting            |
| `prefs.js`              | GTK4/Adwaita preferences window                     |
| `verify-gnome-smoke.sh` | Current-session GNOME smoke verifier                |
| `stylesheet.css`        | Menu styling                                        |
| `metadata.json`         | Extension identity and metadata                     |
| `install.sh`            | Symlink installer + schema compiler                 |
| `schemas/*.gschema.xml` | GSettings schema                                    |

## Install

```bash
cd extensions/audio-device-switcher
chmod +x install.sh
./install.sh
```

Then restart GNOME Shell:

- **Wayland:** log out and log back in
- **X11:** Alt+F2 → `r` → Enter

Enable the extension:

```bash
gnome-extensions enable audio-device-switcher
```

## Usage

1. Click the headphones icon in the top bar
2. Select your preferred **output** device — it becomes the default and is saved
3. Select your preferred **input** device — same
4. If your saved monitor output is choppy, open **Preferences** and enable **Stabilize Saved Output**
5. After reboot or dock reconnect, the saved devices are automatically applied

- The checked item is the device currently active right now.
- A `(preferred)` suffix marks the saved device that the extension will try to auto-apply later.
- Clicking the already-checked device saves it as preferred too.

Devices marked as **hidden** disappear from Audio Device Switcher immediately.

Devices marked as **disabled** are staged immediately in Audio Device Switcher and
fully applied on the next WirePlumber restart or next login. This avoids
interrupting active playback streams in media applications.

When **Stabilize Saved Output** is enabled for a saved output, the extension
writes a targeted WirePlumber rule for that output, keeps suspend disabled, and
adds extra ALSA headroom. This is mainly intended for flaky HDMI /
DisplayPort monitor audio paths. Applying or removing the toggle restarts
WirePlumber once so the new rule takes effect.

## Preferences

Open preferences via the menu or:

```bash
gnome-extensions prefs audio-device-switcher
```

| Setting                | Default | Description                                                                                        |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------- |
| Auto-Apply on Connect  | On      | Automatically switch when the saved preferred device connects                                      |
| Restart WirePlumber    | On      | Restart WirePlumber if preferred HDMI output doesn't appear                                        |
| Stabilize Saved Output | Off     | Add a WirePlumber rule that disables suspend and adds ALSA headroom for the currently saved output |

## Testing

Run the regression and integration tests from the extension directory:

```bash
cd extensions/audio-device-switcher
npm test
```

The test suite covers menu state labelling, signal-device resolution,
current-device reapply behavior, and switching output devices back and forth
between laptop speakers and monitor audio.

To run the live-device suite against the audio hardware that is already present
on the machine, use:

```bash
cd extensions/audio-device-switcher
npm run test:live
```

The live suite detects the currently available sinks and sources before the
tests start, skips hardware-specific scenarios if not enough devices are
available, temporarily changes the system defaults to verify switching, and
restores the original defaults when each test finishes.

To smoke-check the extension against the current GNOME session, run:

```bash
cd extensions/audio-device-switcher
./verify-gnome-smoke.sh
```

This verifier checks that:

- GNOME Shell exposes the extensions D-Bus interface
- the extension is installed, enabled, and `ACTIVE`
- GNOME Shell reports no extension runtime errors
- the extension schema is readable from the installed `schemas/` directory
- the extension schema contains the saved-output stabilization key
- `auto-apply` and `wireplumber-restart` survive a reversible GSettings round-trip

If you want a non-invasive read-only check that skips the temporary boolean
round-trip, use:

```bash
cd extensions/audio-device-switcher
./verify-gnome-smoke.sh --read-only
```

The smoke verifier does **not** automate the top-bar menu UI and does not cover
hardware-sensitive behavior such as monitor hotplug, screen lock/unlock audio
restore, or real device switching races. Keep those checks in the manual GNOME
verification path or the live audio test suite.

## Requirements

- GNOME Shell 46, 47, or 48
- PipeWire with WirePlumber (standard on modern GNOME)
