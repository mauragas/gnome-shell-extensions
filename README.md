# GNOME Shell Extensions

Source repository for GNOME Shell extensions maintained by Karolis Mauragas.

- Repository: [github.com/mauragas/gnome-shell-extensions](https://github.com/mauragas/gnome-shell-extensions)
- Issues and feature requests: [github.com/mauragas/gnome-shell-extensions/issues](https://github.com/mauragas/gnome-shell-extensions/issues)
- Security reporting: [`SECURITY.md`](SECURITY.md)

## Repository layout

```text
extensions/
└── <extension-uuid>/
    ├── extension.js
    ├── metadata.json
    ├── stylesheet.css
    ├── README.md
    └── install.sh
```

Each extension lives in a directory named after its GNOME Shell UUID. That mirrors the path GNOME expects under `~/.local/share/gnome-shell/extensions/`, which keeps symlink-based local installs simple and avoids repo-specific glue.

Supporting files such as `prefs.js`, `shared.js`, `lib/`, `ui/`, `tests/`, and a local `package.json` can live alongside the runtime files when an extension needs them.

> **Moved:** Razer Cooling Pad (standalone Python/`systemd` helper, never a
> GNOME Shell extension) now lives in
> [linux-apps](https://github.com/mauragas/linux-apps) at
> `apps/razer-cooling-pad/`.

## Extensions in this repository

| Extension | UUID | GNOME Shell | Folder | Notes |
| --- | --- | --- | --- | --- |
| Hosts Ads Blocker | `hosts-ads-blocker` | 46–48 | `extensions/hosts-ads-blocker/` | Aggregate ad/tracker/malware blocklists and apply them to the system hosts file |
| Audio Device Switcher | `audio-device-switcher` | 46–48 | `extensions/audio-device-switcher/` | Select and persist default audio output/input devices from the top bar |
| Folder Mirror | `folder-mirror` | 46–48 | `extensions/folder-mirror/` | Mirror local development folders with rsync/Unison from the top bar |
| Monitor Layout Switcher | `monitor-layout-switcher` | 46–48 | `extensions/monitor-layout-switcher/` | Switch between saved multi-monitor layouts from the top bar |
| Razer Keyboard RGB Control | `razer-keyboard-rgb-control` | 46–48 | `extensions/razer-keyboard-rgb-control/` | OpenRazer-powered RGB presets and per-key control for the Razer BlackWidow V3 Tenkeyless |
| Clipboard Picker | `clipboard-picker` | 46–48 | `extensions/clipboard-picker/` | Save copied text, pin favorites, and pick from favorites/history with a custom shortcut popup |

Per-extension usage and troubleshooting notes live next to the source:

- [`extensions/hosts-ads-blocker/README.md`](extensions/hosts-ads-blocker/README.md)
- [`extensions/audio-device-switcher/README.md`](extensions/audio-device-switcher/README.md)
- [`extensions/folder-mirror/README.md`](extensions/folder-mirror/README.md)
- [`extensions/monitor-layout-switcher/README.md`](extensions/monitor-layout-switcher/README.md)
- [`extensions/razer-keyboard-rgb-control/README.md`](extensions/razer-keyboard-rgb-control/README.md)
- [`extensions/clipboard-picker/README.md`](extensions/clipboard-picker/README.md)

## Install an extension

Install one extension from its directory — run the two lines below once,
with the folder replaced by the extension you want (for example
`extensions/hosts-ads-blocker`, `extensions/audio-device-switcher`,
`extensions/folder-mirror`, `extensions/monitor-layout-switcher`,
`extensions/razer-keyboard-rgb-control` or
`extensions/clipboard-picker`):

```bash
cd extensions/<extension-folder>  # e.g. extensions/hosts-ads-blocker
./install.sh
```

The installer symlinks the extension into `~/.local/share/gnome-shell/extensions/<uuid>` and compiles its GSettings schema locally.

## Adding more extensions

- Create `extensions/<uuid>/` and keep the runtime files at that directory root.
- Put GSettings schemas in `schemas/`.
- Add supporting directories such as `lib/`, `ui/`, or `tests/` only when they are genuinely useful.
- Commit source files only; keep generated artifacts such as `schemas/gschemas.compiled` out of git.
- Include a local `README.md` and an `install.sh` (or equivalent) for each extension.
- Update this README when a new extension is added.

## Project policies

- License: [`LICENSE`](LICENSE)
- Support: [`SUPPORT.md`](SUPPORT.md)
- Security reporting: [`SECURITY.md`](SECURITY.md)
