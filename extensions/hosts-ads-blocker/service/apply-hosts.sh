#!/usr/bin/env bash
# Install or remove the Hosts Ads Blocker managed block in the system hosts file.
#
# Intended to be run via pkexec by the GNOME Shell extension:
#   pkexec apply-hosts.sh apply <generated-hosts-file>
#   pkexec apply-hosts.sh remove
#
# The managed block is delimited by marker comments (kept in sync with
# MANAGED_BEGIN_MARKER / MANAGED_END_MARKER in lib/hosts-status.js).
# Applying replaces any existing managed block instead of duplicating it.
# The hosts file is rewritten in place (same inode), preserving its
# ownership and permissions. A one-time backup is kept next to it as
# "<hosts>.hosts-ads-blocker-backup" (created only if it does not already exist).
#
# Environment:
#   HOSTS_FILE  hosts file to modify (default: /etc/hosts). pkexec strips
#               most environment variables, so through the extension this
#               always targets /etc/hosts; the override is for testing
#               and manual runs.

set -euo pipefail

HOSTS_FILE="${HOSTS_FILE:-/etc/hosts}"
BEGIN_MARKER="# BEGIN hosts-ads-blocker (managed block - do not edit)"
END_MARKER="# END hosts-ads-blocker"
BACKUP_FILE="${HOSTS_FILE}.hosts-ads-blocker-backup"

TMP_FILE=""
STRIPPED_FILE=""

cleanup() {
    [[ -n "$TMP_FILE" ]] && rm -f "$TMP_FILE"
    [[ -n "$STRIPPED_FILE" ]] && rm -f "$STRIPPED_FILE"
    return 0
}
trap cleanup EXIT

die() {
    echo "apply-hosts: $*" >&2
    exit 1
}

strip_block() {
    local src="$1" dst="$2"
    awk -v begin="$BEGIN_MARKER" -v end="$END_MARKER" '
        $0 == begin { skip = 1; next }
        skip && $0 == end { skip = 0; next }
        skip { next }
        { print }
    ' "$src" > "$dst"
}

# True when the hosts file contains a BEGIN marker with no matching END.
# Stripping such a block would silently drop everything below the marker,
# so callers refuse to modify the file instead.
has_unterminated_block() {
    awk -v begin="$BEGIN_MARKER" -v end="$END_MARKER" '
        $0 == begin { in_block = 1; next }
        in_block && $0 == end { in_block = 0; next }
        END { exit(in_block ? 0 : 1) }
    ' "$HOSTS_FILE"
}

ensure_no_unterminated_block() {
    if has_unterminated_block; then
        die "found a '$BEGIN_MARKER' marker without a matching '$END_MARKER' in $HOSTS_FILE — fix the file manually before continuing"
    fi
}

backup_once() {
    if [[ ! -e "$BACKUP_FILE" ]]; then
        cp -a "$HOSTS_FILE" "$BACKUP_FILE"
    fi
}

# Re-validate the generated file before installing it as root. This script
# runs privileged, so it must not blindly trust its input: every entry must
# be exactly "<blocked-ip> <hostname>" where the IP is an allowlisted
# null-route/loopback address (0.0.0.0, 127.0.0.1, ::1, :: — kept in sync
# with ALLOWED_BLOCKED_IPS in aggregator.py) and the hostname is a valid
# multi-label DNS name that is not an IP literal. A tampered generated file
# therefore cannot redirect domains to attacker-chosen IPs or smuggle
# malformed lines into /etc/hosts. Prints the entry count on success.
validate_generated() {
    awk '
        function is_ipv4(s,    n, parts, i) {
            n = split(s, parts, /\./)
            if (n != 4) return 0
            for (i = 1; i <= 4; i++) {
                if (parts[i] !~ /^[0-9]+$/ || length(parts[i]) > 3) return 0
                if (length(parts[i]) > 1 && parts[i] ~ /^0/) return 0
                if (parts[i] + 0 > 255) return 0
            }
            return 1
        }
        function valid_hostname(h,    n, parts, i, label) {
            if (length(h) > 253 || is_ipv4(h)) return 0
            n = split(h, parts, /\./)
            if (n < 2) return 0
            for (i = 1; i <= n; i++) {
                label = parts[i]
                if (length(label) < 1 || length(label) > 63) return 0
                if (label !~ /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/) return 0
            }
            return 1
        }
        BEGIN { count = 0 }
        /^[[:space:]]*$/ { next }
        /^#/ { next }
        NF != 2 {
            print "apply-hosts: invalid line in generated file: " $0 > "/dev/stderr"
            bad = 1; next
        }
        $1 != "0.0.0.0" && $1 != "127.0.0.1" && $1 != "::1" && $1 != "::" {
            print "apply-hosts: blocked address not allowed: " $1 > "/dev/stderr"
            bad = 1; next
        }
        !valid_hostname($2) {
            print "apply-hosts: invalid hostname in generated file: " $2 > "/dev/stderr"
            bad = 1; next
        }
        { count++ }
        END { if (bad) exit 1; print count }
    ' "$1"
}

ensure_trailing_newline() {
    local file="$1"
    if [[ -s "$file" ]] && [[ -n "$(tail -c 1 "$file" 2>/dev/null)" ]]; then
        printf '\n' >> "$file"
    fi
}

[[ -f "$HOSTS_FILE" ]] || die "hosts file not found: $HOSTS_FILE"

case "${1:-}" in
    apply)
        GENERATED="${2:-}"
        [[ -n "$GENERATED" && -f "$GENERATED" ]] ||
            die "generated hosts file not found: ${GENERATED:-<missing argument>}"

        # The generated content is installed verbatim between the markers, so
        # it must not contain marker lines of its own: a forged END marker
        # would hide everything after it from a later remove.
        if grep -Fxq "$BEGIN_MARKER" "$GENERATED" || grep -Fxq "$END_MARKER" "$GENERATED"; then
            die "generated hosts file contains a managed-block marker: $GENERATED"
        fi

        ensure_no_unterminated_block

        ENTRY_COUNT="$(validate_generated "$GENERATED")" ||
            die "generated hosts file contains invalid entries: $GENERATED"
        [[ "$ENTRY_COUNT" -gt 0 ]] ||
            die "generated hosts file contains no host entries: $GENERATED"

        backup_once

        STRIPPED_FILE="$(mktemp)"
        TMP_FILE="$(mktemp)"
        strip_block "$HOSTS_FILE" "$STRIPPED_FILE"

        cat "$STRIPPED_FILE" > "$TMP_FILE"
        ensure_trailing_newline "$TMP_FILE"
        printf '%s\n' "$BEGIN_MARKER" >> "$TMP_FILE"
        cat "$GENERATED" >> "$TMP_FILE"
        ensure_trailing_newline "$TMP_FILE"
        printf '%s\n' "$END_MARKER" >> "$TMP_FILE"

        cat "$TMP_FILE" > "$HOSTS_FILE"
        echo "Applied $ENTRY_COUNT blocked hosts to $HOSTS_FILE"
        ;;
    remove)
        if ! grep -Fxq "$BEGIN_MARKER" "$HOSTS_FILE"; then
            echo "No managed block found in $HOSTS_FILE; nothing to remove."
            exit 0
        fi

        ensure_no_unterminated_block

        backup_once
        TMP_FILE="$(mktemp)"
        strip_block "$HOSTS_FILE" "$TMP_FILE"
        cat "$TMP_FILE" > "$HOSTS_FILE"
        echo "Removed managed block from $HOSTS_FILE"
        ;;
    *)
        die "usage: $0 {apply <generated-hosts-file>|remove}"
        ;;
esac
