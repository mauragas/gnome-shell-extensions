import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences}
    from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    HOURS_PER_DAY,
    MAX_HISTORY_MAX_AGE_HOURS,
    MAX_ITEM_BYTES,
    SETTINGS_SNAPSHOT_KEYS,
    clampHistoryMaxAgeHours,
    countExpiredHistory,
    describeHistoryMaxAge,
    entrySnippet,
    entryTitle,
    moveFavorite,
    pinByText,
    pruneExpiredHistory,
    resolveSyncPath,
    removeEntry,
    textByteLength,
    updateFavorite,
    wipeFavorites,
    wipeHistory,
} from './lib/clipboard-store.js';
import {
    collectStoreSettingsSnapshot,
    configureStoreSettings,
    getActiveStorePath,
    getConfiguredSyncPath,
    getStorePath,
    isSyncFileBlocked,
    isSyncFileMode,
    isSyncSwitchPending,
    loadStoreFile,
    probeSyncFile,
    resolveSyncFilePath,
    retryBlockedSyncFile,
    saveStoreFileAt,
    updateStoreFile,
    writeSettingsSnapshotToSyncFile,
} from './storage.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.clipboard-picker';
const DEFAULT_SHORTCUT = '<Super>v';
// Cross-process handshake set by the extension while it applies a
// sync-file snapshot (see schema). Checked here so a snapshot-applied
// enable-history=false does not wipe the just-restored history.
const SNAPSHOT_APPLYING_KEY = 'sync-snapshot-applying';

function escapeMarkup(text) {
    return GLib.markup_escape_text(String(text ?? ''), -1);
}

function getTextViewText(textView) {
    const buffer = textView.get_buffer();
    const [start, end] = buffer.get_bounds();
    return buffer.get_text(start, end, false);
}

function formatAccelerators(accelerators) {
    if (!accelerators || accelerators.length === 0)
        return '(none set)';
    return accelerators.map(accel => {
        const [ok, key, mods] = Gtk.accelerator_parse(accel);
        return ok ? Gtk.accelerator_get_label(key, mods) : accel;
    }).join(', ');
}

function showErrorDialog(window, heading, body) {
    const dialog = new Adw.AlertDialog({
        heading,
        body: escapeMarkup(body),
        close_response: 'ok',
    });
    dialog.add_response('ok', 'OK');
    dialog.set_default_response('ok');
    dialog.present(window);
}

function showConfirmDialog(window, {heading, body, confirmLabel}, onConfirm) {
    const dialog = new Adw.AlertDialog({
        heading,
        body: escapeMarkup(body),
        close_response: 'cancel',
    });
    dialog.add_response('cancel', 'Cancel');
    dialog.add_response('confirm', confirmLabel);
    dialog.set_response_appearance('confirm', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.set_default_response('cancel');
    dialog.connect('response', (_dlg, response) => {
        if (response === 'confirm')
            onConfirm();
    });
    dialog.present(window);
}

// ── Preferences window ───────────────────────────────────────────────────────
export default class ClipboardPickerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        try {
            this._prefsWindow = window;
            this._settings = this.getSettings(SETTINGS_SCHEMA);
            this._signalIds = [];
            this._syncingLimit = false;
            this._snapshotWriteTimeout = null;
            this._syncMonitor = null;
            this._syncMonitorSignalId = null;
            this._syncMonitorTimeout = null;
            this._configuredSyncPath = null;
            // Point the storage layer at the sync file (if configured)
            // so every load/update below targets the active store.
            configureStoreSettings(this._settings);

            window.set_default_size(580, -1);

            const page = new Adw.PreferencesPage({
                title: 'Clipboard Picker',
                icon_name: 'edit-paste-symbolic',
            });
            window.add(page);

            this._buildBehaviorGroup(page);
            this._buildFavoritesGroup(page);
            this._buildStorageGroup(page);
            this._buildSyncGroup(page);
            this._connectSnapshotWriter();
            this._setupSyncFileMonitor();
            this._buildCleanupPage(window);

            this._rebuildFavoritesList();
            this._refreshCounts();
            this._refreshExpiredCount();

            window.connect('close-request', () => {
                // Flush a pending debounced snapshot write first:
                // discarding it would let the stale snapshot in the
                // sync file roll the setting back at the next startup.
                this._flushSnapshotWrite();
                this._disconnectSyncFileMonitor();
                for (const id of this._signalIds ?? [])
                    this._settings?.disconnect(id);
                this._signalIds = [];
                configureStoreSettings(null);
            });
        } catch (e) {
            console.error(`[clipboard-picker prefs] failed to build: ${e.message}`);
            this._buildErrorPage(window, e);
        }
    }

    _buildErrorPage(window, error) {
        const page = new Adw.PreferencesPage({
            title: 'Clipboard Picker',
            icon_name: 'edit-paste-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: 'Something went wrong',
            description: 'Preferences could not finish loading; your data was not changed.',
        });
        page.add(group);
        const row = new Adw.ActionRow({
            title: 'Clipboard Picker preferences failed to build',
            subtitle: escapeMarkup(error?.message ?? String(error)),
            subtitle_lines: 0,
        });
        group.add(row);
    }

    _buildBehaviorGroup(page) {
        const settings = this._settings;
        const group = new Adw.PreferencesGroup({
            title: 'Behavior',
            description: 'Turning history off stops recording and deletes ' +
                'the stored history immediately. Favorites are always kept.',
        });
        page.add(group);

        const enableHistoryRow = new Adw.SwitchRow({
            title: 'Record Clipboard History',
            subtitle: 'Save copied text so it can be picked again later',
            subtitle_lines: 0,
        });
        settings.bind('enable-history', enableHistoryRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        group.add(enableHistoryRow);

        this._signalIds.push(settings.connect('changed::enable-history', () => {
            // Snapshot restore (extension applying): not a user
            // toggle — wiping here would delete the just-restored
            // sync-file history. The switch row still updates via bind.
            if (this._isApplyingSyncSnapshot())
                return;
            if (!settings.get_boolean('enable-history')) {
                try {
                    updateStoreFile(store => {
                        wipeHistory(store);
                        return true;
                    });
                } catch (e) {
                    console.error(`[clipboard-picker prefs] history wipe failed: ${e.message}`);
                }
                this._refreshCounts();
            }
        }));

        const showPanelIconRow = new Adw.SwitchRow({
            title: 'Show Panel Icon',
            subtitle: 'Show the clipboard icon in the top bar; clicking it opens the picker',
            subtitle_lines: 0,
        });
        settings.bind('show-panel-icon', showPanelIconRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        group.add(showPanelIconRow);

        // History limit spin row (pattern from hosts-ads-blocker prefs).
        const limitRow = new Adw.ActionRow({
            title: 'History Limit',
            subtitle: 'Maximum number of history entries kept (10–500)',
        });
        const limitSpin = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 500,
                step_increment: 1,
                page_increment: 10,
                value: settings.get_int('history-limit'),
            }),
            valign: Gtk.Align.CENTER,
        });
        limitSpin.connect('value-changed', () => {
            if (this._syncingLimit)
                return;
            const value = limitSpin.get_value_as_int();
            if (value !== settings.get_int('history-limit'))
                settings.set_int('history-limit', value);
        });
        limitRow.add_suffix(limitSpin);
        group.add(limitRow);
        this._signalIds.push(settings.connect('changed::history-limit', () => {
            this._syncingLimit = true;
            limitSpin.set_value(settings.get_int('history-limit'));
            this._syncingLimit = false;
        }));

        // Shortcut row: display + reset. Rebinding is done with gsettings
        // (see subtitle); there is no capture widget in v1.
        const shortcutRow = new Adw.ActionRow({
            title: 'Open Picker Shortcut',
            subtitle_lines: 0,
        });
        const refreshShortcut = () => {
            const pretty = formatAccelerators(settings.get_strv('open-picker'));
            shortcutRow.subtitle = escapeMarkup(
                `${pretty}\nRebind with: gsettings set ${SETTINGS_SCHEMA} ` +
                `open-picker "['<Super>v']"`);
        };
        refreshShortcut();
        this._signalIds.push(
            settings.connect('changed::open-picker', refreshShortcut));

        const resetShortcutBtn = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Reset to Super+V',
        });
        resetShortcutBtn.connect('clicked', () => {
            settings.set_strv('open-picker', [DEFAULT_SHORTCUT]);
        });
        shortcutRow.add_suffix(resetShortcutBtn);
        group.add(shortcutRow);
    }

    _buildFavoritesGroup(page) {
        const group = new Adw.PreferencesGroup({
            title: 'Favorites',
            description: 'Pinned snippets available at the top of the picker. ' +
                'You can also pin from the picker with Ctrl+P.',
        });
        page.add(group);

        this._favoritesListBox = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.NONE,
            css_classes: ['boxed-list'],
            margin_top: 4,
        });
        group.add(this._favoritesListBox);

        const addRow = new Adw.ActionRow({
            title: 'Add Favorite',
            subtitle: 'Type or paste a snippet to pin',
            activatable: true,
        });
        addRow.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        addRow.connect('activated', () => {
            this._showFavoriteEditor(null);
        });
        group.add(addRow);
    }

    // Dedicated second page: when recorded history is cleaned up
    // automatically — on every startup (login/reboot/Shell restart) and/or
    // by age (entries older than N hours or days).
    _buildCleanupPage(window) {
        const settings = this._settings;
        const page = new Adw.PreferencesPage({
            title: 'History Cleanup',
            icon_name: 'view-refresh-symbolic',
        });
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: 'Automatic Cleanup',
            description: 'Choose when recorded history is deleted on its ' +
                'own. Favorites are never deleted by automatic cleanup. ' +
                'To delete everything right now, use “Clear History” on ' +
                'the Clipboard Picker page.',
        });
        page.add(group);

        const clearOnStartupRow = new Adw.SwitchRow({
            title: 'Clear History on Startup',
            subtitle: 'Delete all history each time GNOME Shell starts — ' +
                'after a reboot, after logging back in, or after a Shell ' +
                'restart. Takes effect at the next start (turning this on ' +
                'does not delete anything immediately). Favorites are kept.',
            subtitle_lines: 0,
        });
        settings.bind('clear-history-on-startup', clearOnStartupRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        group.add(clearOnStartupRow);

        // Max-age row: amount spin button + Hours/Days unit dropdown.
        // 0 means “Never” (age cleanup off). Stored as hours.
        this._maxAgeSyncing = false;
        this._maxAgeRow = new Adw.ActionRow({
            title: 'Delete Entries Older Than',
            subtitle_lines: 0,
        });
        group.add(this._maxAgeRow);

        this._maxAgeSpin = new Gtk.SpinButton({
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Age limit; 0 disables age-based cleanup',
        });
        this._maxAgeSpin.get_adjustment().set_lower(0);
        this._maxAgeSpin.get_adjustment().set_page_increment(1);
        this._maxAgeSpin.get_adjustment().set_step_increment(1);
        this._maxAgeRow.add_suffix(this._maxAgeSpin);

        const unitModel = new Gtk.StringList();
        unitModel.append('Hours');
        unitModel.append('Days');
        this._maxAgeUnit = new Gtk.DropDown({
            model: unitModel,
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Unit for the age limit',
        });
        this._maxAgeRow.add_suffix(this._maxAgeUnit);

        this._maxAgeSpin.connect('value-changed', () => {
            if (this._maxAgeSyncing)
                return;
            const hours = this._spinValueToHours();
            if (hours !== settings.get_int('history-max-age-hours'))
                settings.set_int('history-max-age-hours', hours);
        });
        this._maxAgeUnit.connect('notify::selected', () => {
            if (this._maxAgeSyncing)
                return;
            this._maxAgeUnitTouched = true;
            // Switching unit only re-displays the current limit in the
            // new unit (rounded); the stored value changes when the
            // amount is edited.
            this._syncMaxAgeControls();
        });
        this._signalIds.push(
            settings.connect('changed::history-max-age-hours', () => {
                this._syncMaxAgeControls();
                this._refreshExpiredCount();
            }));
        this._syncMaxAgeControls();

        this._expiredRow = new Adw.ActionRow({
            title: 'Entries Past the Age Limit',
            subtitle: '…',
            subtitle_lines: 0,
        });
        group.add(this._expiredRow);

        const cleanNowBtn = new Gtk.Button({
            label: 'Clean Old Entries Now',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        cleanNowBtn.connect('clicked', () => this._cleanExpiredNow());
        const cleanNowRow = new Adw.ActionRow({
            title: 'Clean Old Entries Now',
            subtitle: 'Apply the age limit immediately, instead of waiting ' +
                'for the next automatic check',
            subtitle_lines: 0,
        });
        cleanNowRow.add_suffix(cleanNowBtn);
        group.add(cleanNowRow);
    }

    _maxAgeUnitIsDays() {
        return (this._maxAgeUnit?.selected ?? 0) === 1;
    }

    _spinValueToHours() {
        const amount = this._maxAgeSpin.get_value_as_int();
        const hours = this._maxAgeUnitIsDays()
            ? amount * HOURS_PER_DAY
            : amount;
        return clampHistoryMaxAgeHours(hours);
    }

    _syncMaxAgeControls() {
        if (!this._maxAgeSpin || !this._maxAgeUnit)
            return;
        const settings = this._settings;
        const hours = clampHistoryMaxAgeHours(
            settings.get_int('history-max-age-hours'));
        const inDays = hours >= HOURS_PER_DAY && hours % HOURS_PER_DAY === 0;

        this._maxAgeSyncing = true;
        try {
            // Until the user picks a unit themselves, infer it from the
            // stored value (whole days display as Days); afterwards keep
            // the user's choice while editing.
            if (!this._maxAgeUnitTouched)
                this._maxAgeUnit.set_selected(inDays ? 1 : 0);
            const days = this._maxAgeUnitIsDays();
            const adjustment = this._maxAgeSpin.get_adjustment();
            adjustment.set_upper(days
                ? MAX_HISTORY_MAX_AGE_HOURS / HOURS_PER_DAY
                : MAX_HISTORY_MAX_AGE_HOURS);
            const shown = days ? Math.round(hours / HOURS_PER_DAY) : hours;
            this._maxAgeSpin.set_value(shown);
        } finally {
            this._maxAgeSyncing = false;
        }

        const text = describeHistoryMaxAge(hours);
        this._maxAgeRow.subtitle = hours === 0
            ? escapeMarkup('Never — entries are kept until the history ' +
                'limit evicts them or you clear history manually. ' +
                'Set an amount above 0 to enable.')
            : escapeMarkup(`Older than ${text} — checked every few ` +
                'minutes and whenever the picker opens.');
    }

    _refreshExpiredCount() {
        if (!this._expiredRow)
            return;
        const hours = clampHistoryMaxAgeHours(
            this._settings.get_int('history-max-age-hours'));
        if (hours === 0) {
            this._expiredRow.subtitle =
                'Age cleanup is off, so no entries expire.';
            return;
        }
        try {
            const state = loadStoreFile();
            const count = countExpiredHistory(state,
                {maxAgeHours: hours, now: Date.now()});
            const entryLabel = count === 1 ? 'entry' : 'entries';
            this._expiredRow.subtitle = count === 0
                ? `No entries older than ${describeHistoryMaxAge(hours)}.`
                : `${count} ${entryLabel} older than ` +
                    `${describeHistoryMaxAge(hours)} will be deleted at the ` +
                    'next automatic check (or now, below).';
        } catch (e) {
            this._expiredRow.subtitle = escapeMarkup(
                `Could not read the store: ${e.message}`);
        }
    }

    _cleanExpiredNow() {
        const hours = clampHistoryMaxAgeHours(
            this._settings.get_int('history-max-age-hours'));
        if (hours === 0) {
            showErrorDialog(this._windowForDialogs(),
                'Age cleanup is off',
                'Set “Delete Entries Older Than” to an amount above 0 ' +
                'first — or use “Clear History” on the Clipboard Picker ' +
                'page to delete all history now.');
            return;
        }
        let count = 0;
        try {
            count = countExpiredHistory(loadStoreFile(),
                {maxAgeHours: hours, now: Date.now()});
        } catch (e) {
            console.error(`[clipboard-picker prefs] expired count failed: ${e.message}`);
        }
        if (count === 0) {
            showErrorDialog(this._windowForDialogs(),
                'Nothing to clean',
                `No history entries are older than ${describeHistoryMaxAge(hours)}.`);
            return;
        }
        showConfirmDialog(this._windowForDialogs(), {
            heading: 'Clean old entries now?',
            body: `${count} entr${count === 1 ? 'y' : 'ies'} older than ` +
                `${describeHistoryMaxAge(hours)} will be deleted. Favorites are kept.`,
            confirmLabel: 'Clean Old Entries',
        }, () => {
            try {
                updateStoreFile(store => {
                    const removed = pruneExpiredHistory(store,
                        {maxAgeHours: hours, now: Date.now()});
                    return removed > 0 ? removed : false;
                });
            } catch (e) {
                console.error(`[clipboard-picker prefs] manual cleanup failed: ${e.message}`);
            }
            this._refreshExpiredCount();
            this._refreshCounts();
        });
    }

    // ── Sync file (Data group) ───────────────────────────────────────────
    // One JSON file holding favorites, history, and a settings
    // snapshot, handy for backups and sync (a folder selection uses
    // clipboard.json inside it). The path itself stays in the
    // `sync-file-path` GSettings key (the bootstrap pointer); switching
    // to an existing file applies after
    // an extension restart (pending handshake, see storage.js), while
    // creating a new file seeds it from the built-in store immediately.

    _buildSyncGroup(page) {
        const settings = this._settings;
        const group = new Adw.PreferencesGroup({
            title: 'Data',
            description: escapeMarkup(
                'Store favorites, history and settings in a single ' +
                'file — handy for backups and sync. After a reinstall, ' +
                'set the same path again to restore everything. ' +
                'Selecting a folder uses clipboard.json inside it.'),
        });
        page.add(group);

        const row = new Adw.ActionRow({
            title: 'Data File',
            subtitle_lines: 0,
        });
        group.add(row);
        this._syncFileRow = row;

        const entry = new Gtk.Entry({
            text: getConfiguredSyncPath(),
            width_chars: 30,
            placeholder_text: 'No file — built-in storage',
            tooltip_text: 'Path to the JSON sync file, or a folder ' +
                'containing clipboard.json',
        });
        row.add_suffix(entry);
        this._syncEntry = entry;

        const chooseButton = new Gtk.MenuButton({
            icon_name: 'folder-open-symbolic',
            tooltip_text: 'Choose Folder or File…',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        row.add_suffix(chooseButton);

        const choosePopover = new Gtk.Popover();
        const chooseBox = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 2,
            margin_top: 6,
            margin_bottom: 6,
            margin_start: 6,
            margin_end: 6,
        });
        const chooseFolderButton = new Gtk.Button({
            label: 'Choose Folder…',
            tooltip_text: 'Use clipboard.json in the selected folder',
            css_classes: ['flat'],
        });
        const chooseFileButton = new Gtk.Button({
            label: 'Choose Existing File…',
            tooltip_text: 'Pick a sync file to restore from',
            css_classes: ['flat'],
        });
        chooseBox.append(chooseFolderButton);
        chooseBox.append(chooseFileButton);
        choosePopover.set_child(chooseBox);
        chooseButton.set_popover(choosePopover);

        const applyButton = new Gtk.Button({
            label: 'Set',
            tooltip_text: 'Use this sync file',
            valign: Gtk.Align.CENTER,
            sensitive: false,
            css_classes: ['flat'],
        });
        row.add_suffix(applyButton);
        this._syncApplyButton = applyButton;

        const clearButton = new Gtk.Button({
            label: 'Clear',
            tooltip_text: 'Stop using the sync file',
            valign: Gtk.Align.CENTER,
            visible: getConfiguredSyncPath() !== '',
            css_classes: ['flat'],
        });
        row.add_suffix(clearButton);
        this._syncClearButton = clearButton;

        const entryPathChosen = path => {
            const resolved = resolveSyncFilePath(path);
            entry.set_text(resolved);
            applyButton.sensitive = resolved !== getConfiguredSyncPath();
        };
        chooseFolderButton.connect('clicked', () => {
            choosePopover.popdown();
            const dialog = new Gtk.FileDialog({
                title: 'Choose Folder',
                accept_label: 'Select',
            });
            dialog.select_folder(this._windowForDialogs(), null,
                (_dlg, result) => {
                    try {
                        const folder = dialog.select_folder_finish(result);
                        if (folder.get_path())
                            entryPathChosen(folder.get_path());
                    } catch {
                        // Chooser cancelled or failed; keep the entry.
                    }
                });
        });
        chooseFileButton.connect('clicked', () => {
            choosePopover.popdown();
            const dialog = new Gtk.FileDialog({
                title: 'Choose Sync File',
                accept_label: 'Select',
            });
            dialog.open(this._windowForDialogs(), null, (_dlg, result) => {
                try {
                    const file = dialog.open_finish(result);
                    if (file.get_path())
                        entryPathChosen(file.get_path());
                } catch {
                    // Chooser cancelled or failed; keep the entry.
                }
            });
        });

        entry.connect('changed', () => {
            // Cheap per-keystroke resolution: one stat for the typed
            // path, configured path from the _refreshSyncRow cache.
            const text = entry.get_text().trim();
            const isDirectory = text.endsWith('/') ||
                GLib.file_test(text, GLib.FileTest.IS_DIR);
            const resolved = resolveSyncPath(text, isDirectory,
                GLib.get_home_dir());
            applyButton.sensitive = resolved !==
                (this._configuredSyncPath ?? getConfiguredSyncPath());
        });
        entry.connect('activate', () => this._applySyncPath(entry.get_text()));
        applyButton.connect('clicked', () => this._applySyncPath(entry.get_text()));
        clearButton.connect('clicked', () => this._applySyncPath(''));

        this._signalIds.push(settings.connect('changed::sync-file-path', () => {
            this._refreshSyncRow();
            this._refreshStorageDescription();
            this._setupSyncFileMonitor();
            // The active store may have changed: counts/favorites lists
            // read through loadStoreFile() follow it automatically.
            this._rebuildFavoritesList();
            this._refreshCounts();
        }));

        this._refreshSyncRow();
    }

    _refreshSyncRow() {
        if (!this._syncFileRow)
            return;
        const syncPath = getConfiguredSyncPath();
        this._configuredSyncPath = syncPath;
        if (syncPath !== '' && isSyncFileBlocked()) {
            this._syncFileRow.subtitle = escapeMarkup(
                'The sync file is unreadable — using built-in storage. ' +
                'Fix or replace the file; it is picked up automatically ' +
                'once it parses again.');
        } else if (syncPath !== '' && isSyncSwitchPending()) {
            this._syncFileRow.subtitle = escapeMarkup(
                'Switch pending — still using built-in storage until ' +
                'GNOME Shell/the extension restarts to apply this ' +
                'sync file.');
        } else if (syncPath !== '') {
            this._syncFileRow.subtitle = escapeMarkup(
                'All favorites, history and settings are stored in ' +
                'this file.');
        } else {
            this._syncFileRow.subtitle = escapeMarkup(
                'Not using a sync file — data is kept in the built-in ' +
                'store.');
        }
        this._syncClearButton.visible = syncPath !== '';
        if (!this._syncEntry.has_focus)
            this._syncEntry.set_text(syncPath);
        this._syncApplyButton.sensitive =
            resolveSyncFilePath(this._syncEntry.get_text()) !== syncPath;
    }

    _applySyncPath(entered) {
        const settings = this._settings;
        const target = resolveSyncFilePath(entered);
        if (target === getConfiguredSyncPath())
            return;

        if (!target) {
            showConfirmDialog(this._windowForDialogs(), {
                heading: 'Stop Using the Sync File?',
                body: 'Favorites, history and settings will be stored ' +
                    'in the built-in location again. The sync file ' +
                    'itself is left untouched, and changes made from ' +
                    'now on will not be written to it.',
                confirmLabel: 'Use Built-in Store',
            }, () => {
                // Path first, then clear pending: clearing pending
                // first would briefly make a still-configured pending
                // restore file the active (writable) target.
                settings.set_string('sync-file-path', '');
                settings.set_boolean('sync-file-switch-pending', false);
                this._refreshSyncRow();
            });
            return;
        }

        const probe = probeSyncFile(target);
        if (probe.exists && !probe.valid) {
            showErrorDialog(this._windowForDialogs(),
                'Cannot Use This File',
                `“${target}” is not a valid Clipboard Picker sync ` +
                `file (${probe.error || 'invalid format'}). ` +
                'Nothing was changed.');
            return;
        }

        if (probe.exists) {
            showConfirmDialog(this._windowForDialogs(), {
                heading: 'Use This Sync File?',
                body: `${probe.favoriteCount} favorite(s) and ` +
                    `${probe.historyCount} history entr${probe.historyCount === 1 ? 'y' : 'ies'} ` +
                    `are stored in “${target}”. Using it replaces the ` +
                    'favorites, history and settings currently loaded ' +
                    '(their copies in the old location are kept). ' +
                    'GNOME Shell/the extension must restart to apply.',
                confirmLabel: 'Use Sync File',
            }, () => {
                // Re-probe at confirm time: the file may have been
                // created/corrupted/replaced since the dialog opened.
                const reprobe = probeSyncFile(target);
                if (!reprobe.exists || !reprobe.valid) {
                    showErrorDialog(this._windowForDialogs(),
                        'Cannot Use This File',
                        `“${target}” is no longer a valid Clipboard ` +
                        `Picker sync file (${reprobe.error || 'missing'}). ` +
                        'Nothing was changed.');
                    return;
                }
                // Set the handshake before the path: while pending,
                // storage falls back to the built-in store, so the
                // still-running extension cannot overwrite the restore
                // source. Cleared by the extension at startup.
                settings.set_boolean('sync-file-switch-pending', true);
                settings.set_string('sync-file-path', target);
                this._refreshSyncRow();
            });
            return;
        }

        showConfirmDialog(this._windowForDialogs(), {
            heading: 'Create Sync File?',
            body: `“${target}” does not exist yet. It will be created ` +
                'with your current favorites, history and settings.',
            confirmLabel: 'Create',
        }, () => {
            // Re-probe at confirm time: never overwrite a file that
            // appeared since the dialog opened.
            const reprobe = probeSyncFile(target);
            if (reprobe.exists) {
                showErrorDialog(this._windowForDialogs(),
                    'Cannot Create Sync File',
                    `“${target}” now exists. Nothing was changed; ` +
                    'use Apply to switch to it instead.');
                return;
            }
            try {
                // Seed from the ACTIVE store (sync file A when in sync
                // mode, built-in while pending/blocked), not always
                // the built-in store — A-only data must not strand.
                saveStoreFileAt(target, loadStoreFile(),
                    collectStoreSettingsSnapshot(settings));
            } catch (e) {
                console.error(`[clipboard-picker prefs] sync file create failed: ${e.message}`);
                showErrorDialog(this._windowForDialogs(),
                    'Could Not Create Sync File',
                    `Could not create “${target}”: ${e.message}`);
                return;
            }
            // Path first, then clear pending (see clear flow above).
            settings.set_string('sync-file-path', target);
            settings.set_boolean('sync-file-switch-pending', false);
            this._refreshSyncRow();
        });
    }

    _isApplyingSyncSnapshot() {
        try {
            return !!this._settings?.get_boolean(SNAPSHOT_APPLYING_KEY);
        } catch {
            return false;
        }
    }

    // Persist settings changes into the sync file's snapshot section
    // (debounced). The running extension does the same; both writers
    // go through storage's locked snapshot-only writer and collect
    // from the same GSettings, so they converge. No-op outside sync
    // mode and while a snapshot is being applied.
    _connectSnapshotWriter() {
        for (const key of SETTINGS_SNAPSHOT_KEYS) {
            this._signalIds.push(this._settings.connect(`changed::${key}`, () => {
                if (this._isApplyingSyncSnapshot())
                    return;
                if (this._snapshotWriteTimeout)
                    GLib.source_remove(this._snapshotWriteTimeout);
                this._snapshotWriteTimeout = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT, 500, () => {
                        this._snapshotWriteTimeout = null;
                        this._flushSnapshotWrite();
                        return GLib.SOURCE_REMOVE;
                    });
            }));
        }
    }

    _flushSnapshotWrite() {
        if (this._snapshotWriteTimeout) {
            GLib.source_remove(this._snapshotWriteTimeout);
            this._snapshotWriteTimeout = null;
        }
        if (!this._settings || this._isApplyingSyncSnapshot())
            return;
        try {
            writeSettingsSnapshotToSyncFile();
        } catch (e) {
            console.error(`[clipboard-picker prefs] sync settings write failed: ${e.message}`);
        }
    }

    _setupSyncFileMonitor() {
        this._disconnectSyncFileMonitor();
        const syncPath = getConfiguredSyncPath();
        if (!syncPath)
            return;
        try {
            this._syncMonitor = Gio.File.new_for_path(syncPath)
                .monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._syncMonitorSignalId = this._syncMonitor.connect(
                'changed', () => this._onSyncFileChanged());
        } catch (e) {
            console.error(`[clipboard-picker prefs] sync file monitor failed: ${e.message}`);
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
                // Monitor may already be gone on close.
            }
        }
        this._syncMonitorSignalId = null;
        this._syncMonitor = null;
    }

    _onSyncFileChanged() {
        if (this._syncMonitorTimeout)
            GLib.source_remove(this._syncMonitorTimeout);
        this._syncMonitorTimeout = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 500, () => {
                this._syncMonitorTimeout = null;
                if (!this._settings)
                    return GLib.SOURCE_REMOVE;
                try {
                    const unblocked = retryBlockedSyncFile();
                    this._refreshSyncRow();
                    this._refreshStorageDescription();
                    this._refreshCounts();
                    if (unblocked) {
                        // Active store switched back to the sync file.
                        this._rebuildFavoritesList();
                    }
                } catch (e) {
                    console.error(`[clipboard-picker prefs] sync file change handling failed: ${e.message}`);
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    _refreshStorageDescription() {
        if (!this._storageGroup)
            return;
        const warning = 'Anyone who can read the file as your user can ' +
            'read it — disable history if you copy secrets.';
        if (isSyncFileBlocked()) {
            this._storageGroup.description = escapeMarkup(
                `The configured sync file is unreadable, so the built-in ` +
                `store at ${getStorePath()} is used instead (the sync ` +
                `file is left untouched). ${warning}`);
        } else if (isSyncFileMode()) {
            this._storageGroup.description = escapeMarkup(
                `Stored as plain text JSON in the sync file at ` +
                `${getActiveStorePath()} (permissions 0600 where ` +
                `supported). ${warning} Editing it while the extension ` +
                'is running is not recommended — changes are overwritten ' +
                'by the next recorded copy.');
        } else {
            this._storageGroup.description = escapeMarkup(
                `Stored as plain text JSON at ${getStorePath()} ` +
                `(permissions 0600). ${warning}`);
        }
    }

    _buildStorageGroup(page) {
        const group = new Adw.PreferencesGroup({
            title: 'Storage',
            description: escapeMarkup(
                `Stored as plain text JSON at ${getStorePath()} ` +
                '(permissions 0600). Anyone who can read your home ' +
                'directory as your user can read it — disable history ' +
                'if you copy secrets.'),
        });
        this._storageGroup = group;
        page.add(group);
        this._refreshStorageDescription();

        this._countsRow = new Adw.ActionRow({
            title: 'Stored Entries',
            subtitle: '…',
            subtitle_lines: 0,
        });
        group.add(this._countsRow);

        const clearHistoryBtn = new Gtk.Button({
            label: 'Clear History',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        clearHistoryBtn.connect('clicked', () => {
            showConfirmDialog(this._windowForDialogs(), {
                heading: 'Clear history?',
                body: 'All recorded clipboard history will be deleted. Favorites are kept.',
                confirmLabel: 'Clear History',
            }, () => {
                try {
                    updateStoreFile(store => {
                        wipeHistory(store);
                        return true;
                    });
                } catch (e) {
                    console.error(`[clipboard-picker prefs] clear history failed: ${e.message}`);
                }
                this._refreshCounts();
            });
        });
        const clearHistoryRow = new Adw.ActionRow({
            title: 'Clear History',
            subtitle: 'Delete all recorded history (favorites are kept)',
            subtitle_lines: 0,
        });
        clearHistoryRow.add_suffix(clearHistoryBtn);
        group.add(clearHistoryRow);

        const clearFavoritesBtn = new Gtk.Button({
            label: 'Clear Favorites',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        clearFavoritesBtn.connect('clicked', () => {
            showConfirmDialog(this._windowForDialogs(), {
                heading: 'Clear favorites?',
                body: 'All pinned favorites will be deleted. History is kept.',
                confirmLabel: 'Clear Favorites',
            }, () => {
                try {
                    updateStoreFile(store => {
                        wipeFavorites(store);
                        return true;
                    });
                } catch (e) {
                    console.error(`[clipboard-picker prefs] clear favorites failed: ${e.message}`);
                }
                this._rebuildFavoritesList();
                this._refreshCounts();
            });
        });
        const clearFavoritesRow = new Adw.ActionRow({
            title: 'Clear Favorites',
            subtitle: 'Delete all pinned favorites (history is kept)',
            subtitle_lines: 0,
        });
        clearFavoritesRow.add_suffix(clearFavoritesBtn);
        group.add(clearFavoritesRow);
    }

    _windowForDialogs() {
        // fillPreferencesWindow's window is only reachable via dialog
        // parents captured at click time; rows keep a reference below.
        return this._prefsWindow ?? null;
    }

    _refreshCounts() {
        if (!this._countsRow)
            return;
        try {
            const state = loadStoreFile();
            this._countsRow.subtitle =
                `${state.favorites.length} favorite(s), ` +
                `${state.history.length} history entr${state.history.length === 1 ? 'y' : 'ies'}`;
        } catch (e) {
            this._countsRow.subtitle = escapeMarkup(
                `Could not read the store: ${e.message}`);
        }
    }

    _rebuildFavoritesList() {
        if (!this._favoritesListBox)
            return;

        let child = this._favoritesListBox.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._favoritesListBox.remove(child);
            child = next;
        }

        let state;
        try {
            state = loadStoreFile();
        } catch (e) {
            console.error(`[clipboard-picker prefs] favorites reload failed: ${e.message}`);
            state = {favorites: []};
        }

        if (state.favorites.length === 0) {
            const emptyRow = new Adw.ActionRow({
                title: 'No favorites yet',
                subtitle: 'Pin a copied item from the picker (Ctrl+P) or add one below.',
                subtitle_lines: 0,
            });
            this._favoritesListBox.append(emptyRow);
            return;
        }

        state.favorites.forEach((entry, index) => {
            const row = new Adw.ActionRow({
                title: escapeMarkup(entryTitle(entry)),
                subtitle: escapeMarkup(
                    entrySnippet(entry.text, {maxChars: 140})),
                subtitle_lines: 0,
            });

            if (index > 0) {
                const upBtn = new Gtk.Button({
                    icon_name: 'go-up-symbolic',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    tooltip_text: 'Move Up',
                });
                upBtn.connect('clicked', () => {
                    this._mutateFavorites(store =>
                        moveFavorite(store, entry.id, -1));
                });
                row.add_suffix(upBtn);
            }

            if (index < state.favorites.length - 1) {
                const downBtn = new Gtk.Button({
                    icon_name: 'go-down-symbolic',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    tooltip_text: 'Move Down',
                });
                downBtn.connect('clicked', () => {
                    this._mutateFavorites(store =>
                        moveFavorite(store, entry.id, 1));
                });
                row.add_suffix(downBtn);
            }

            const editBtn = new Gtk.Button({
                icon_name: 'document-edit-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
                tooltip_text: 'Edit',
            });
            editBtn.connect('clicked', () => {
                this._showFavoriteEditor(entry);
            });
            row.add_suffix(editBtn);

            const deleteBtn = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                valign: Gtk.Align.CENTER,
                css_classes: ['destructive-action'],
                tooltip_text: 'Delete',
            });
            deleteBtn.connect('clicked', () => {
                showConfirmDialog(this._windowForDialogs(), {
                    heading: 'Delete this favorite?',
                    body: entryTitle(entry),
                    confirmLabel: 'Delete',
                }, () => {
                    this._mutateFavorites(store =>
                        removeEntry(store, 'favorites', entry.id));
                });
            });
            row.add_suffix(deleteBtn);

            this._favoritesListBox.append(row);
        });
    }

    _mutateFavorites(mutator) {
        try {
            updateStoreFile(store => mutator(store) || false);
        } catch (e) {
            console.error(`[clipboard-picker prefs] favorites update failed: ${e.message}`);
        }
        this._rebuildFavoritesList();
        this._refreshCounts();
    }

    _showFavoriteEditor(existingEntry) {
        const window = this._windowForDialogs();
        const isEdit = !!existingEntry;
        const dialog = new Adw.AlertDialog({
            heading: isEdit ? 'Edit Favorite' : 'Add Favorite',
            body: isEdit
                ? 'Edit the label and text of this favorite.'
                : 'Enter the text to pin as a favorite, with an optional label.',
            close_response: 'cancel',
        });
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response(isEdit ? 'save' : 'add', isEdit ? 'Save' : 'Add');
        dialog.set_response_appearance(
            isEdit ? 'save' : 'add', Adw.ResponseAppearance.SUGGESTED);
        dialog.set_default_response(isEdit ? 'save' : 'add');

        const box = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 12,
            margin_start: 12,
            margin_end: 12,
            margin_top: 12,
            margin_bottom: 12,
        });
        dialog.set_extra_child(box);

        const labelEntry = new Gtk.Entry({
            placeholder_text: 'Label (optional)',
            text: existingEntry?.label ?? '',
        });
        box.append(labelEntry);

        const scrolled = new Gtk.ScrolledWindow({
            min_content_height: 140,
            propagate_natural_height: true,
        });
        box.append(scrolled);

        const textView = new Gtk.TextView({
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 6,
            bottom_margin: 6,
            left_margin: 6,
            right_margin: 6,
        });
        if (existingEntry)
            textView.get_buffer().set_text(existingEntry.text, -1);
        scrolled.set_child(textView);

        dialog.connect('response', (_dlg, response) => {
            if (response !== 'save' && response !== 'add')
                return;

            const text = getTextViewText(textView);
            const label = labelEntry.get_text().trim();

            if (text.trim() === '') {
                showErrorDialog(window, 'Favorite text is empty',
                    'Enter some text for this favorite first.');
                return;
            }
            if (textByteLength(text) > MAX_ITEM_BYTES) {
                showErrorDialog(window, 'Favorite is too large',
                    `Favorites are limited to ${Math.round(MAX_ITEM_BYTES / 1024)} KB of text.`);
                return;
            }

            let saved = false;
            try {
                const {result} = updateStoreFile(store => {
                    if (existingEntry) {
                        saved = updateFavorite(store, existingEntry.id,
                            {text, label});
                    } else {
                        saved = pinByText(store, text, {label}).pinned;
                    }
                    return saved;
                });
                saved = result !== false && saved;
            } catch (e) {
                console.error(`[clipboard-picker prefs] favorite save failed: ${e.message}`);
                saved = false;
            }

            if (!saved) {
                showErrorDialog(window, 'Could not save favorite',
                    'This text is already a favorite, or could not be written to the store file.');
                return;
            }

            this._rebuildFavoritesList();
            this._refreshCounts();
        });

        dialog.present(window);
    }
}
