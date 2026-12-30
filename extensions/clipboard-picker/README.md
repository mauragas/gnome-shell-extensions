# Clipboard Picker

GNOME Shell extension that saves your copied text, lets you pin favorites,
and opens a searchable picker popup with a custom shortcut so you can pick
from your favorites or your clipboard history instead of re-copying things.

## Features

- **Clipboard history** — copied text is recorded automatically and kept
  across logins/reboots (up to a configurable limit, default 100 entries).
- **Favorites** — pin any history item (or type one yourself) with an
  optional label; favorites always persist and are spared when history
  entries are evicted.
- **Picker popup** — press `<Super>v` (customizable) to open a modal
  picker next to the cursor, or click the panel icon to open it centered
  under the icon. Either way it is flipped/clamped to stay fully visible
  within the monitor borders, with live search over both lists. It opens
  on Favorites whenever any exist, and favorites also surface at the top
  of the History list:
  `↑`/`↓` navigate, `Enter` copies the selection to the clipboard and
  closes, `Tab` switches Favorites/History, `Ctrl+P` pins/unpins, `Del`
  deletes (with an inline confirm for favorites), `Ctrl+,` (or the gear
  button in the picker's header) opens Preferences, `Esc` closes. The
  History tab also has a **Clear History** button (next to the tabs) that
  wipes all history — favorites are kept — after an inline two-click
  confirm (`Esc` cancels). The Clear History button is pointer-only;
  keyboard users can use the panel menu's Clear History item instead.
- **Panel icon** — top-bar clipboard icon (left-click opens the picker,
  right-click opens a quick menu with recent favorites/history, Clear
  History, and Preferences). The icon dims while history recording is off.
- **Optional history** — turning "Record Clipboard History" off in
  Preferences stops recording **and deletes the stored history
  immediately**; favorites are kept and the History tab disappears from
  the picker. Turning it back on starts with a fresh, empty history.
- **Automatic cleanup** — on the Preferences **History Cleanup** page you
  can choose when history deletes itself: clear all of it every time
  GNOME Shell starts (after a reboot, login, or Shell restart), and/or
  delete entries older than a chosen age (in hours or days, e.g. 6 hours
  or 30 days), checked every few minutes and whenever the picker opens.
  Favorites are never deleted by automatic cleanup, and age cleanup can
  also be applied on demand with "Clean Old Entries Now".
- **Sync file** — on the Preferences **Data** group you can store
  favorites, history, and a settings snapshot in a single JSON file of
  your choosing (e.g. in a synced folder) instead of the built-in store —
  handy for backups and syncing between machines. Selecting a folder
  uses `clipboard.json` inside it. Pointing it at an existing valid file
  restores its favorites/history/settings after a Shell/extension
  restart; pointing it at a new path creates the file from the current
  data immediately; **Clear** stops using it (the file is left
  untouched). After a reinstall, set the same path again to restore
  everything. If the sync file becomes unreadable, the extension falls
  back to the built-in store and never overwrites it.
- **Privacy guards** — nothing is recorded while the screen is locked,
  empty text and items over 100 KB are skipped, identical text is
  deduplicated (moved to the top of history instead), and picking an
  item does not create a duplicate entry.

## How it works

The extension watches GNOME clipboard ownership changes (via
`MetaSelection`, with `St.Clipboard` and polling fallbacks) and records
plain-text copies. Selecting an item in the
picker copies it back to the system clipboard and attempts a synthetic
paste (`Ctrl+V`): via the Shell virtual-keyboard API where available
(mutter ≥ 47), or via `xdotool` on X11 sessions when installed (see
Requirements). Otherwise paste manually with `Ctrl+V`. When copying or
automatic pasting fails, a notification explains what happened and what
to do (e.g. install `xdotool`, or paste with `Ctrl+V`).

History and favorites live in a single JSON file at
`~/.local/share/clipboard-picker/clipboard.json` (directory `0700`, file
`0600`, written atomically). GNOME Shell and Preferences both
reload-modify-write that file, so edits made in Preferences take effect
in the picker immediately. Optionally (Preferences → **Data**), all of
it plus a settings snapshot can live in a chosen sync file instead —
the path itself stays in GSettings (`sync-file-path`) as the bootstrap
pointer, so it can be set once after a reinstall to point at an
existing backup. Settings are pushed from the sync file into GSettings
at extension startup and written back when they change; while a switch
to an existing sync file awaits a restart, or if the sync file is
unreadable, the built-in store is used and the sync file is never
overwritten.

> **Privacy note:** the store file is plain text. Anyone able to read
> your home directory as your user can read your copied text. A sync
> file placed in a synced/shared folder is likewise readable wherever
> that folder is synced — keep that in mind if you copy secrets. If you
> copy secrets (passwords, tokens), disable history in Preferences
> (which also wipes existing history) or clear it from the panel menu.
> Copies made while the screen is locked are never recorded, but beyond
> that there is no reliable "sensitive clipboard" flag available to
> Shell extensions on GNOME 46–48, so secret copies **may** be recorded
> while history is on.

Only plain text is supported in v1 (including multiline text and code).
Images, files, and rich text are not captured, and the X11 primary
selection is ignored.

## Files

| File                    | Description                                              |
| ----------------------- | -------------------------------------------------------- |
| `extension.js`          | Clipboard watcher, panel icon, keybinding, store wiring  |
| `ui/picker.js`          | Modal picker popup (search, tabs, keyboard handling)     |
| `storage.js`            | JSON store file IO shared by Shell and Preferences       |
| `lib/clipboard-store.js`| Pure store logic (dedupe, cap, pin, search, guards)      |
| `prefs.js`              | GTK4/Adwaita preferences window + favorites editor       |
| `stylesheet.css`        | Picker popup styling                                     |
| `metadata.json`         | Extension identity and metadata                          |
| `install.sh`            | Symlink installer + schema compiler                      |
| `verify-gnome-smoke.sh` | Current-session GNOME smoke verifier                     |
| `schemas/*.gschema.xml` | GSettings schema                                         |

## Install

```bash
cd extensions/clipboard-picker
chmod +x install.sh
./install.sh
```

Then restart GNOME Shell:

- **Wayland:** log out and log back in
- **X11:** Alt+F2 → `r` → Enter

Enable the extension:

```bash
gnome-extensions enable clipboard-picker
```

## Usage

1. Copy any text (`Ctrl+C`) — it is recorded in history.
2. Press `<Super>v` to open the picker next to the cursor (or click the
   panel icon to open it centered under the icon).
3. Type to filter, use `↑`/`↓`, and press `Enter` to select an item. It
   is copied to the clipboard (and pasted automatically where the Shell
   supports synthetic keys); otherwise paste with `Ctrl+V`.
4. Press `Ctrl+P` on an item (or its star button) to pin it as a
   favorite; favorites can have labels and are edited in Preferences.
5. Press `Tab` to switch between the Favorites and History tabs.

The right-click panel menu offers quick copies of your top favorites and
recent history, Clear History, and Preferences.

## Preferences

Open preferences via the panel menu or:

```bash
gnome-extensions prefs clipboard-picker
```

| Setting                         | Default        | Description                                                                                                                                   |
|---------------------------------|----------------|-----------------------------------------------------------------------------------------------------------------------------------------------|
| Record Clipboard History        | On             | Record copied text. Turning off stops recording and wipes stored history.                                                                     |
| Show Panel Icon                 | On             | Show the clipboard icon in the top bar.                                                                                                       |
| History Limit                   | 100            | 10–500 entries; oldest non-favorite entries are evicted first.                                                                                |
| Open Picker Shortcut            | `<Super>v`     | Shown in Preferences with a reset button; rebind with `gsettings` (below).                                                                    |
| Favorites editor                | —              | Add/edit/label/reorder/delete favorites.                                                                                                      |
| Clear History / Clear Favorites | —              | Delete stored history (favorites kept) or favorites (history kept).                                                                           |
| Sync File (Data group)          | Built-in store | Favorites, history, and settings in one JSON file for backup/sync (folder ⇒ `clipboard.json` inside). Existing files restore after a restart. |
| Clear History on Startup        | Off            | History Cleanup page: delete all history at each extension start; favorites kept.                                                             |
| Delete Entries Older Than       | Never (0)      | History Cleanup page: delete entries older than the chosen age (0–8760 hours) instead of keeping them until the limit evicts them.            |

Preferences can be opened from the gear button (or `Ctrl+,`) in the
picker popup, from the panel icon's right-click menu, or with
`gnome-extensions prefs clipboard-picker`. The age limit can also be set
directly:

```bash
gsettings set org.gnome.shell.extensions.clipboard-picker history-max-age-hours 168  # 7 days; 0 = never
gsettings set org.gnome.shell.extensions.clipboard-picker clear-history-on-startup true
gsettings set org.gnome.shell.extensions.clipboard-picker sync-file-path /path/to/folder
```

Rebind the shortcut (check GNOME Settings → Keyboard → Keyboard
Shortcuts first for conflicts with `<Super>v`):

```bash
gsettings set org.gnome.shell.extensions.clipboard-picker open-picker "['<Super>v']"
```

## Testing

Run the pure-logic unit tests (store dedupe/cap/pin/search/guards):

```bash
cd extensions/clipboard-picker
npm test
```

To smoke-check the extension against the current GNOME session, run:

```bash
cd extensions/clipboard-picker
./verify-gnome-smoke.sh
```

This verifier checks that the extension is installed, enabled, and
`ACTIVE` with no errors, that the schema contains the expected keys, and
performs a reversible round-trip of `show-panel-icon`. It deliberately
does **not** toggle `enable-history`, because turning history off wipes
your stored history by design. Clipboard capture, pinning, search, and
the history wipe still need manual verification in a live session.

## Requirements

- GNOME Shell 46, 47, or 48
- Wayland or X11 (text clipboard only)
- Optional: `xdotool` package — enables automatic paste after selecting
  on GNOME 46/X11 sessions (without it, paste with `Ctrl+V` manually)
