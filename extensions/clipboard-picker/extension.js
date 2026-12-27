import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    addToHistory,
    enforceHistoryCap,
    entryTitle,
    normalizeText,
    pinHistoryEntry,
    removeEntry,
    shouldRecord,
    unpinByText,
    wipeHistory,
} from './lib/clipboard-store.js';
import {
    loadStoreFile,
    updateStoreFile,
} from './storage.js';
import {ClipboardPicker} from './ui/picker.js';

// ── Constants ────────────────────────────────────────────────────────────────
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.clipboard-picker';
const OPEN_PICKER_KEY = 'open-picker';
const PANEL_MENU_ALIGNMENT = 0.5;
const CAPTURE_DEBOUNCE_MS = 75;
const POLL_INTERVAL_MS = 1000;
const SELF_COPY_WINDOW_US = 10_000_000; // 10s in GLib monotonic microseconds
const QUICK_MENU_ITEM_LIMIT = 5;

// ── Extension class ──────────────────────────────────────────────────────────
export default class ClipboardPickerExtension extends Extension {
    enable() {
        this._settings = this.getSettings(SETTINGS_SCHEMA);
        this._captureSeq = 0;
        this._captureTimeout = null;
        this._pollTimeout = null;
        this._watcherTarget = null;
        this._watcherSignalId = null;
        this._keybindingRegistered = false;
        this._settingsSignalIds = [];
        this._lastTab = null;
        this._lastSeenText = null;
        this._selfCopyText = null;
        this._selfCopyAtUs = 0;
        this._clipboard = null;
        this._indicator = null;
        this._indicatorIcon = null;
        this._indicatorMenuOpenId = null;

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

        this._picker = new ClipboardPicker({
            onPick: (entry, _tab) => this._copyFromPicker(entry.text),
            onTogglePin: (entry, tab) => this._togglePin(entry, tab),
            onDelete: (entry, tab) => this._deleteEntry(entry, tab),
            onClose: tab => {
                this._lastTab = tab;
            },
        });

        this._buildIndicator();
        this._setupWatcher();
        this._registerKeybinding();
        this._connectSettingsSignals();
        this._syncPanelIcon();
    }

    disable() {
        // Invalidate any in-flight async clipboard reads.
        this._captureSeq++;

        if (this._captureTimeout) {
            GLib.source_remove(this._captureTimeout);
            this._captureTimeout = null;
        }
        if (this._pollTimeout) {
            GLib.source_remove(this._pollTimeout);
            this._pollTimeout = null;
        }

        if (this._watcherSignalId !== null && this._watcherTarget) {
            try {
                this._watcherTarget.disconnect(this._watcherSignalId);
            } catch {
                // Target may already be gone during shutdown.
            }
        }
        this._watcherSignalId = null;
        this._watcherTarget = null;

        for (const id of this._settingsSignalIds ?? [])
            this._settings?.disconnect(id);
        this._settingsSignalIds = [];

        if (this._keybindingRegistered) {
            try {
                Main.wm.removeKeybinding(OPEN_PICKER_KEY);
            } catch (e) {
                console.error(`[clipboard-picker] removeKeybinding failed: ${e.message}`);
            }
            this._keybindingRegistered = false;
        }

        this._picker?.destroy();
        this._picker = null;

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

        // Writes are synchronous reload-modify-write, so there is no
        // pending debounced write to flush here.
        this._store = null;
        this._clipboard = null;
        this._selfCopyText = null;
        this._lastSeenText = null;
        this._settings = null;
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
            if (result && result.added)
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

    _copyFromPicker(text) {
        if (!this._settings)
            return;
        this._copyToClipboard(text);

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

    // ── Picker open/close ──────────────────────────────────────────────────

    _togglePicker() {
        if (!this._settings)
            return;
        if (this._picker?.isOpen) {
            this._picker.close();
            return;
        }
        this._openPicker();
    }

    _openPicker() {
        if (!this._settings || !this._picker)
            return;
        if (this._isScreenLocked()) {
            Main.notify('Clipboard Picker', 'Unlock the screen to open the picker');
            return;
        }

        this._indicator?.menu?.close();

        let state;
        try {
            state = loadStoreFile();
            this._store = state;
        } catch (e) {
            console.error(`[clipboard-picker] could not reload store: ${e.message}`);
            state = this._store ?? {version: 1, favorites: [], history: []};
        }

        const historyEnabled = this._settings.get_boolean('enable-history');
        let initialTab = 'history';
        if (!historyEnabled)
            initialTab = 'favorites';
        else if (this._lastTab === 'favorites' || this._lastTab === 'history')
            initialTab = this._lastTab;
        else if (state.history.length === 0 && state.favorites.length > 0)
            initialTab = 'favorites';

        const opened = this._picker.show({state, historyEnabled, initialTab});
        if (!opened)
            Main.notify('Clipboard Picker', 'Could not open the picker');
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
            this._togglePicker();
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
        openItem.connect('activate', () => this._openPicker());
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
            clearItem.connect('activate', () => {
                try {
                    const {state} = updateStoreFile(storeToClear => {
                        wipeHistory(storeToClear);
                        return true;
                    });
                    this._store = state;
                    this._picker?.refreshState?.(state);
                } catch (e) {
                    console.error(`[clipboard-picker] clear history failed: ${e.message}`);
                }
            });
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
        ];
    }
}

function isFavoriteText(state, text) {
    const normalized = normalizeText(text);
    return (state.favorites ?? []).some(entry => entry.text === normalized);
}
