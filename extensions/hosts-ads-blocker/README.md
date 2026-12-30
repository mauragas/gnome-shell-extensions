# hosts-ads-blocker

GNOME Shell extension that aggregates multiple ad/tracker/malware `hosts` blocklists into a single deduplicated file and can apply it to the system `/etc/hosts` from the top bar.

> **Not affiliated with AdAway.** This extension is an independent project and is not affiliated with or endorsed by the AdAway project (adaway.org). AdAway's hosts file is simply one of the upstream sources it aggregates.

The aggregation backend is the `service/aggregator.py` script (stdlib-only Python, no third-party dependencies), runnable on its own. The panel menu shows the current level, blocked-host count, last update time, and whether the managed block is applied.

## Trust and risks

Read this before applying the blocklist to `/etc/hosts`:

- **Third-party sources are trusted blindly.** An update downloads ~8–38 public blocklists over HTTPS (depending on level) with no integrity hashes or signatures. A compromised or malicious source could block arbitrary domains (denying access to them). It cannot redirect domains to attacker-chosen IP addresses through the normal path: the aggregator discards each source's IP column and assigns only an allowlisted null-route/loopback address (`0.0.0.0`, `127.0.0.1`, `::1`, or `::`), and the privileged apply script re-validates every entry against that allowlist before installing. Only apply updates from sources you are comfortable trusting, and prefer lower levels if unsure.
- **False positives break sites.** Aggressive levels (`hard`, `full`) can block legitimate services. There is no built-in whitelist; to unblock a specific host, remove the managed block from the menu or edit the generated file and re-apply.
- **Privacy.** Each update contacts every source operator from your IP address. Nothing is downloaded automatically — updates happen only when you click **Update Blocklists**, and applying requires administrator authentication.
- **Resolver caching.** `systemd-resolved`, `nscd`, or a browser DNS cache may keep serving a previously resolved address for a while. If a blocked site still loads, flush/restart the cache or wait for the TTL to expire.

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
2. The generated file is written atomically to `~/.cache/hosts-ads-blocker/hosts` with a metadata header (level, source count, unique hosts, failed sources, timestamp). An update where every source fails — or where a majority fail, which would produce a misleading partial blocklist — is refused and never overwrites the previously generated file; a minority of failed sources still updates and is noted in the header and panel menu.
3. **Apply to /etc/hosts** runs `service/apply-hosts.sh` via `pkexec` (administrator authentication prompt). It installs the generated blocklist between `# BEGIN hosts-ads-blocker` / `# END hosts-ads-blocker` markers, replacing any existing managed block instead of duplicating it. A one-time backup of the original file is kept as `/etc/hosts.hosts-ads-blocker-backup`. As a safeguard, apply refuses a generated file containing marker lines of its own, and both apply and remove refuse to modify a hosts file with an unterminated (BEGIN without END) managed block instead of silently discarding the rest of the file.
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
cd extensions/hosts-ads-blocker
./install.sh
```

Then restart GNOME Shell:

- **Wayland:** log out and log back in
- **X11:** Alt+F2 → `r` → Enter

Enable the extension:

```bash
gnome-extensions enable hosts-ads-blocker
```

## Usage

1. Click the icon in the top bar and choose **Update Blocklists** (downloads ~28 sources at `normal`; takes a while on first run).
2. Choose **Apply to /etc/hosts** and authenticate when prompted.
3. To undo, choose **Remove from /etc/hosts**.

Blocking takes effect for new connections immediately (existing connections keep their resolved addresses, as with any `/etc/hosts` change; resolver caches such as `systemd-resolved` or `nscd` may also need a flush/restart — see *Trust and risks*).

## Uninstall and restoring `/etc/hosts`

1. **Remove the managed block first:** panel menu → **Remove from /etc/hosts** (administrator authentication). This deletes only the marked block and leaves the rest of `/etc/hosts` untouched.
2. **Disable/uninstall the extension:**

   ```bash
   gnome-extensions disable hosts-ads-blocker
   gnome-extensions uninstall hosts-ads-blocker   # removes the installed copy, if packaged that way
   ```

   With the symlink installer, also remove `~/.local/share/gnome-shell/extensions/hosts-ads-blocker`.
3. **Optional:** delete the generated blocklist cache (`~/.cache/hosts-ads-blocker/`).

If `/etc/hosts` was damaged, restore the one-time backup taken before the first apply (`/etc/hosts.hosts-ads-blocker-backup` — a snapshot of the file as it was before hosts-ads-blocker first modified it, so it may predate later manual edits):

```bash
sudo install -m 644 /etc/hosts.hosts-ads-blocker-backup /etc/hosts
```

Prefer step 1 (menu **Remove**) over restoring the backup whenever possible, since the backup does not reflect manual edits made after the first apply.

## Preferences

| Setting              | Default   | Description                                                                      |
|----------------------|-----------|----------------------------------------------------------------------------------|
| Blocking Level       | `normal`  | Cumulative strictness (`essential` … `full`)                                     |
| Blocked Host Address | `0.0.0.0` | Address assigned to every blocked entry (`0.0.0.0`, `127.0.0.1`, `::1`, or `::`) |
| Concurrent Downloads | `16`      | Parallel source fetches during an update (1–64)                                  |

## CLI backend

`service/aggregator.py` keeps the original command-line interface:

```bash
python3 service/aggregator.py [options]
```

| Option             | Default   | Description                                                                  |
|--------------------|-----------|------------------------------------------------------------------------------|
| `-i` / `--ip`      | `0.0.0.0` | Blocked address for every entry (one of `0.0.0.0`, `127.0.0.1`, `::1`, `::`) |
| `-o` / `--output`  | `./hosts` | Output file path                                                             |
| `-t` / `--threads` | `16`      | Number of concurrent download threads                                        |
| `-l` / `--level`   | `normal`  | Blocking level (`essential`, `light`, `normal`, `hard`, `full`)              |
| `--dry-run`        |           | Parse all sources but skip writing the output file                           |
| `--list-sources`   |           | Print source URLs for the chosen level and exit                              |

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
- Python 3.10 or newer (standard library only)
- `pkexec` / PolicyKit for applying to `/etc/hosts`
- Network access to the public blocklist sources when updating
