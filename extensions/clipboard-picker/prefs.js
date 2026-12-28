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
    clampHistoryMaxAgeHours,
    countExpiredHistory,
    describeHistoryMaxAge,
    entrySnippet,
    entryTitle,
    moveFavorite,
    pinByText,
    pruneExpiredHistory,
    removeEntry,
    textByteLength,
    updateFavorite,
    wipeFavorites,
    wipeHistory,
} from './lib/clipboard-store.js';
import {
    getStorePath,
    loadStoreFile,
    updateStoreFile,
} from './storage.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.clipboard-picker';
const DEFAULT_SHORTCUT = '<Super>v';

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

            window.set_default_size(580, -1);

            const page = new Adw.PreferencesPage({
                title: 'Clipboard Picker',
                icon_name: 'edit-paste-symbolic',
            });
            window.add(page);

            this._buildBehaviorGroup(page);
            this._buildFavoritesGroup(page);
            this._buildStorageGroup(page);
            this._buildCleanupPage(window);

            this._rebuildFavoritesList();
            this._refreshCounts();
            this._refreshExpiredCount();

            window.connect('close-request', () => {
                for (const id of this._signalIds ?? [])
                    this._settings?.disconnect(id);
                this._signalIds = [];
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
            this._expiredRow.subtitle = count === 0
                ? `No entries older than ${describeHistoryMaxAge(hours)}.`
                : `${count} entr${count === 1 ? 'y' : 'ies'} older than ` +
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

    _buildStorageGroup(page) {
        const group = new Adw.PreferencesGroup({
            title: 'Storage',
            description: escapeMarkup(
                `Stored as plain text JSON at ${getStorePath()} ` +
                '(permissions 0600). Anyone who can read your home ' +
                'directory as your user can read it — disable history ' +
                'if you copy secrets.'),
        });
        page.add(group);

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
