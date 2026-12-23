#!/usr/bin/env bash
# Smoke-check the Audio Device Switcher extension against the current GNOME session.
# Verifies GNOME Shell runtime state, GSettings schema availability, and optionally
# performs a reversible settings round-trip for key boolean preferences.

set -euo pipefail

UUID="audio-device-switcher"
SCHEMA="org.gnome.shell.extensions.audio-device-switcher"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXTENSIONS_DBUS_DEST="org.gnome.Shell.Extensions"
EXTENSIONS_DBUS_PATH="/org/gnome/Shell/Extensions"

READ_ONLY=false
ENABLE_IF_NEEDED=false
TEMP_ENABLED=false
RESTORE_AUTO_APPLY=""
RESTORE_WP_RESTART=""
EXTENSION_PATH=""
SCHEMA_DIR=""

usage() {
    cat <<'EOF'
Usage: ./verify-gnome-smoke.sh [--read-only] [--enable-if-needed]

Smoke-check the current GNOME session for the Audio Device Switcher extension.

Options:
  --read-only         Do not modify any GSettings values; skip reversible
                      boolean round-trip checks.
  --enable-if-needed  Temporarily enable the extension if it is installed but
                      currently disabled. The script restores the disabled state
                      before exiting.
  --help              Show this help text.

What it verifies:
  - Required GNOME tools are available
  - GNOME Shell exposes the extensions D-Bus interface
  - The extension is installed and visible to GNOME Shell
  - GNOME Shell reports the extension as active and error-free
  - The extension GSettings schema is readable and contains expected keys
  - Optional reversible round-trip for `auto-apply` and
    `wireplumber-restart`

Notes:
  - This script validates the current GNOME session; it does not automate the
    top-bar menu UI.
  - Hardware-sensitive paths such as monitor hotplug and lock/unlock audio
    recovery still need manual verification.
EOF
}

log() {
    printf '[ADS verify] %s\n' "$*"
}

warn() {
    printf '[ADS verify] Warning: %s\n' "$*" >&2
}

fail() {
    printf '[ADS verify] ERROR: %s\n' "$*" >&2
    exit 1
}

require_command() {
    local cmd="$1"
    command -v "$cmd" >/dev/null 2>&1 || fail "Required command not found: $cmd"
}

gsettings_ext() {
    if [[ -n "$SCHEMA_DIR" ]]; then
        GSETTINGS_SCHEMA_DIR="$SCHEMA_DIR" gsettings "$@"
        return
    fi

    gsettings "$@"
}

flip_boolean() {
    local value="$1"
    if [[ "$value" == "true" ]]; then
        printf 'false'
        return
    fi

    if [[ "$value" == "false" ]]; then
        printf 'true'
        return
    fi

    fail "Expected a boolean GSettings value, got: $value"
}

restore_setting_if_needed() {
    local key="$1"
    local value="$2"

    if [[ -z "$value" ]]; then
        return
    fi

    if gsettings_ext set "$SCHEMA" "$key" "$value" >/dev/null 2>&1; then
        log "Restored $key to $value"
    else
        warn "Failed to restore $key to $value"
    fi
}

cleanup() {
    local exit_code=$?

    if [[ "$READ_ONLY" == "false" ]]; then
        restore_setting_if_needed "auto-apply" "$RESTORE_AUTO_APPLY"
        restore_setting_if_needed "wireplumber-restart" "$RESTORE_WP_RESTART"
    fi

    if [[ "$TEMP_ENABLED" == "true" ]]; then
        if gnome-extensions disable "$UUID" >/dev/null 2>&1; then
            log "Restored disabled state for $UUID"
        else
            warn "Failed to restore disabled state for $UUID"
        fi
    fi

    exit "$exit_code"
}

trap cleanup EXIT

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --read-only)
                READ_ONLY=true
                ;;
            --enable-if-needed)
                ENABLE_IF_NEEDED=true
                ;;
            --help|-h)
                usage
                exit 0
                ;;
            *)
                fail "Unknown argument: $1"
                ;;
        esac
        shift
    done
}

fetch_extension_info() {
    gnome-extensions info "$UUID" 2>&1
}

get_info_field() {
    local info_text="$1"
    local field_name="$2"

    printf '%s\n' "$info_text" | sed -n "s/^  $field_name: //p" | head -n 1
}

verify_dbus_interface() {
    gdbus introspect --session \
        --dest "$EXTENSIONS_DBUS_DEST" \
        --object-path "$EXTENSIONS_DBUS_PATH" >/dev/null
    log 'GNOME Shell extensions D-Bus interface is available'
}

ensure_extension_active() {
    local info_text enabled state path
    info_text="$(fetch_extension_info)" || fail "Extension $UUID is not installed in the current GNOME session"

    enabled="$(get_info_field "$info_text" 'Enabled')"
    state="$(get_info_field "$info_text" 'State')"
    path="$(get_info_field "$info_text" 'Path')"

    [[ -n "$path" ]] || fail 'GNOME Shell did not report an installation path for the extension'
    [[ -e "$path" ]] || fail "Extension path reported by GNOME Shell does not exist: $path"
    EXTENSION_PATH="$path"
    SCHEMA_DIR="$EXTENSION_PATH/schemas"
    [[ -d "$SCHEMA_DIR" ]] || fail "Extension schema directory is missing: $SCHEMA_DIR"
    [[ -f "$SCHEMA_DIR/gschemas.compiled" ]] ||
        fail "Compiled extension schema is missing: $SCHEMA_DIR/gschemas.compiled"

    if [[ "$enabled" != 'Yes' ]]; then
        if [[ "$ENABLE_IF_NEEDED" != 'true' ]]; then
            fail "Extension is installed but not enabled. Re-run with --enable-if-needed or enable it manually first."
        fi

        log "Temporarily enabling $UUID for smoke verification"
        gnome-extensions enable "$UUID" >/dev/null
        TEMP_ENABLED=true
        info_text="$(fetch_extension_info)"
        enabled="$(get_info_field "$info_text" 'Enabled')"
        state="$(get_info_field "$info_text" 'State')"
    fi

    [[ "$enabled" == 'Yes' ]] || fail "Expected extension to be enabled, got: ${enabled:-<empty>}"
    [[ "$state" == 'ACTIVE' ]] || fail "Expected extension state ACTIVE, got: ${state:-<empty>}"

    log "GNOME Shell reports $UUID as enabled and ACTIVE"

    local real_script_dir real_extension_path
    real_script_dir="$(readlink -f "$SCRIPT_DIR")"
    real_extension_path="$(readlink -f "$path")"
    if [[ "$real_script_dir" != "$real_extension_path" ]]; then
        warn "Current source tree ($real_script_dir) differs from the installed extension path ($real_extension_path)"
    fi
}

verify_shell_runtime_info() {
    local info_output error_output
    info_output="$(gdbus call --session \
        --dest "$EXTENSIONS_DBUS_DEST" \
        --object-path "$EXTENSIONS_DBUS_PATH" \
        --method org.gnome.Shell.Extensions.GetExtensionInfo \
        "$UUID")"

    printf '%s\n' "$info_output" | grep -F "'settings-schema': <'$SCHEMA'>" >/dev/null ||
        fail 'GNOME Shell runtime info did not report the expected settings schema'
    printf '%s\n' "$info_output" | grep -F "'enabled': <true>" >/dev/null ||
        fail 'GNOME Shell runtime info did not report the extension as enabled'
    printf '%s\n' "$info_output" | grep -F "'hasPrefs': <true>" >/dev/null ||
        fail 'GNOME Shell runtime info did not report preferences support'
    printf '%s\n' "$info_output" | grep -F "'error': <''>" >/dev/null ||
        fail "GNOME Shell runtime info reported an extension error: $info_output"

    error_output="$(gdbus call --session \
        --dest "$EXTENSIONS_DBUS_DEST" \
        --object-path "$EXTENSIONS_DBUS_PATH" \
        --method org.gnome.Shell.Extensions.GetExtensionErrors \
        "$UUID")"
    [[ "$error_output" == '(@as [],)' ]] || fail "GNOME Shell reported extension errors: $error_output"

    log 'GNOME Shell runtime info and error list are clean'
}

verify_schema_keys() {
    local keys required_key
    keys="$(gsettings_ext list-keys "$SCHEMA")" || fail "Failed to read GSettings keys for $SCHEMA"

    for required_key in \
        auto-apply \
        wireplumber-restart \
        default-sink \
        default-source \
        hidden-outputs \
        hidden-inputs \
        disabled-outputs \
        disabled-inputs \
        stabilized-outputs; do
        printf '%s\n' "$keys" | grep -Fx "$required_key" >/dev/null ||
            fail "Missing expected GSettings key: $required_key"
    done

    log 'Verified expected GSettings keys for the extension schema'
}

roundtrip_boolean_setting() {
    local key="$1"
    local original mutated observed

    original="$(gsettings_ext get "$SCHEMA" "$key")"
    mutated="$(flip_boolean "$original")"

    log "Round-tripping $key: $original -> $mutated -> $original"
    gsettings_ext set "$SCHEMA" "$key" "$mutated"
    observed="$(gsettings_ext get "$SCHEMA" "$key")"
    [[ "$observed" == "$mutated" ]] || fail "Failed to set $key to $mutated (observed $observed)"

    gsettings_ext set "$SCHEMA" "$key" "$original"
    observed="$(gsettings_ext get "$SCHEMA" "$key")"
    [[ "$observed" == "$original" ]] || fail "Failed to restore $key to $original (observed $observed)"
}

main() {
    parse_args "$@"

    require_command gdbus
    require_command gnome-extensions
    require_command gsettings
    require_command readlink

    verify_dbus_interface
    ensure_extension_active
    verify_shell_runtime_info
    verify_schema_keys

    if [[ "$READ_ONLY" == 'false' ]]; then
        RESTORE_AUTO_APPLY="$(gsettings_ext get "$SCHEMA" auto-apply)"
        RESTORE_WP_RESTART="$(gsettings_ext get "$SCHEMA" wireplumber-restart)"
        roundtrip_boolean_setting auto-apply
        roundtrip_boolean_setting wireplumber-restart
        RESTORE_AUTO_APPLY=""
        RESTORE_WP_RESTART=""
        log 'Completed reversible GSettings round-trip checks'
    else
        log 'Read-only mode enabled; skipped GSettings round-trip checks'
    fi

    log 'Smoke verification passed'
    log 'Hardware-sensitive paths such as hotplug, lock/unlock restore, and live audio switching still need manual verification.'
}

main "$@"
