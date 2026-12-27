import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    entrySnippet,
    entryTitle,
    isFavorite,
    searchEntries,
} from '../lib/clipboard-store.js';

// Modal clipboard picker overlay, modeled on the monitor-layout-switcher's
// switcher (extensions/monitor-layout-switcher/extension.js):
// full-stage backdrop, centered panel, Main.pushModal grab, key focus on
// the search entry, and full cleanup on close/destroy.
//
// Callbacks supplied by the extension (all state mutations happen there;
// callbacks return the fresh store state when they have one):
//   onPick(entry, tab)
//   onTogglePin(entry, tab) -> state | void
//   onDelete(entry, tab)    -> state | void
//   onClose(tab)

const PANEL_WIDTH = 600;
const PANEL_MARGIN = 40;
const LIST_HEIGHT = 360;
const HINT_TEXT = '↑↓ navigate • Enter copy • Tab Favorites/History • ' +
    'Ctrl+P pin • Del delete • Esc close';
const CONFIRM_DELETE_TEXT = 'Delete this favorite? Press Del again to confirm.';
const EMPTY_FAVORITES_TEXT = 'No favorites yet.\n' +
    'Press Ctrl+P on a history item, or add one in Preferences.';
const EMPTY_HISTORY_TEXT = 'No history yet.\n' +
    'Copy some text and it will appear here.';
const HISTORY_DISABLED_TEXT = 'History is off.\n' +
    'Enable it in Preferences to record copied text.';

function getPrimaryMonitorRect() {
    return Main.layoutManager.primaryMonitor ?? {
        x: 0,
        y: 0,
        width: global.stage.width,
        height: global.stage.height,
    };
}

export class ClipboardPicker {
    constructor(callbacks) {
        this._callbacks = callbacks;
        this._overlay = null;
        this._modalGrab = null;
        this._entry = null;
        this._listBox = null;
        this._scrollView = null;
        this._hintLabel = null;
        this._favoriteTabBtn = null;
        this._historyTabBtn = null;
        this._state = null;
        this._tab = 'history';
        this._selectedIndex = -1;
        this._confirmDeleteId = null;
        this._closed = true;
    }

    get isOpen() {
        return !this._closed && this._overlay !== null;
    }

    show({state, historyEnabled, initialTab}) {
        if (this.isOpen)
            return true;
        if (!state) {
            console.error('[clipboard-picker] picker shown without state');
            return false;
        }

        this._closed = false;
        this._state = state;
        this._historyEnabled = historyEnabled !== false;
        this._tab = !this._historyEnabled
            ? 'favorites'
            : (initialTab === 'favorites' || initialTab === 'history'
                ? initialTab
                : 'history');
        this._selectedIndex = -1;
        this._confirmDeleteId = null;

        try {
            this._build();
        } catch (e) {
            console.error(`[clipboard-picker] failed to build picker: ${e.message}`);
            this._destroy();
            return false;
        }

        const modalGrab = Main.pushModal(this._overlay, {
            actionMode: Shell.ActionMode.NORMAL,
        });
        if (modalGrab === null || modalGrab === false) {
            console.error('[clipboard-picker] pushModal failed');
            this._destroy();
            return false;
        }
        this._modalGrab = modalGrab;

        try {
            this._entry?.grab_key_focus();
            this._render();
        } catch (e) {
            console.error(`[clipboard-picker] failed to render picker: ${e.message}`);
            this._destroy();
            return false;
        }
        return true;
    }

    close() {
        if (this._closed)
            return;
        const tab = this._tab;
        this._destroy();
        try {
            this._callbacks.onClose?.(tab);
        } catch (e) {
            console.error(`[clipboard-picker] onClose failed: ${e.message}`);
        }
    }

    destroy() {
        this._destroy();
    }

    refreshState(state) {
        if (!state || this._closed)
            return;
        // Preserve the selected entry by id across the refresh (a newly
        // recorded copy shifts indices in the history list).
        const selectedId = this._state ? this._selectedEntry()?.id : null;
        this._state = state;
        if (this._tab === 'history' && !this._historyEnabled)
            this._tab = 'favorites';
        if (selectedId) {
            const index = this._visibleEntries()
                .findIndex(entry => entry.id === selectedId);
            if (index >= 0)
                this._selectedIndex = index;
        }
        this._render();
    }

    _destroy() {
        this._closed = true;

        const overlay = this._overlay;
        if (this._modalGrab?.dismiss) {
            this._modalGrab.dismiss();
        } else if (this._modalGrab && overlay) {
            try {
                Main.popModal(overlay);
            } catch (e) {
                console.error(`[clipboard-picker] popModal failed: ${e.message}`);
            }
        }
        this._modalGrab = null;

        overlay?.destroy();
        this._overlay = null;
        this._entry = null;
        this._listBox = null;
        this._scrollView = null;
        this._hintLabel = null;
        this._favoriteTabBtn = null;
        this._historyTabBtn = null;
        this._state = null;
        this._selectedIndex = -1;
        this._confirmDeleteId = null;
    }

    _visibleEntries() {
        const list = this._tab === 'favorites'
            ? this._state.favorites
            : this._state.history;
        return searchEntries(list, this._entry?.get_text() ?? '');
    }

    _build() {
        const stageWidth = global.stage.width;
        const stageHeight = global.stage.height;
        const monitor = getPrimaryMonitorRect();
        const panelWidth = Math.max(
            280, Math.min(PANEL_WIDTH, stageWidth - PANEL_MARGIN));

        const overlay = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: stageWidth,
            height: stageHeight,
        });

        const backdrop = new St.Widget({
            style_class: 'cp-backdrop',
            reactive: true,
            x: 0,
            y: 0,
            width: stageWidth,
            height: stageHeight,
        });
        backdrop.connect('button-press-event', () => {
            this.close();
            return Clutter.EVENT_STOP;
        });
        overlay.add_child(backdrop);

        const monitorBin = new St.Widget({
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            layout_manager: new Clutter.BinLayout(),
        });
        overlay.add_child(monitorBin);

        const panel = new St.BoxLayout({
            vertical: true,
            style_class: 'cp-panel',
            width: panelWidth,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        monitorBin.add_child(panel);

        const title = new St.Label({
            text: 'Clipboard Picker',
            style_class: 'cp-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        panel.add_child(title);

        const entry = new St.Entry({
            style_class: 'cp-search',
            hint_text: 'Search clipboard…',
            can_focus: true,
            x_expand: true,
        });
        // 'text-changed'/'activate' live on the inner ClutterText
        // (entry.clutter_text), not on St.Entry itself (verified on
        // GNOME Shell 46). Try the ClutterText first, St.Entry as fallback.
        const textActor = entry.clutter_text ?? entry;
        const onTextChanged = () => {
            if (this._closed)
                return;
            this._selectedIndex = -1;
            this._confirmDeleteId = null;
            this._render();
        };
        try {
            textActor.connect('text-changed', onTextChanged);
        } catch (e) {
            try {
                entry.connect('text-changed', onTextChanged);
            } catch (e2) {
                console.error('[clipboard-picker] could not connect ' +
                    `text-changed: ${e2.message}`);
            }
        }
        try {
            textActor.connect('activate', () => this._pickSelected());
        } catch {
            try {
                entry.connect('activate', () => this._pickSelected());
            } catch {
                // The overlay key-press handler also handles Enter.
            }
        }
        panel.add_child(entry);
        this._entry = entry;

        // Tabs row (History tab hidden entirely when history is disabled).
        const tabsBox = new St.BoxLayout({
            style_class: 'cp-tabs',
            x_expand: true,
        });
        panel.add_child(tabsBox);

        this._favoriteTabBtn = new St.Button({
            style_class: 'cp-tab',
            label: 'Favorites',
            x_expand: true,
            can_focus: false,
        });
        this._favoriteTabBtn.connect('clicked', () => this._switchTab('favorites'));
        tabsBox.add_child(this._favoriteTabBtn);

        if (this._historyEnabled) {
            this._historyTabBtn = new St.Button({
                style_class: 'cp-tab',
                label: 'History',
                x_expand: true,
                can_focus: false,
            });
            this._historyTabBtn.connect('clicked', () => this._switchTab('history'));
            tabsBox.add_child(this._historyTabBtn);
        }

        this._scrollView = new St.ScrollView({
            style_class: 'cp-list-scroll',
            overlay_scrollbars: true,
            height: LIST_HEIGHT,
            x_expand: true,
        });
        this._scrollView.set_policy(St.PolicyType.NEVER, St.PolicyType.AUTOMATIC);
        panel.add_child(this._scrollView);

        this._listBox = new St.BoxLayout({
            vertical: true,
            style_class: 'cp-list',
            x_expand: true,
        });
        this._scrollView.add_child(this._listBox);

        this._hintLabel = new St.Label({
            text: HINT_TEXT,
            style_class: 'cp-hint',
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        panel.add_child(this._hintLabel);

        // Handle keys on the entry itself first (closest to the focused
        // actor), then on the overlay for when focus moved to a row/tab.
        const keyHandler = (_actor, event) =>
            this._onKeyPressEvent(event);
        entry.connect('key-press-event', keyHandler);
        overlay.connect('key-press-event', keyHandler);

        this._overlay = overlay;
        Main.uiGroup.add_child(overlay);
    }

    _switchTab(tab) {
        if (this._closed || tab === this._tab)
            return;
        if (tab === 'history' && !this._historyEnabled)
            return;
        this._tab = tab;
        this._selectedIndex = -1;
        this._confirmDeleteId = null;
        this._render();
        this._entry?.grab_key_focus();
    }

    _selectedEntry() {
        const entries = this._visibleEntries();
        if (this._selectedIndex < 0 || this._selectedIndex >= entries.length)
            return entries[0] ?? null;
        return entries[this._selectedIndex];
    }

    _pickSelected() {
        const entry = this._selectedEntry();
        if (entry)
            this._pick(entry);
    }

    _pick(entry) {
        if (this._closed || !entry)
            return;
        const tab = this._tab;
        this.close();
        try {
            this._callbacks.onPick?.(entry, tab);
        } catch (e) {
            console.error(`[clipboard-picker] onPick failed: ${e.message}`);
        }
    }

    _togglePin(entry = this._selectedEntry()) {
        if (this._closed || !entry)
            return;
        try {
            const state = this._callbacks.onTogglePin?.(entry, this._tab);
            if (state)
                this._state = state;
        } catch (e) {
            console.error(`[clipboard-picker] toggle pin failed: ${e.message}`);
        }
        this._confirmDeleteId = null;
        this._render();
        this._entry?.grab_key_focus();
    }

    _deleteEntry(entry = this._selectedEntry()) {
        if (this._closed || !entry)
            return;

        // Favorites are protected by an inline two-step confirm; history
        // entries are deleted immediately.
        if (this._tab === 'favorites') {
            if (this._confirmDeleteId !== entry.id) {
                this._confirmDeleteId = entry.id;
                this._render();
                return;
            }
        }

        this._confirmDeleteId = null;
        try {
            const state = this._callbacks.onDelete?.(entry, this._tab);
            if (state)
                this._state = state;
        } catch (e) {
            console.error(`[clipboard-picker] delete failed: ${e.message}`);
        }
        this._render();
        this._entry?.grab_key_focus();
    }

    _moveSelection(direction) {
        const entries = this._visibleEntries();
        if (entries.length === 0)
            return;
        if (this._selectedIndex < 0) {
            this._selectedIndex = direction >= 0 ? 0 : entries.length - 1;
        } else {
            this._selectedIndex =
                (this._selectedIndex + direction + entries.length) %
                entries.length;
        }
        this._confirmDeleteId = null;
        this._render();
    }

    _onKeyPressEvent(event) {
        if (this._closed)
            return Clutter.EVENT_PROPAGATE;

        const keysym = event.get_key_symbol();
        const modifiers = event.get_state() ?? 0;
        const ctrl = (modifiers & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (keysym === Clutter.KEY_Escape) {
            if (this._confirmDeleteId) {
                this._confirmDeleteId = null;
                this._render();
            } else {
                this.close();
            }
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Tab ||
            keysym === Clutter.KEY_ISO_Left_Tab) {
            if (this._historyTabBtn)
                this._switchTab(this._tab === 'favorites' ? 'history' : 'favorites');
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Down) {
            this._moveSelection(1);
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Up) {
            this._moveSelection(-1);
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Return ||
            keysym === Clutter.KEY_KP_Enter) {
            this._pickSelected();
            return Clutter.EVENT_STOP;
        }
        if (ctrl && keysym === Clutter.KEY_p) {
            this._togglePin();
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Delete) {
            const query = this._entry?.get_text() ?? '';
            // Plain Delete edits the search text unless the search is
            // empty; Ctrl+Delete always deletes the selected entry.
            if (!ctrl && query !== '')
                return Clutter.EVENT_PROPAGATE;
            this._deleteEntry();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _render() {
        if (this._closed || !this._listBox || !this._state)
            return;

        if (this._favoriteTabBtn) {
            this._favoriteTabBtn.style_class = this._tab === 'favorites'
                ? 'cp-tab cp-tab-active'
                : 'cp-tab';
        }
        if (this._historyTabBtn) {
            this._historyTabBtn.style_class = this._tab === 'history'
                ? 'cp-tab cp-tab-active'
                : 'cp-tab';
        }
        if (this._hintLabel) {
            this._hintLabel.text = this._confirmDeleteId
                ? CONFIRM_DELETE_TEXT
                : HINT_TEXT;
        }

        let child = this._listBox.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._listBox.remove_child(child);
            child = next;
        }

        const entries = this._visibleEntries();
        if (this._selectedIndex >= entries.length)
            this._selectedIndex = entries.length - 1;

        if (entries.length === 0) {
            const query = this._entry?.get_text().trim() ?? '';
            let text;
            if (query !== '')
                text = `No matches for “${query}”.`;
            else if (this._tab === 'favorites')
                text = EMPTY_FAVORITES_TEXT;
            else if (!this._historyEnabled)
                text = HISTORY_DISABLED_TEXT;
            else
                text = EMPTY_HISTORY_TEXT;

            this._listBox.add_child(new St.Label({
                text,
                style_class: 'cp-empty',
                x_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
            }));
            return;
        }

        if (this._selectedIndex < 0)
            this._selectedIndex = 0;

        let selectedRow = null;
        entries.forEach((entry, index) => {
            const row = this._buildRow(entry, index);
            this._listBox.add_child(row);
            if (index === this._selectedIndex)
                selectedRow = row;
        });

        if (selectedRow) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (this._closed || !this._scrollView)
                    return GLib.SOURCE_REMOVE;
                try {
                    const box = selectedRow.get_allocation_box();
                    const adjustment = this._scrollView.get_vadjustment();
                    if (!adjustment)
                        return GLib.SOURCE_REMOVE;
                    if (box.y1 < adjustment.value)
                        adjustment.value = box.y1;
                    else if (box.y2 > adjustment.value + adjustment.page_size)
                        adjustment.value = box.y2 - adjustment.page_size;
                } catch {
                    // Layout not settled yet; scrolling is best-effort.
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _buildRow(entry, index) {
        const isSelected = index === this._selectedIndex;
        const isConfirming = this._tab === 'favorites' &&
            this._confirmDeleteId === entry.id;
        const favorite = isFavorite(this._state, entry.text);

        const row = new St.Widget({
            reactive: true,
            can_focus: false,
            style_class: 'cp-entry' +
                (isSelected ? ' cp-entry-selected' : '') +
                (isConfirming ? ' cp-entry-confirm' : ''),
            x_expand: true,
        });
        row.connect('button-press-event', () => {
            this._selectedIndex = index;
            this._pick(entry);
            return Clutter.EVENT_STOP;
        });
        row.connect('enter-event', () => {
            if (this._closed || this._selectedIndex === index)
                return Clutter.EVENT_PROPAGATE;
            this._selectedIndex = index;
            this._render();
            return Clutter.EVENT_PROPAGATE;
        });

        const rowBox = new St.BoxLayout({
            style_class: 'cp-entry-box',
            x_expand: true,
        });
        row.add_child(rowBox);

        const textBox = new St.BoxLayout({
            vertical: true,
            style_class: 'cp-entry-textbox',
            x_expand: true,
        });
        rowBox.add_child(textBox);

        const titleText = entryTitle(entry);
        const title = new St.Label({
            text: titleText,
            style_class: entry.label ? 'cp-entry-label' : 'cp-entry-title',
            x_expand: true,
        });
        textBox.add_child(title);

        const snippet = entrySnippet(entry.text);
        if (snippet !== titleText) {
            textBox.add_child(new St.Label({
                text: snippet,
                style_class: 'cp-entry-text',
                x_expand: true,
            }));
        }

        const pinBtn = new St.Button({
            style_class: 'cp-row-btn',
            can_focus: false,
            child: new St.Icon({
                icon_name: favorite ? 'starred-symbolic' : 'non-starred-symbolic',
                icon_size: 16,
            }),
        });
        pinBtn.connect('button-press-event', () => {
            this._selectedIndex = index;
            this._togglePin(entry);
            return Clutter.EVENT_STOP;
        });
        rowBox.add_child(pinBtn);

        const deleteBtn = new St.Button({
            style_class: 'cp-row-btn cp-row-btn-delete',
            can_focus: false,
            child: new St.Icon({
                icon_name: 'user-trash-symbolic',
                icon_size: 16,
            }),
        });
        deleteBtn.connect('button-press-event', () => {
            this._selectedIndex = index;
            this._deleteEntry(entry);
            return Clutter.EVENT_STOP;
        });
        rowBox.add_child(deleteBtn);

        return row;
    }
}
