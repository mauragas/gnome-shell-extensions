#!/usr/bin/env python3
"""
Hosts Ads Blocker Aggregator
-----------------------
Downloads multiple remote ad/tracker/malware hosts files, deduplicates all
entries using a hash set (O(1) lookups), and writes a combined hosts file.

Blocking levels (cumulative — each level includes all levels below it):
  essential  Ultra-safe; firebog ✓-ticked lists only. Near-zero false positives.
  light      Adds more ad/tracking lists. Very reliable.
  normal     Adds malware, phishing, spam lists. Occasional false positives.  [default]
  hard       Adds aggressive phishing, IoT trackers, extended threat intel.
  full       Adds developerdan extended list (~400K extra). Maximum coverage.

Usage:
    python3 aggregator.py [options]

Options:
    -i / --ip       Blocked address for all entries    (default: 0.0.0.0;
                    one of 0.0.0.0, 127.0.0.1, ::1, ::)
    -o / --output   Output file path                   (default: ./hosts)
    -t / --threads  Concurrent download threads        (default: 16)
    -l / --level    Blocking level                     (default: normal)
    --dry-run       Parse all sources but skip writing the output file
    --list-sources  Print sources for the chosen level and exit

No third-party dependencies required — stdlib only.
"""

import re
import sys
import asyncio
import argparse
import ipaddress
import tempfile
import threading
import urllib.request
import urllib.error
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

# ── Source URLs by blocking level ─────────────────────────────────────────────
#
# Levels are CUMULATIVE: each level includes all sources from levels above it.
# Tier rationale follows the firebog.net tick-rating system:
#   essential  = firebog ✓-ticked only  →  near-zero false positives
#   light      = adds reliable ad/tracking lists with very rare false positives
#   normal     = adds malware/phishing/spam; occasional false positives
#   hard       = adds aggressive threat intel, IoT/SmartTV trackers
#   full       = adds very large extended lists (expect some whitelisting)
#
# Sources within each level are grouped by category for readability.

LEVELS = ["essential", "light", "normal", "hard", "full"]
DEFAULT_LEVEL = "normal"

SOURCES_BY_LEVEL: dict[str, list[str]] = {

    # ── ESSENTIAL ─────────────────────────────────────────────────────────────
    # Firebog ✓-ticked lists only. Curated, actively maintained, lowest
    # false-positive rate. Safe for shared/production environments.
    "essential": [
        # Advertising (ticked)
        "https://adaway.org/hosts.txt",
        "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=hosts&showintro=0&mimetype=plaintext",
        "https://s3.amazonaws.com/lists.disconnect.me/simple_ad.txt",
        "https://v.firebog.net/hosts/Admiral.txt",
        # Tracking (ticked)
        "https://raw.githubusercontent.com/crazy-max/WindowsSpyBlocker/master/data/hosts/spy.txt",
        "https://v.firebog.net/hosts/Easyprivacy.txt",
        # Malware / threat intel (ticked, very precise)
        "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts",
        "https://urlhaus.abuse.ch/downloads/hostfile/",
    ],

    # ── LIGHT ─────────────────────────────────────────────────────────────────
    # Adds well-maintained ad/tracking lists. Still very reliable;
    # false positives are rare and easily identified.
    "light": [
        # Advertising
        "https://v.firebog.net/hosts/AdguardDNS.txt",
        "https://v.firebog.net/hosts/Easylist.txt",
        "https://v.firebog.net/hosts/Prigent-Ads.txt",
        # Tracking
        "https://raw.githubusercontent.com/FadeMind/hosts.extras/master/add.2o7Net/hosts",
        "https://v.firebog.net/hosts/Prigent-Crypto.txt",
        # Malware
        "https://v.firebog.net/hosts/Prigent-Malware.txt",
    ],

    # ── NORMAL (default) ──────────────────────────────────────────────────────
    # Balanced everyday blocking. Adds malware, phishing, spam, and regional
    # ad lists. Occasional false positives — easy to whitelist.
    "normal": [
        # Advertising
        "https://raw.githubusercontent.com/anudeepND/blacklist/master/adservers.txt",
        "https://raw.githubusercontent.com/bigdargon/hostsVN/master/hosts",
        "https://raw.githubusercontent.com/FadeMind/hosts.extras/master/UncheckyAds/hosts",
        # Tracking
        # Kees1958 moved to MV3/YAML format on master; pinned to last working hosts-format commit
        "https://raw.githubusercontent.com/Kees1958/W3C_annual_most_used_survey_blocklist/6b8c2411f22dda68b0b41757aeda10e50717a802/TOP_EU_US_Ads_Trackers_HOST",
        "https://s3.amazonaws.com/lists.disconnect.me/simple_malvertising.txt",
        # Malware / phishing
        "https://malware-filter.gitlab.io/malware-filter/phishing-filter-hosts.txt",
        "https://raw.githubusercontent.com/AssoEchap/stalkerware-indicators/master/generated/hosts",
        "https://raw.githubusercontent.com/DandelionSprout/adfilt/master/Alternate%20versions%20Anti-Malware%20List/AntiMalwareHosts.txt",
        "https://raw.githubusercontent.com/FadeMind/hosts.extras/master/add.Risk/hosts",
        "https://raw.githubusercontent.com/Spam404/lists/master/main-blacklist.txt",
        # Suspicious / spam
        "https://raw.githubusercontent.com/FadeMind/hosts.extras/master/add.Spam/hosts",
        "https://raw.githubusercontent.com/PolishFiltersTeam/KADhosts/master/KADhosts.txt",
        "https://someonewhocares.org/hosts/zero/hosts",
        "https://v.firebog.net/hosts/static/w3kbl.txt",
    ],

    # ── HARD ──────────────────────────────────────────────────────────────────
    # Aggressive blocking. Adds large phishing armies, IoT/SmartTV trackers,
    # first/third-party tracker databases, and additional threat intel feeds.
    # Expect occasional legitimate sites blocked — keep a whitelist handy.
    "hard": [
        # Advertising
        "https://raw.githubusercontent.com/jdlingyu/ad-wars/master/hosts",
        # Tracking — IoT / Smart TV
        "https://raw.githubusercontent.com/Perflyst/PiHoleBlocklist/master/android-tracking.txt",
        "https://raw.githubusercontent.com/Perflyst/PiHoleBlocklist/master/SmartTV.txt",
        # Tracking — first-party & third-party
        "https://hostfiles.frogeye.fr/firstparty-trackers-hosts.txt",
        "https://hostfiles.frogeye.fr/multiparty-trackers-hosts.txt",
        # Malware / phishing
        "https://osint.digitalside.it/Threat-Intel/lists/latestdomains.txt",
        "https://phishing.army/download/phishing_army_blocklist_extended.txt",
        "https://v.firebog.net/hosts/RPiList-Malware.txt",
        "https://v.firebog.net/hosts/RPiList-Phishing.txt",
    ],

    # ── FULL ──────────────────────────────────────────────────────────────────
    # Maximum coverage. Adds very large comprehensive lists (~400K+ extra entries).
    # High chance of false positives on some sites. Use with an active whitelist.
    "full": [
        # Advertising + tracking: comprehensive extended dataset
        "https://www.github.developerdan.com/hosts/lists/ads-and-tracking-extended.txt",
    ],
}


def get_sources(level: str) -> list[str]:
    """Return the deduplicated ordered list of URLs for *level* and all levels above it."""
    seen: set[str] = set()
    urls: list[str] = []
    for lvl in LEVELS[: LEVELS.index(level) + 1]:
        for url in SOURCES_BY_LEVEL[lvl]:
            if url not in seen:
                seen.add(url)
                urls.append(url)
    return urls

# ── Regex ──────────────────────────────────────────────────────────────────────

_COMMENT_RE = re.compile(r"#.*")
_WHITESPACE_RE = re.compile(r"\s+")
_LABEL_RE = re.compile(r"^[a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?$")

# ── Hostname validation ────────────────────────────────────────────────────────

def _is_valid_hostname(host: str) -> bool:
    """Return True if *host* is a syntactically valid DNS hostname (not an IP)."""
    if not host or len(host) > 253:
        return False
    try:
        ipaddress.ip_address(host.rstrip("."))
        return False
    except ValueError:
        pass
    labels = host.rstrip(".").split(".")
    if len(labels) < 2:
        return False
    for label in labels:
        if not label or len(label) > 63 or not _LABEL_RE.match(label):
            return False
    return True


def _normalize_hostname(host: str) -> str:
    """Canonical form for dedup/output: lowercase without a trailing dot."""
    return host.lower().rstrip(".")


def _is_valid_ip(token: str) -> bool:
    """Return True if *token* is a syntactically valid IPv4/IPv6 literal."""
    try:
        ipaddress.ip_address(token)
        return True
    except ValueError:
        return False


# Blocked-entry addresses the privileged apply script will install (kept in
# sync with BLOCKED_IPS in lib/hosts-status.js and apply-hosts.sh). Restricting
# generated entries to null-route/loopback addresses means a tampered
# generated file cannot redirect domains to attacker-chosen IPs. Note that
# ``str(ip_address())`` normalizes spellings such as ``0:0:...:1`` to ``::1``.
ALLOWED_BLOCKED_IPS = frozenset({"0.0.0.0", "127.0.0.1", "::1", "::"})

# ── Parsing ────────────────────────────────────────────────────────────────────

def _parse_hosts(content: str, ip: str) -> set[str]:
    """
    Parse a hosts-file string and return a set of ``'<ip> <hostname>'`` strings.

    Handles two common source formats:
      • Standard hosts format:  ``<ip>  <hostname> [<hostname> ...]``
      • Plain domain lists:     ``<hostname>`` (one per line, no IP prefix)

    Comments (``#`` to end-of-line) are stripped before processing.
    """
    hosts: set[str] = set()
    # Strip comments in one pass over the whole document
    content = _COMMENT_RE.sub("", content)

    for raw_line in content.splitlines():
        line = _WHITESPACE_RE.sub(" ", raw_line).strip()
        if not line:
            continue

        parts = line.split(" ")

        # Standard hosts format starts with an IP token (ignored, replaced
        # with *ip*); plain domain lists have no IP column, so every token
        # is a hostname candidate. Deciding by whether token 1 parses as an
        # IP avoids silently dropping the first domain of a plain list.
        candidates = parts[1:] if _is_valid_ip(parts[0]) else parts
        for raw_hostname in candidates:
            hostname = _normalize_hostname(raw_hostname)
            if _is_valid_hostname(hostname):
                hosts.add(f"{ip} {hostname}")

    return hosts

# ── Downloading ────────────────────────────────────────────────────────────────

# Largest legitimate source (the `full` extended list) is tens of MB; cap each
# download well above that. A global budget bounds total retained content
# across all concurrent downloads, so hostile/broken sources cannot exhaust
# memory collectively either.
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
MAX_TOTAL_DOWNLOAD_BYTES = 512 * 1024 * 1024


class _DownloadBudget:
    """Thread-safe global byte budget shared by concurrent downloads."""

    def __init__(self, total: int) -> None:
        self._remaining = total
        self._lock = threading.Lock()

    def consume(self, amount: int) -> bool:
        with self._lock:
            if amount > self._remaining:
                return False
            self._remaining -= amount
            return True


def _read_limited(stream, limit: int = MAX_DOWNLOAD_BYTES,
                  budget: _DownloadBudget | None = None) -> str | None:
    """Read *stream* fully and decode it, or return None if it exceeds *limit*
    bytes or the shared *budget* is exhausted."""
    chunks: list[bytes] = []
    total = 0
    while True:
        # Loop: socket-backed streams may return short reads before EOF.
        chunk = stream.read(min(1024 * 1024, limit + 1 - total))
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            return None
        if budget is not None and not budget.consume(len(chunk)):
            return None
        chunks.append(chunk)
    return b"".join(chunks).decode("utf-8", errors="replace")


def _download(url: str, budget: _DownloadBudget | None = None) -> tuple[str, str]:
    """Fetch *url* and return ``(url, content)``. Returns empty string on error."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "hosts-ads-blocker/1.0"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            content = _read_limited(resp, budget=budget)
        if content is None:
            print(f"  [WARN] {url}\n         exceeds per-source or total download size limit; skipped",
                  file=sys.stderr)
            return url, ""
        return url, content
    except Exception as exc:
        print(f"  [WARN] {url}\n         {exc}", file=sys.stderr)
        return url, ""


async def _download_all(urls: list[str], max_workers: int) -> list[tuple[str, str]]:
    """Download all *urls* concurrently, returning ``(url, content)`` pairs."""
    budget = _DownloadBudget(MAX_TOTAL_DOWNLOAD_BYTES)
    loop = asyncio.get_running_loop()
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [loop.run_in_executor(pool, _download, url, budget) for url in urls]
        return await asyncio.gather(*futures)

# ── Main ───────────────────────────────────────────────────────────────────────

def _ip_type(value: str) -> str:
    """argparse type for --ip: an allowlisted null-route/loopback address."""
    try:
        normalized = str(ipaddress.ip_address(value))
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a valid IP address: {value!r}") from None
    if normalized not in ALLOWED_BLOCKED_IPS:
        allowed = ", ".join(sorted(ALLOWED_BLOCKED_IPS))
        raise argparse.ArgumentTypeError(
            f"blocked address must be one of: {allowed} (got {value!r})") from None
    return normalized


def _threads_type(value: str) -> int:
    """argparse type for --threads: an integer in the schema's 1..64 range."""
    try:
        threads = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not an integer: {value!r}") from None
    if not 1 <= threads <= 64:
        raise argparse.ArgumentTypeError(f"threads must be between 1 and 64: {value!r}")
    return threads


def _excessive_failures(failed: int, total: int) -> bool:
    """True when a strict majority of sources failed (see _main)."""
    return total > 0 and failed * 2 > total


def _write_hosts_file_atomically(output: Path, content: str) -> None:
    """Write `content` to `output` via a uniquely named sibling temp file,
    so an interrupted run (or a concurrent run) cannot leave a truncated
    hosts file behind or collide with another run's temp file."""
    tmp = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=output.parent,
        prefix=f".{output.name}.", suffix=".tmp", delete=False)
    tmp_path = Path(tmp.name)
    try:
        with tmp:
            tmp.write(content)
        tmp_path.replace(output)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


async def _main() -> None:
    parser = argparse.ArgumentParser(
        description="Aggregate ad-blocking / tracker / malware hosts files.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "-i", "--ip",
        default="0.0.0.0",
        type=_ip_type,
        metavar="IP",
        help="Blocked address assigned to every host entry "
             "(one of: 0.0.0.0, 127.0.0.1, ::1, ::)",
    )
    parser.add_argument(
        "-o", "--output",
        default="hosts",
        metavar="FILE",
        help="Output file path",
    )
    parser.add_argument(
        "-t", "--threads",
        type=_threads_type,
        default=16,
        metavar="N",
        help="Number of concurrent download threads (1-64)",
    )
    parser.add_argument(
        "-l", "--level",
        default=DEFAULT_LEVEL,
        choices=LEVELS,
        metavar="LEVEL",
        help=f"Blocking level: {', '.join(LEVELS)}  (default: {DEFAULT_LEVEL}). "
             "Each level includes all levels below it.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Download and parse all sources but do not write the output file",
    )
    parser.add_argument(
        "--list-sources",
        action="store_true",
        help="Print the source URLs for the chosen level and exit",
    )
    args = parser.parse_args()

    sources = get_sources(args.level)

    if args.list_sources:
        print(f"Sources for level '{args.level}' ({len(sources)} total):")
        for url in sources:
            print(f"  {url}")
        return

    print(f"[{args.level.upper()}] Downloading {len(sources)} remote hosts file(s) ({args.threads} threads)…")
    results = await _download_all(sources, args.threads)

    print("Parsing and deduplicating…")
    # Hash set gives O(1) insert + duplicate detection across all sources
    all_hosts: set[str] = set()
    failed = 0
    for url, content in results:
        if not content:
            failed += 1
            continue
        before = len(all_hosts)
        parsed = _parse_hosts(content, args.ip)
        all_hosts.update(parsed)
        new = len(all_hosts) - before
        print(f"  {new:>7,} new  ({len(parsed):>7,} parsed)  {url}")

    print(f"\n{len(all_hosts):,} unique hosts collected "
          f"({failed}/{len(sources)} sources failed).")

    # Service use: never clobber a previously generated file when every
    # source failed (e.g. offline) — keep the last good output intact.
    if not all_hosts:
        print("ERROR: no hosts collected from any source; "
              "refusing to write an empty file.", file=sys.stderr)
        sys.exit(1)

    # Likewise refuse when a majority of sources failed: the result would
    # be a small, misleading subset that silently replaces the last good
    # file. A minority of failures still updates (recorded in the header).
    if _excessive_failures(failed, len(sources)):
        print(f"ERROR: {failed}/{len(sources)} sources failed (majority); "
              "refusing to overwrite the previous file with a partial blocklist.",
              file=sys.stderr)
        sys.exit(1)

    if args.dry_run:
        print("Dry run complete — no file written.")
        return

    # Sort by hostname (the part after the first space)
    sorted_hosts = sorted(all_hosts, key=lambda e: e.split(" ", 1)[1])

    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    header = (
        f"# Generated by aggregator.py  —  {timestamp}\n"
        f"# Level: {args.level}  |  Sources: {len(sources)}  |  Unique hosts: {len(sorted_hosts):,}  |  Failed: {failed}\n"
        f"#\n"
    )

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    # Blocking file I/O runs in a worker thread so the event loop is not
    # stalled while writing potentially megabytes of hosts entries.
    # Note: cancelling this await cannot stop a write already running in
    # the worker thread (asyncio.to_thread threads are not interruptible);
    # the atomic rename in _write_hosts_file_atomically keeps that safe.
    await asyncio.to_thread(
        _write_hosts_file_atomically, output,
        header + "\n".join(sorted_hosts) + "\n")
    print(f"Written to {output.resolve()}  ({output.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    asyncio.run(_main())
