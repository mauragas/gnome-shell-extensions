import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    SETTINGS_SNAPSHOT_KEYS,
    SNAPSHOT_BOOL_KEYS,
    SNAPSHOT_INT_KEYS,
    SNAPSHOT_STRV_KEYS,
    addToHistory,
    applyHistoryCleanup,
    enforceHistoryCap,
    entryTitle,
    normalizeText,
    pinHistoryEntry,
    pruneExpiredHistory,
    removeEntry,
    shouldRecord,
    unpinByText,
    wipeHistory,
} from './lib/clipboard-store.js';
import {
    collectStoreSettingsSnapshot,
    configureStoreSettings,
    getConfiguredSyncPath,
    isSyncFileBlocked,
    isSyncFileMode,
    isSyncSwitchPending,
    loadBuiltInStoreFile,
    loadStoreFile,
    loadStoreFileAtPath,
    loadSyncFileSettingsSnapshot,
    probeSyncFile,
    retryBlockedSyncFile,
    saveStoreFileAt,
    updateStoreFile,
    writeSettingsSnapshotToSyncFile,
} from './storage.js';
import {ClipboardPicker} from './ui/picker.js';

// ── Constants ────────────────────────────────────────────────────────────────
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.clipboard-picker';
const OPEN_PICKER_KEY = 'open-picker';
const PANEL_MENU_ALIGNMENT = 0.5;
const CAPTURE_DEBOUNCE_MS = 75;
const POLL_INTERVAL_MS = 1000;
const SELF_COPY_WINDOW_US = 10_000_000; // 10s in GLib monotonic microseconds
const FAILURE_NOTIFY_THROTTLE_US = 30_000_000; // 30s per failure kind
const QUICK_MENU_ITEM_LIMIT = 5;
// How often age-based cleanup runs while the Shell stays up. Five minutes
// keeps a 1-hour retention reasonably prompt without reloading the small
// store file constantly; cleanup also runs at startup and is re-checked
// whenever the picker is opened.
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
// Debounce for writing settings changes back into the sync file's
// settings snapshot (see _applySyncFileSettings).
const SNAPSHOT_WRITE_DEBOUNCE_MS = 500;
// Internal cross-process handshake (see schema): true while a sync-file
// snapshot is being pushed into GSettings, so neither process treats
// the restored values as user toggles.
const SNAPSHOT_APPLYING_KEY = 'sync-snapshot-applying';
const SYNC_MONITOR_DEBOUNCE_MS = 500;

// ── Extension class ──────────────────────────────────────────────────────────
export default class ClipboardPickerExtension extends Extension {
    enable() {
        this._settings = this.getSettings(SETTINGS_SCHEMA);
        this._captureSeq = 0;
        this._captureTimeout = null;
        this._pasteTimeout = null;
        this._failureNotifyAt = {};
        this._pollTimeout = null;
        this._cleanupTimeout = null;
        this._snapshotWriteTimeout = null;
        this._syncMonitor = null;
        this._syncMonitorSignalId = null;
        this._syncMonitorTimeout = null;
        this._syncMonitorPath = null;
        this._lastSyncPath = '';
        this._watcherTarget = null;
        this._watcherSignalId = null;
        this._keybindingRegistered = false;
        this._settingsSignalIds = [];
        this._lastSeenText = null;
        this._selfCopyText = null;
        this._selfCopyAtUs = 0;
        this._clipboard = null;
        this._indicator = null;
        this._indicatorIcon = null;
        this._indicatorMenuOpenId = null;

        // Sync file first: register the settings with the storage
        // layer, then (before any settings-change handlers exist)
        // clear a pending switch and push the sync file's settings
        // snapshot into GSettings, so startup cleanup, the keybinding,
        // the panel icon, and recording all see the restored values.
        configureStoreSettings(this._settings);
        this._applySyncFileSettings();

        try {
            this._clipboard = St.Clipboard.get_default();
        } catch (e) {
            console.error(`[clipboard-picker] St.Clipboard unavailable: ${e.message}`);
        }

        // In-memory copy is a cache for the panel menu; the file on disk
        // is the source of truth and is reloaded/modified synchronously
        // around every mutation (see storage.js), so Preferences edits
        // made in the separate prefs process are never clobbered.
        try {
            this._store = loadStoreFile();
        } catch (e) {
            console.error(`[clipboard-picker] could not load store: ${e.message}`);
            this._store = {version: 1, favorites: [], history: []};
        }

        // Automatic cleanup runs before the picker/menu exist, so a
        // "clear on startup" (login/reboot/Shell restart) or an expired
        // history never flashes stale entries.
        this._applyStartupCleanup();

        this._picker = new ClipboardPicker({
            onPick: (entry, _tab) => this._copyFromPicker(entry.text),
            onTogglePin: (entry, tab) => this._togglePin(entry, tab),
            onDelete: (entry, tab) => this._deleteEntry(entry, tab),
            onClearHistory: () => this._clearHistory(),
            onOpenPreferences: () => {
                if (this._settings)
                    this.openPreferences();
            },
        });

        this._buildIndicator();
        this._setupWatcher();
        this._startCleanupTimer();
        this._registerKeybinding();
        this._connectSettingsSignals();
        this._setupSyncFileMonitor();
        this._syncPanelIcon();
    }

    _removeTimeoutField(field) {
        if (this[field]) {
            GLib.source_remove(this[field]);
            this[field] = null;
        }
    }

    _disconnectWatcher() {
        if (this._watcherSignalId !== null && this._watcherTarget) {
            try {
                this._watcherTarget.disconnect(this._watcherSignalId);
            } catch {
                // Target may already be gone during shutdown.
            }
        }
        this._watcherSignalId = null;
        this._watcherTarget = null;
    }

    _disconnectSettingsSignals() {
        for (const id of this._settingsSignalIds ?? [])
            this._settings?.disconnect(id);
        this._settingsSignalIds = [];
    }

    _removePickerKeybinding() {
        if (!this._keybindingRegistered)
            return;

        try {
            Main.wm.removeKeybinding(OPEN_PICKER_KEY);
        } catch (e) {
            console.error(`[clipboard-picker] removeKeybinding failed: ${e.message}`);
        }
        this._keybindingRegistered = false;
    }

    _teardownIndicator() {
        if (this._indicatorMenuOpenId !== null && this._indicator) {
            try {
                this._indicator.menu.disconnect(this._indicatorMenuOpenId);
            } catch {
                // Menu may already be destroyed.
            }
        }
        this._indicatorMenuOpenId = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._indicatorIcon = null;
    }

    disable() {
        // Invalidate any in-flight async clipboard reads.
        this._captureSeq++;

        // Flush a pending debounced snapshot write synchronously:
        // discarding it would let the stale snapshot in the sync file
        // roll the setting back at the next startup apply.
        this._flushSnapshotWrite();
        this._disconnectSyncFileMonitor();

        const timeoutFields = [
            '_captureTimeout',
            '_pollTimeout',
            '_cleanupTimeout',
            '_pasteTimeout',
            '_snapshotWriteTimeout',
            '_syncMonitorTimeout',
        ];
        for (const field of timeoutFields)
            this._removeTimeoutField(field);

        this._disconnectWatcher();
        this._disconnectSettingsSignals();
        this._removePickerKeybinding();

        this._picker?.destroy();
        this._picker = null;

        this._teardownIndicator();

        configureStoreSettings(null);
        this._store = null;
        this._clipboard = null;
        this._selfCopyText = null;
        this._lastSeenText = null;
        this._settings = null;
    }

    // ── Sync file settings snapshot ────────────────────────────────────────
    // When a sync file is configured, it carries a settings snapshot (see
    // clipboard-store.js SETTINGS_SNAPSHOT_KEYS) next to favorites and
    // history. GSettings stays the runtime source of truth — the
    // snapshot is pushed into GSettings here at startup (before
    // _connectSettingsSignals, so restoring enable-history=false does
    // not trigger the history-wipe handler) and settings changes are
    // written back debounced (_scheduleSnapshotWrite). storage.js
    // handles the rest: pending-switch and blocked (unreadable sync
    // file) fallbacks to the built-in store.

    _isApplyingSyncSnapshot() {
        try {
            return !!this._settings?.get_boolean(SNAPSHOT_APPLYING_KEY);
        } catch {
            return false;
        }
    }

    _applySyncFileSettings({logStatus = true} = {}) {
        // Reaching startup means a pending switch's restart happened:
        // clear the handshake so saving to the sync file resumes.
        try {
            if (this._settings.get_boolean('sync-file-switch-pending'))
                this._settings.set_boolean('sync-file-switch-pending', false);
        } catch (e) {
            console.error(`[clipboard-picker] could not clear sync-file switch pending: ${e.message}`);
        }

        const snapshot = loadSyncFileSettingsSnapshot();
        if (snapshot) {
            // Suppress side effects in BOTH processes while applying:
            // restoring enable-history=false must not wipe the
            // just-restored history via this process's (or Prefs')
            // changed::enable-history handler, and restoring the
            // history limit must not cap via the limit handler.
            let applied = 0;
            try {
                this._settings.set_boolean(SNAPSHOT_APPLYING_KEY, true);
            } catch (e) {
                console.error(`[clipboard-picker] could not set snapshot-applying flag: ${e.message}`);
            }
            try {
                const apply = (keys, setter) => {
                    for (const key of keys) {
                        if (!(key in snapshot))
                            continue;
                        try {
                            setter(key, snapshot[key]);
                            applied++;
                        } catch (e) {
                            console.error(`[clipboard-picker] could not restore setting ${key}: ${e.message}`);
                        }
                    }
                };
                apply(SNAPSHOT_BOOL_KEYS, (key, value) =>
                    this._settings.set_boolean(key, value));
                apply(SNAPSHOT_INT_KEYS, (key, value) =>
                    this._settings.set_int(key, value));
                apply(SNAPSHOT_STRV_KEYS, (key, value) =>
                    this._settings.set_strv(key, value));
            } finally {
                try {
                    this._settings.set_boolean(SNAPSHOT_APPLYING_KEY, false);
                } catch (e) {
                    console.error(`[clipboard-picker] could not clear snapshot-applying flag: ${e.message}`);
                }
            }
            if (applied > 0) {
                console.log(`[clipboard-picker] restored ${applied} setting(s) ` +
                    `from sync file ${getConfiguredSyncPath()}`);
            }
        }

        this._lastSyncPath = getConfiguredSyncPath();

        if (!logStatus)
            return;
        if (isSyncFileBlocked()) {
            console.error(`[clipboard-picker] sync file ${getConfiguredSyncPath()} ` +
                'is unreadable; falling back to the built-in store ' +
                '(the sync file is left untouched)');
        } else if (isSyncFileMode()) {
            console.log(`[clipboard-picker] using sync file ${getConfiguredSyncPath()}`);
        }
    }

    _scheduleSnapshotWrite() {
        if (this._isApplyingSyncSnapshot())
            return;
        if (this._snapshotWriteTimeout)
            GLib.source_remove(this._snapshotWriteTimeout);
        this._snapshotWriteTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, SNAPSHOT_WRITE_DEBOUNCE_MS, () => {
                this._snapshotWriteTimeout = null;
                this._flushSnapshotWrite();
                return GLib.SOURCE_REMOVE;
            });
    }

    _flushSnapshotWrite() {
        if (this._snapshotWriteTimeout) {
            GLib.source_remove(this._snapshotWriteTimeout);
            this._snapshotWriteTimeout = null;
        }
        if (!this._settings || this._isApplyingSyncSnapshot())
            return;
        try {
            // Snapshot-only writer: no-ops unless an existing, valid
            // sync file is the active target (see storage.js), so it
            // can never resurrect a deleted sync file as empty.
            if (writeSettingsSnapshotToSyncFile()) {
                try {
                    this._store = loadStoreFile();
                } catch {
                    // Keep the cached store.
                }
            }
        } catch (e) {
            console.error(`[clipboard-picker] sync settings write failed: ${e.message}`);
        }
    }

    _setupSyncFileMonitor() {
        this._disconnectSyncFileMonitor();
        const syncPath = getConfiguredSyncPath();
        this._syncMonitorPath = syncPath;
        if (!syncPath || !this._settings)
            return;
        try {
            this._syncMonitor = Gio.File.new_for_path(syncPath)
                .monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._syncMonitorSignalId = this._syncMonitor.connect(
                'changed', () => this._onSyncFileChanged());
        } catch (e) {
            console.error(`[clipboard-picker] sync file monitor failed: ${e.message}`);
            this._syncMonitor = null;
            this._syncMonitorSignalId = null;
        }
    }

    _disconnectSyncFileMonitor() {
        if (this._syncMonitorTimeout) {
            GLib.source_remove(this._syncMonitorTimeout);
            this._syncMonitorTimeout = null;
        }
        if (this._syncMonitorSignalId !== null && this._syncMonitor) {
            try {
                this._syncMonitor.disconnect(this._syncMonitorSignalId);
            } catch {
                // Monitor may already be gone during shutdown.
            }
        }
        this._syncMonitorSignalId = null;
        this._syncMonitor = null;
    }

    _onSyncFileChanged() {
        if (this._syncMonitorTimeout)
            GLib.source_remove(this._syncMonitorTimeout);
        this._syncMonitorTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, SYNC_MONITOR_DEBOUNCE_MS, () => {
                this._syncMonitorTimeout = null;
                if (!this._settings)
                    return GLib.SOURCE_REMOVE;
                try {
                    if (retryBlockedSyncFile()) {
                        // The file parses again: apply its snapshot
                        // (suppressed handlers) and rebind the picker
                        // shortcut in case it changed.
                        this._applySyncFileSettings({logStatus: false});
                        this._removePickerKeybinding();
                        this._registerKeybinding();
                        this._syncPanelIcon();
                    }
                    this._store = loadStoreFile();
                    this._picker?.refreshState?.(this._store);
                } catch (e) {
                    console.error(`[clipboard-picker] sync file change handling failed: ${e.message}`);
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    // ── Automatic history cleanup ──────────────────────────────────────────
    // Settings (Preferences → History Cleanup):
    //  - clear-history-on-startup: wipe all history (favorites kept) every
    //    time the extension starts — after a reboot/log-in or a Shell
    //    restart. Toggling it on takes effect at the next start, not
    //    immediately, so flipping the switch cannot destroy history by
    //    accident.
    //  - history-max-age-hours: delete entries older than N hours while
    //    the Shell keeps running (0 = disabled).

    _applyStartupCleanup() {
        if (!this._settings)
            return;
        const clearOnStartup =
            this._settings.get_boolean('clear-history-on-startup');
        const maxAgeHours = this._settings.get_int('history-max-age-hours');
        if (!clearOnStartup && maxAgeHours === 0)
            return;
        try {
            const {state, result} = updateStoreFile(store => {
                const outcome = applyHistoryCleanup(store, {
                    clearOnStartup,
                    maxAgeHours,
                    now: Date.now(),
                });
                return outcome.removed > 0 ? outcome : false;
            });
            this._store = state;
            if (result && result.removed > 0) {
                console.log(`[clipboard-picker] startup cleanup removed ` +
                    `${result.removed} histor${result.removed === 1 ? 'y entry' : 'y entries'}` +
                    (result.clearedAll ? ' (cleared on startup)' : ' (expired)'));
            }
        } catch (e) {
            console.error(`[clipboard-picker] startup cleanup failed: ${e.message}`);
        }
    }

    _pruneExpiredHistory() {
        if (!this._settings)
            return 0;
        const maxAgeHours = this._settings.get_int('history-max-age-hours');
        if (maxAgeHours === 0)
            return 0;
        try {
            const {state, result} = updateStoreFile(store => {
                const removed = pruneExpiredHistory(store, {
                    maxAgeHours,
                    now: Date.now(),
                });
                return removed > 0 ? removed : false;
            });
            this._store = state;
            const removed = typeof result === 'number' ? result : 0;
            if (removed > 0)
                this._picker?.refreshState?.(state);
            return removed;
        } catch (e) {
            console.error(`[clipboard-picker] expired-history cleanup failed: ${e.message}`);
            return 0;
        }
    }

    _startCleanupTimer() {
        const tick = () => {
            this._cleanupTimeout = null;
            if (!this._settings)
                return GLib.SOURCE_REMOVE;
            this._pruneExpiredHistory();
            this._cleanupTimeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, CLEANUP_INTERVAL_MS, tick);
            return GLib.SOURCE_REMOVE;
        };
        this._cleanupTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, CLEANUP_INTERVAL_MS, tick);
    }

    // ── Clipboard watching ─────────────────────────────────────────────────

    _setupWatcher() {
        const onOwnerChanged = (...args) => {
            if (this._isClipboardOwnerChange(args))
                this._scheduleCapture();
        };

        // Preferred (verified on GNOME Shell 46): the MetaSelection object
        // from global.display.get_selection() emits 'owner-changed' when
        // the clipboard (or primary/DND) owner changes.
        try {
            const selection = global.display.get_selection();
            if (selection) {
                this._watcherTarget = selection;
                this._watcherSignalId =
                    selection.connect('owner-changed', onOwnerChanged);
                return;
            }
        } catch (e) {
            console.log(`[clipboard-picker] MetaSelection watcher unavailable ` +
                `(${e.message}); trying St.Clipboard`);
            this._watcherTarget = null;
            this._watcherSignalId = null;
        }

        // Fallback: St.Clipboard owner-changed (not present on Shell 46,
        // but harmless to try on other versions).
        if (this._clipboard) {
            try {
                this._watcherTarget = this._clipboard;
                this._watcherSignalId =
                    this._clipboard.connect('owner-changed', onOwnerChanged);
                return;
            } catch (e) {
                console.log(`[clipboard-picker] St.Clipboard 'owner-changed' ` +
                    `unavailable (${e.message}); falling back to polling`);
                this._watcherTarget = null;
                this._watcherSignalId = null;
            }
        }

        // Last resort: poll the clipboard text once a second and record
        // changes. Copy bursts within one interval collapse to the last.
        const pollTick = () => {
            this._pollTimeout = null;
            if (!this._settings)
                return GLib.SOURCE_REMOVE;
            this._captureNow({onlyIfChanged: true});
            this._pollTimeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, pollTick);
            return GLib.SOURCE_REMOVE;
        };
        this._pollTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, pollTick);
    }

    _isClipboardOwnerChange(args) {
        // MetaSelection 'owner-changed' carries a MetaSelectionType among
        // its arguments (clipboard is SELECTION_CLIPBOARD). Be liberal
        // about argument order across Shell versions: if a numeric
        // selection-type argument is present, require it to be the
        // clipboard; if there is none, treat the change as relevant.
        const numericArgs = (args ?? []).slice(1)
            .filter(arg => typeof arg === 'number');
        if (numericArgs.length === 0)
            return true;
        return numericArgs.includes(Meta.SelectionType.SELECTION_CLIPBOARD);
    }

    _scheduleCapture() {
        if (this._captureTimeout)
            GLib.source_remove(this._captureTimeout);
        this._captureTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, CAPTURE_DEBOUNCE_MS, () => {
                this._captureTimeout = null;
                if (this._settings)
                    this._captureNow();
                return GLib.SOURCE_REMOVE;
            });
    }

    _captureNow({onlyIfChanged = false} = {}) {
        if (!this._clipboard || !this._settings)
            return;
        const seq = ++this._captureSeq;
        try {
            this._clipboard.get_text(
                St.ClipboardType.CLIPBOARD,
                (_clipboard, text) => {
                    if (seq !== this._captureSeq || !this._settings)
                        return;
                    if (typeof text !== 'string')
                        return;
                    if (onlyIfChanged && text === this._lastSeenText)
                        return;
                    this._lastSeenText = text;
                    this._recordText(text);
                });
        } catch (e) {
            console.error(`[clipboard-picker] clipboard read failed: ${e.message}`);
        }
    }

    _isScreenLocked() {
        return !!Main.screenShield?.active;
    }

    _consumeSelfCopy(text) {
        if (this._selfCopyText === null)
            return false;
        const withinWindow =
            GLib.get_monotonic_time() - this._selfCopyAtUs < SELF_COPY_WINDOW_US;
        const matches = normalizeText(text) === this._selfCopyText;
        if (matches)
            this._selfCopyText = null;
        return matches && withinWindow;
    }

    _recordText(text) {
        if (!this._settings)
            return;
        if (!this._settings.get_boolean('enable-history'))
            return;
        if (this._isScreenLocked())
            return;
        if (this._consumeSelfCopy(text))
            return;

        const check = shouldRecord(text);
        if (!check.ok)
            return;

        try {
            const {state, result} = updateStoreFile(store => {
                const outcome = addToHistory(store, check.text, {
                    historyLimit: this._settings.get_int('history-limit'),
                });
                return outcome.added ? outcome : false;
            });
            this._store = state;
            if (result?.added)
                this._picker?.refreshState?.(state);
        } catch (e) {
            console.error(`[clipboard-picker] failed to record clipboard: ${e.message}`);
        }
    }

    // ── Copying / picker callbacks ─────────────────────────────────────────

    _copyToClipboard(text) {
        if (!this._clipboard)
            return false;
        const normalized = normalizeText(text);
        this._selfCopyText = normalized;
        this._selfCopyAtUs = GLib.get_monotonic_time();
        this._lastSeenText = normalized;
        try {
            this._clipboard.set_text(St.ClipboardType.CLIPBOARD, normalized);
            return true;
        } catch (e) {
            console.error(`[clipboard-picker] clipboard write failed: ${e.message}`);
            this._selfCopyText = null;
            return false;
        }
    }

    // Attempt to paste the picked text into the previously focused window
    // by synthesizing Ctrl+V. Paths, in order:
    //  1. Meta.VirtualKeyboard where the Shell exposes it (mutter >= 47).
    //  2. `xdotool key ctrl+v` subprocess on X11 sessions (GNOME 46 has no
    //     safe in-process synthetic-paste API: Meta.VirtualKeyboard is
    //     undefined there, and Clutter.VirtualInputDevice notify segfaults
    //     the Shell — both verified in nested tests).
    // If neither is available this quietly does nothing and the
    // copy-on-pick + manual Ctrl+V flow applies.
    _trySyntheticPaste() {
        return this._tryVirtualKeyboardPaste() || this._tryXdotoolPaste();
    }

    _tryXdotoolPaste() {
        try {
            const isWayland =
                typeof Meta.is_wayland_compositor === 'function'
                    ? Meta.is_wayland_compositor()
                    : true; // assume Wayland (safer) when unknown
            if (isWayland)
                return false;
            if (!GLib.find_program_in_path('xdotool'))
                return false;
            Gio.Subprocess.new(
                ['xdotool', 'key', 'ctrl+v'], Gio.SubprocessFlags.NONE);
            return true;
        } catch (e) {
            console.error(`[clipboard-picker] xdotool paste failed: ${e.message}`);
            return false;
        }
    }

    _tryVirtualKeyboardPaste() {
        const VirtualKeyboard = Meta.VirtualKeyboard;
        if (VirtualKeyboard === undefined)
            return false;
        try {
            const session = typeof VirtualKeyboard.new_session === 'function'
                ? VirtualKeyboard.new_session(global.display)
                : new VirtualKeyboard();
            if (!session)
                return false;
            const time = typeof Meta.get_current_time === 'function'
                ? Meta.get_current_time()
                : (GLib.get_monotonic_time() / 1000) >>> 0;
            if (typeof session.notify_keyval === 'function') {
                session.notify_keyval(time, Clutter.KEY_Control_L, true);
                session.notify_keyval(time, Clutter.KEY_v, true);
                session.notify_keyval(time, Clutter.KEY_v, false);
                session.notify_keyval(time, Clutter.KEY_Control_L, false);
            } else if (typeof session.notify_key === 'function') {
                // Evdev key codes: KEY_LEFTCTRL=37, KEY_V=47.
                session.notify_key(time, 37, true);
                session.notify_key(time, 47, true);
                session.notify_key(time, 47, false);
                session.notify_key(time, 37, false);
            } else {
                return false;
            }
            return true;
        } catch (e) {
            console.error(`[clipboard-picker] synthetic paste failed: ${e.message}`);
            return false;
        }
    }

    // Failure notification, modeled on razer-cooling-pad's alerts:
    // problem as the title, diagnosis + remedy in the body, repeated
    // failures rate-limited per kind instead of stacking notifications.
    _notifyFailure(kind, title, body) {
        try {
            const nowUs = GLib.get_monotonic_time();
            const lastUs = this._failureNotifyAt?.[kind] ?? 0;
            if (nowUs - lastUs < FAILURE_NOTIFY_THROTTLE_US)
                return;
            this._failureNotifyAt[kind] = nowUs;
            Main.notify(title, body);
        } catch (e) {
            console.error(`[clipboard-picker] failure notification failed: ${e.message}`);
        }
    }

    _notifyPasteFailure() {
        const isWayland =
            typeof Meta.is_wayland_compositor === 'function'
                ? Meta.is_wayland_compositor()
                : true;
        const hasVirtualKeyboard = Meta.VirtualKeyboard !== undefined;
        const hasXdotool = GLib.find_program_in_path('xdotool') !== null;

        let remedy;
        if (!isWayland && !hasXdotool) {
            remedy = 'Press Ctrl+V to paste it here. For automatic paste ' +
                'on GNOME 46/X11, install xdotool ' +
                '(sudo apt install xdotool), then reload the extension.';
        } else if (isWayland && !hasVirtualKeyboard) {
            remedy = 'Press Ctrl+V to paste it here. Automatic paste ' +
                'needs mutter ≥ 47 virtual-keyboard support; upgrade ' +
                'GNOME for it, or keep pasting with Ctrl+V.';
        } else {
            remedy = 'Press Ctrl+V to paste the selected text.';
        }

        this._notifyFailure(
            'paste',
            'Clipboard Picker — automatic paste failed',
            `Text copied to clipboard. ${remedy}`);
    }

    _copyFromPicker(text) {
        if (!this._settings)
            return;
        const copied = this._copyToClipboard(text);
        if (!copied) {
            this._notifyFailure(
                'copy',
                'Clipboard Picker — copy failed',
                'Could not copy the selected text to the clipboard. ' +
                'Select the item again; if it keeps failing, check ' +
                '"journalctl --user -b | grep clipboard-picker".');
        }

        // Picking counts as a fresh copy: move it to the top of history
        // (or add it) instead of duplicating, when history is enabled.
        // The watcher ignores the resulting owner-change via _selfCopyText.
        if (this._settings.get_boolean('enable-history') &&
            !this._isScreenLocked()) {
            try {
                const {state} = updateStoreFile(store => {
                    const outcome = addToHistory(store, text, {
                        historyLimit: this._settings.get_int('history-limit'),
                    });
                    return outcome.added ? outcome : false;
                });
                this._store = state;
            } catch (e) {
                console.error(`[clipboard-picker] failed to record pick: ${e.message}`);
            }
        }

        // The picker has already closed by the time onPick runs, so focus
        // is back with the previous window; give it a moment to settle,
        // then attempt the synthetic paste (no-op where unsupported).
        if (copied && !this._isScreenLocked()) {
            if (this._pasteTimeout)
                GLib.source_remove(this._pasteTimeout);
            this._pasteTimeout = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, 90, () => {
                    this._pasteTimeout = null;
                    if (this._settings && !this._isScreenLocked() &&
                        !this._trySyntheticPaste())
                        this._notifyPasteFailure();
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _togglePin(entry, tab) {
        if (!this._settings)
            return null;
        try {
            const {state} = updateStoreFile(store => {
                if (tab === 'favorites') {
                    unpinByText(store, entry.text);
                } else if (isFavoriteText(store, entry.text)) {
                    unpinByText(store, entry.text);
                } else {
                    pinHistoryEntry(store, entry.id, {});
                }
                return true;
            });
            this._store = state;
            return state;
        } catch (e) {
            console.error(`[clipboard-picker] toggle pin failed: ${e.message}`);
            return null;
        }
    }

    _deleteEntry(entry, tab) {
        if (!this._settings)
            return null;
        try {
            const {state} = updateStoreFile(store =>
                removeEntry(store, tab, entry.id) || false);
            this._store = state;
            return state;
        } catch (e) {
            console.error(`[clipboard-picker] delete failed: ${e.message}`);
            return null;
        }
    }

    // Wipe all history (favorites kept) for both the picker's
    // "Clear History" button and the panel menu item. Returns the
    // fresh state so the picker can re-render in place.
    _clearHistory() {
        if (!this._settings)
            return null;
        try {
            const {state} = updateStoreFile(store => {
                wipeHistory(store);
                return true;
            });
            this._store = state;
            this._picker?.refreshState?.(state);
            return state;
        } catch (e) {
            console.error(`[clipboard-picker] clear history failed: ${e.message}`);
            return null;
        }
    }

    // ── Picker open/close ──────────────────────────────────────────────────

    _togglePicker(source = 'shortcut') {
        if (!this._settings)
            return;
        if (this._picker?.isOpen) {
            this._picker.close();
            return;
        }
        this._openPicker(source);
    }

    // Source 'shortcut' places the picker next to the cursor; 'panel'
    // centers it under the panel icon.
    _openPicker(source = 'shortcut') {
        if (!this._settings || !this._picker)
            return;
        if (this._isScreenLocked()) {
            Main.notify('Clipboard Picker', 'Unlock the screen to open the picker');
            return;
        }

        this._indicator?.menu?.close();

        // Re-check expiry on open so entries that aged out while the
        // screen was locked or the Shell was suspended never appear.
        this._pruneExpiredHistory();

        let state;
        try {
            state = loadStoreFile();
            this._store = state;
        } catch (e) {
            console.error(`[clipboard-picker] could not reload store: ${e.message}`);
            state = this._store ?? {version: 1, favorites: [], history: []};
        }

        const historyEnabled = this._settings.get_boolean('enable-history');
        // Favorites surface first: open on Favorites whenever any exist,
        // otherwise on History (when enabled).
        const initialTab = state.favorites.length > 0 || !historyEnabled
            ? 'favorites'
            : 'history';

        let placement = 'cursor';
        let anchor = null;
        if (source === 'panel') {
            placement = 'panel';
            anchor = this._getPanelAnchor();
        }

        const opened = this._picker.show(
            {state, historyEnabled, initialTab, placement, anchor});
        if (!opened)
            Main.notify('Clipboard Picker', 'Could not open the picker');
    }

    _getPanelAnchor() {
        if (!this._indicator)
            return null;
        try {
            const [x, y] = this._indicator.get_transformed_position();
            const [width, height] = this._indicator.get_transformed_size();
            if (!Number.isFinite(x) || !Number.isFinite(y) ||
                !Number.isFinite(width) || !Number.isFinite(height))
                return null;
            return {centerX: x + width / 2, bottomY: y + height};
        } catch (e) {
            console.error(`[clipboard-picker] panel anchor failed: ${e.message}`);
            return null;
        }
    }

    // ── Panel indicator ────────────────────────────────────────────────────

    _buildIndicator() {
        this._indicator = new PanelMenu.Button(
            PANEL_MENU_ALIGNMENT,
            this.metadata.name,
            false
        );
        this._indicatorIcon = new St.Icon({
            icon_name: 'edit-paste-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(this._indicatorIcon);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        // Left-click opens the picker directly (the superclass handler may
        // open the menu first, so close it again); right-click still gets
        // the quick menu.
        this._indicator.connect('button-press-event', (_actor, event) => {
            let button = 1;
            try {
                button = event.get_button();
            } catch {
                button = 1;
            }
            if (button === 3)
                return Clutter.EVENT_PROPAGATE;
            this._indicator?.menu?.close();
            this._togglePicker('panel');
            return Clutter.EVENT_STOP;
        });

        this._indicatorMenuOpenId = this._indicator.menu.connect(
            'open-state-changed',
            (_menu, isOpen) => {
                if (isOpen && this._settings)
                    this._buildMenu();
            });
    }

    _buildMenu() {
        if (!this._indicator || !this._settings)
            return;
        const menu = this._indicator.menu;
        menu.removeAll();

        try {
            this._store = loadStoreFile();
        } catch (e) {
            console.error(`[clipboard-picker] menu store reload failed: ${e.message}`);
        }
        const store = this._store ?? {favorites: [], history: []};
        const historyEnabled = this._settings.get_boolean('enable-history');

        const openItem = new PopupMenu.PopupMenuItem('Open Clipboard Picker…');
        openItem.connect('activate', () => this._openPicker('panel'));
        menu.addMenuItem(openItem);

        const seen = new Set();
        const addQuickItems = entries => {
            let added = 0;
            for (const entry of entries) {
                if (added >= QUICK_MENU_ITEM_LIMIT)
                    break;
                if (seen.has(entry.text))
                    continue;
                seen.add(entry.text);
                added++;
                const item = new PopupMenu.PopupMenuItem(entryTitle(entry));
                item.connect('activate', () => this._copyFromPicker(entry.text));
                menu.addMenuItem(item);
            }
        };

        if (store.favorites.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            addQuickItems(store.favorites);
        }
        if (historyEnabled && store.history.length > 0) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            addQuickItems(store.history);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        if (historyEnabled && store.history.length > 0) {
            const clearItem = new PopupMenu.PopupMenuItem('Clear History');
            clearItem.connect('activate', () => this._clearHistory());
            menu.addMenuItem(clearItem);
        }

        const prefsItem = new PopupMenu.PopupMenuItem('Preferences…');
        prefsItem.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefsItem);
    }

    _syncPanelIcon() {
        if (!this._indicator || !this._settings)
            return;
        this._indicator.visible =
            this._settings.get_boolean('show-panel-icon');
        if (this._indicatorIcon) {
            const historyEnabled =
                this._settings.get_boolean('enable-history');
            this._indicatorIcon.style_class = historyEnabled
                ? 'system-status-icon'
                : 'system-status-icon cp-panel-icon-disabled';
        }
    }

    // ── Keybinding & settings ──────────────────────────────────────────────

    _registerKeybinding() {
        try {
            Main.wm.addKeybinding(
                OPEN_PICKER_KEY,
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL,
                () => this._togglePicker()
            );
            this._keybindingRegistered = true;
        } catch (e) {
            console.error(`[clipboard-picker] addKeybinding failed: ${e.message}`);
        }
    }

    _connectSettingsSignals() {
        const settings = this._settings;
        this._settingsSignalIds = [
            settings.connect('changed::show-panel-icon', () =>
                this._syncPanelIcon()),
            settings.connect('changed::enable-history', () => {
                if (this._isApplyingSyncSnapshot()) {
                    // Restored value, not a user toggle: do not wipe
                    // the just-restored history. Panel icon still syncs.
                    this._syncPanelIcon();
                    return;
                }
                const enabled = settings.get_boolean('enable-history');
                if (!enabled) {
                    // Privacy switch: stop recording and wipe stored
                    // history immediately (favorites kept). Preferences
                    // does the same write; doing it here too makes the
                    // wipe happen even if prefs is not open, and the
                    // reload-modify-write keeps both processes harmless.
                    try {
                        const {state} = updateStoreFile(store => {
                            wipeHistory(store);
                            return true;
                        });
                        this._store = state;
                    } catch (e) {
                        console.error(`[clipboard-picker] history wipe failed: ${e.message}`);
                    }
                    this._picker?.destroy();
                } else {
                    try {
                        this._store = loadStoreFile();
                    } catch {
                        // Keep the cached store.
                    }
                }
                this._syncPanelIcon();
            }),
            settings.connect('changed::history-limit', () => {
                if (this._isApplyingSyncSnapshot())
                    return;
                try {
                    const {state} = updateStoreFile(store => {
                        enforceHistoryCap(
                            store, settings.get_int('history-limit'));
                        return true;
                    });
                    this._store = state;
                } catch (e) {
                    console.error(`[clipboard-picker] history cap failed: ${e.message}`);
                }
            }),
            // No immediate action: "clear on startup" applies the next
            // time the extension starts (see _applyStartupCleanup), and
            // the periodic timer / picker-open check handle expiry.
            // A new (or cleared) max-age, however, applies right away.
            settings.connect('changed::history-max-age-hours', () => {
                if (this._isApplyingSyncSnapshot())
                    return;
                this._pruneExpiredHistory();
            }),
        ];

        // Sync file: persist snapshot settings back into the file
        // (debounced; connected after the startup snapshot apply in
        // enable(), so restoring settings does not rewrite the file),
        // and reload the cached store when the configured file changes
        // (created-file switches apply immediately; switches to an
        // existing file stay on the built-in store while pending and
        // apply at the next extension start — see storage.js).
        for (const key of SETTINGS_SNAPSHOT_KEYS) {
            this._settingsSignalIds.push(
                settings.connect(`changed::${key}`, () =>
                    this._scheduleSnapshotWrite()));
        }
        this._settingsSignalIds.push(
            settings.connect('changed::sync-file-path', () => {
                try {
                    const syncPath = getConfiguredSyncPath();
                    const previousPath = this._lastSyncPath ?? '';
                    // A path change WITHOUT the Prefs pending handshake
                    // (manual `gsettings set`, or a just-created file):
                    // treat an existing valid file as a pending switch
                    // and apply its snapshot now (suppressed handlers),
                    // instead of letting the first ordinary save
                    // overwrite its settings section before any apply.
                    // Seed a missing file from the previous store so
                    // existing data is not stranded or started empty.
                    if (syncPath && !isSyncSwitchPending() &&
                        !this._isApplyingSyncSnapshot()) {
                        const probe = probeSyncFile(syncPath);
                        if (probe.exists && probe.valid) {
                            settings.set_boolean(
                                'sync-file-switch-pending', true);
                            this._applySyncFileSettings({logStatus: false});
                            this._removePickerKeybinding();
                            this._registerKeybinding();
                            this._syncPanelIcon();
                        } else if (!probe.exists) {
                            try {
                                const seedState =
                                    previousPath && previousPath !== syncPath
                                        ? loadStoreFileAtPath(previousPath)
                                        : (this._store ?? loadBuiltInStoreFile());
                                settings.set_boolean(
                                    'sync-file-switch-pending', true);
                                saveStoreFileAt(syncPath, seedState,
                                    collectStoreSettingsSnapshot());
                                settings.set_boolean(
                                    'sync-file-switch-pending', false);
                            } catch (e) {
                                console.error(`[clipboard-picker] sync file seed failed: ${e.message}`);
                            }
                        }
                        // exists && !valid: blocked fallback applies.
                    }
                    this._lastSyncPath = syncPath;
                    this._store = loadStoreFile();
                    this._picker?.refreshState?.(this._store);
                    this._setupSyncFileMonitor();
                } catch (e) {
                    console.error(`[clipboard-picker] sync file reload failed: ${e.message}`);
                }
            }));
    }
}

function isFavoriteText(state, text) {
    const normalized = normalizeText(text);
    return (state.favorites ?? []).some(entry => entry.text === normalized);
}
