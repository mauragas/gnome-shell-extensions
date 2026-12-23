# adaway-hosts

GNOME Shell extension that aggregates multiple ad/tracker/malware `hosts` blocklists into a single deduplicated file and can apply it to the system `/etc/hosts` from the top bar.

The aggregation backend is the `adaway-hosts.py` script (stdlib-only Python, no third-party dependencies), kept at `service/aggregator.py` and runnable on its own. The panel menu shows the current level, blocked-host count, last update time, and whether the managed block is applied.

## Blocking levels

Levels are cumulative: each level includes all sources from all levels above it.

| Level       | Description                                                                 |
| ----------- | --------------------------------------------------------------------------- |
| `essential` | Firebog ✓-ticked lists only. Near-zero false positives.                     |
| `light`     | Adds reliable ad/tracking lists. Very rare false positives.                 |
| `normal`    | Adds malware, phishing, spam lists. Occasional false positives. *(default)* |
| `hard`      | Adds aggressive phishing, IoT/SmartTV trackers, extended threat intel.      |
| `full`      | Adds developerdan extended list (~400K+ extra entries). Maximum coverage.   |

## How it works

1. **Update** downloads all sources for the configured level concurrently (Python backend), parses both standard hosts format (`<ip> <hostname>`) and plain domain lists, validates hostnames, and deduplicates entries with a hash set — typically ~1M unique blocked hosts at `normal`.
2. The generated file is written atomically to `~/.cache/adaway-hosts/hosts` with a metadata header (level, source count, unique hosts, timestamp). A failed update (e.g. offline) never overwrites the previously generated file.
3. **Apply to /etc/hosts** runs `service/apply-hosts.sh` via `pkexec` (administrator authentication prompt). It installs the generated blocklist between `# BEGIN adaway-hosts` / `# END adaway-hosts` markers, replacing any existing managed block instead of duplicating it. A one-time backup of the original file is kept as `/etc/hosts.adaway-backup`.
4. **Remove from /etc/hosts** deletes only the managed block, leaving the rest of `/etc/hosts` untouched.

## Files

| File                    | Description                                       |
| ----------------------- | ------------------------------------------------- |
| `extension.js`          | Panel menu, status display, update/apply actions  |
| `shared.js`             | Subprocess runners and generated-file status      |
| `lib/hosts-status.js`   | Pure header parsing and managed-block detection   |
| `service/aggregator.py` | Blocklist downloader/parser (stdlib-only)         |
| `service/apply-hosts.sh`| pkexec helper for the `/etc/hosts` managed block  |
| `prefs.js`              | GTK4/Adwaita preferences window                   |
| `stylesheet.css`        | Menu styling                                      |
| `metadata.json`         | Extension identity and metadata                   |
| `install.sh`            | Symlink installer + schema compiler               |
| `schemas/*.gschema.xml` | GSettings schema                                  |

## Install

```bash
cd extensions/adaway-hosts
./install.sh
```

Then restart GNOME Shell:

- **Wayland:** log out and log back in
- **X11:** Alt+F2 → `r` → Enter

Enable the extension:

```bash
gnome-extensions enable adaway-hosts
```

## Usage

1. Click the icon in the top bar and choose **Update Blocklists** (downloads ~28 sources at `normal`; takes a while on first run).
2. Choose **Apply to /etc/hosts** and authenticate when prompted.
3. To undo, choose **Remove from /etc/hosts**.

Blocking takes effect for new connections immediately (existing connections keep their resolved addresses, as with any `/etc/hosts` change).

## Preferences

| Setting                | Default   | Description                                                     |
| ---------------------- | --------- | --------------------------------------------------------------- |
| Blocking Level         | `normal`  | Cumulative strictness (`essential` … `full`)                    |
| Blocked Host Address   | `0.0.0.0` | Address assigned to every blocked entry (`0.0.0.0` or `127.0.0.1`) |
| Concurrent Downloads   | `16`      | Parallel source fetches during an update (1–64)                 |

## CLI backend

`service/aggregator.py` keeps the original command-line interface:

```bash
python3 service/aggregator.py [options]
```

| Option             | Default   | Description                                                     |
| ------------------ | --------- | --------------------------------------------------------------- |
| `-i` / `--ip`      | `0.0.0.0` | IP address assigned to every blocked entry                      |
| `-o` / `--output`  | `./hosts` | Output file path                                                |
| `-t` / `--threads` | `16`      | Number of concurrent download threads                           |
| `-l` / `--level`   | `normal`  | Blocking level (`essential`, `light`, `normal`, `hard`, `full`) |
| `--dry-run`        |           | Parse all sources but skip writing the output file              |
| `--list-sources`   |           | Print source URLs for the chosen level and exit                 |

Example — preview sources for the `full` level without downloading:

```bash
python3 service/aggregator.py --level full --list-sources
```

## Testing

```bash
npm test
```

Runs the Node unit tests for the pure JS helpers and the Python unit tests for source resolution (cumulative levels, deduplication) and hosts parsing. No network access is required.

## Requirements

- GNOME Shell 46, 47, or 48
- Python 3 (standard library only)
- `pkexec` / PolicyKit for applying to `/etc/hosts`
- Network access to the public blocklist sources when updating
