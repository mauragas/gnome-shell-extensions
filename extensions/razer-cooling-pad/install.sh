#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="$HOME/.local/lib/razer-cooling-pad"
USER_SYSTEMD_DIR="$HOME/.config/systemd/user"
START_SERVICE_NAME="razer-cooling-pad.service"
LEGACY_SHUTDOWN_SERVICE_NAME="razer-cooling-pad-shutdown.service"
HELPER_SRC="$SCRIPT_DIR/cooling-pad-hid.py"
HIDRAW_RULE_SRC="$SCRIPT_DIR/udev/70-razer-laptop-cooling-pad-hidraw.rules"
USB_RULE_SRC="$SCRIPT_DIR/udev/71-razer-laptop-cooling-pad-usb.rules"

warn() {
    echo "Warning: $*" >&2
}

require_file() {
    local path="$1"

    if [[ ! -f "$path" ]]; then
        echo "Missing required file: $path" >&2
        exit 1
    fi
}

install_user_service() {
    local service_name="$1"

    install -m644 "$SCRIPT_DIR/systemd/$service_name" "$USER_SYSTEMD_DIR/$service_name"
}

require_file "$SCRIPT_DIR/razer_cooling_pad.py"
require_file "$HELPER_SRC"
require_file "$SCRIPT_DIR/systemd/$START_SERVICE_NAME"

install -d "$DEST_DIR" "$DEST_DIR/udev" "$USER_SYSTEMD_DIR"
install -m755 "$SCRIPT_DIR/razer_cooling_pad.py" "$DEST_DIR/razer_cooling_pad.py"
install -m755 "$HELPER_SRC" "$DEST_DIR/cooling-pad-hid.py"

if [[ -f "$HIDRAW_RULE_SRC" ]]; then
    install -m644 "$HIDRAW_RULE_SRC" "$DEST_DIR/udev/$(basename "$HIDRAW_RULE_SRC")"
fi

if [[ -f "$USB_RULE_SRC" ]]; then
    install -m644 "$USB_RULE_SRC" "$DEST_DIR/udev/$(basename "$USB_RULE_SRC")"
fi

install_user_service "$START_SERVICE_NAME"

echo "Installed wrapper to $DEST_DIR/razer_cooling_pad.py"
echo "Installed helper to $DEST_DIR/cooling-pad-hid.py"
echo "Installed user service to $USER_SYSTEMD_DIR/$START_SERVICE_NAME"

if command -v python3 >/dev/null 2>&1; then
    if python3 "$DEST_DIR/razer_cooling_pad.py" shutdown >/dev/null 2>&1; then
        echo "Stopped any previously running detached cooling-pad helper"
    else
        warn "Could not stop a previously running cooling-pad helper automatically."
    fi
fi

if command -v systemctl >/dev/null 2>&1; then
    if systemctl --user disable --now "$LEGACY_SHUTDOWN_SERVICE_NAME" >/dev/null 2>&1; then
        echo "Disabled legacy $LEGACY_SHUTDOWN_SERVICE_NAME"
    fi

    if [[ -f "$USER_SYSTEMD_DIR/$LEGACY_SHUTDOWN_SERVICE_NAME" ]]; then
        rm -f "$USER_SYSTEMD_DIR/$LEGACY_SHUTDOWN_SERVICE_NAME"
        echo "Removed legacy $LEGACY_SHUTDOWN_SERVICE_NAME"
    fi

    if systemctl --user daemon-reload >/dev/null 2>&1; then
        if systemctl --user enable "$START_SERVICE_NAME" >/dev/null 2>&1; then
            echo "Enabled $START_SERVICE_NAME"
        else
            warn "Could not enable $START_SERVICE_NAME automatically."
        fi

        if systemctl --user restart "$START_SERVICE_NAME" >/dev/null 2>&1; then
            echo "Started $START_SERVICE_NAME"
        else
            warn "Could not start $START_SERVICE_NAME automatically."
        fi
    else
        warn "Could not reload the user systemd manager automatically."
        warn "Run: systemctl --user daemon-reload"
        warn "Run: systemctl --user enable $START_SERVICE_NAME"
        warn "Run: systemctl --user restart $START_SERVICE_NAME"
    fi
else
    warn "systemctl is not installed; enable the user service manually."
fi

echo ""
echo "Optional: install direct USB permission rules if hardware access is denied"
if [[ -f "$DEST_DIR/udev/70-razer-laptop-cooling-pad-hidraw.rules" ]]; then
    echo "  sudo install -Dm644 $DEST_DIR/udev/70-razer-laptop-cooling-pad-hidraw.rules /etc/udev/rules.d/70-razer-laptop-cooling-pad-hidraw.rules"
    echo "  sudo udevadm control --reload-rules"
    echo "  sudo udevadm trigger --subsystem-match=hidraw"
fi
if [[ -f "$DEST_DIR/udev/71-razer-laptop-cooling-pad-usb.rules" ]]; then
    echo "  sudo apt install python3-hid"
    echo "  sudo install -Dm644 $DEST_DIR/udev/71-razer-laptop-cooling-pad-usb.rules /etc/udev/rules.d/71-razer-laptop-cooling-pad-usb.rules"
    echo "  sudo udevadm control --reload-rules"
    echo "  sudo udevadm trigger --subsystem-match=usb --attr-match=idVendor=1532 --attr-match=idProduct=0f43"
    echo "  Replug the cooling pad after the USB rule is installed."
fi

echo ""
echo "Quick verification:"
echo "  python3 $DEST_DIR/razer_cooling_pad.py probe"
echo "  python3 $DEST_DIR/cooling-pad-hid.py thermal-status"
echo "  systemctl --user status $START_SERVICE_NAME"
echo "  journalctl --user -u $START_SERVICE_NAME -n 50 --no-pager"
