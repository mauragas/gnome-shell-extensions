import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    computeAnchoredPanelPosition,
    computeCursorPanelPosition,
    entrySnippet,
    entryTitle,
    favoritesFirst,
    isFavorite,
    searchEntries,
} from '../lib/clipboard-store.js';

// Modal clipboard picker overlay, modeled on the monitor-layout-switcher's
// switcher (extensions/monitor-layout-switcher/extension.js):
// full-stage backdrop, panel next to the cursor (centered fallback when
// the pointer position is unavailable), Main.pushModal grab, key focus on
// the search entry, and full cleanup on close/destroy.
//
// Callbacks supplied by the extension (all state mutations happen there;
// callbacks return the fresh store state when they have one):
//   onPick(entry, tab)
//   onTogglePin(entry, tab) -> state | void
//   onDelete(entry, tab)    -> state | void
//   onClearHistory()          -> state | void
//   onOpenPreferences()       (gear button / Ctrl+,)
//   onClose(tab)

const PANEL_WIDTH = 600;
const PANEL_MARGIN = 40;
const LIST_HEIGHT = 320;
const CURSOR_OFFSET = 16;
const PANEL_ANCHOR_OFFSET = 8;
const EDGE_MARGIN = 12;
const HINT_TEXT = '↑↓ navigate • Enter select • Tab Favorites/History • ' +
    'Ctrl+P pin • Del delete • Ctrl+, settings • Esc close';
const CONFIRM_DELETE_TEXT = 'Delete this favorite? Press Del again to confirm.';
const CONFIRM_CLEAR_HISTORY_TEXT = 'Clear all history? Click “Confirm Clear” ' +
    'again to confirm. Esc cancels.';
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

function getPointerCoords() {
    // Read the pointer position when the shell exposes it.
    try {
        const pointer = global.get_pointer?.();
        if (Array.isArray(pointer) && pointer.length >= 2 &&
            Number.isFinite(pointer[0]) && Number.isFinite(pointer[1]))
            return {x: pointer[0], y: pointer[1]};
    } catch {
        // Fall back to centered placement when pointer lookup is unavailable.
    }
    return null;
}

function getMonitorContainingPoint(x, y) {
    for (const monitor of Main.layoutManager.monitors ?? []) {
        if (x >= monitor.x && x < monitor.x + monitor.width &&
            y >= monitor.y && y < monitor.y + monitor.height)
            return monitor;
    }
    return null;
}

export class ClipboardPicker {
    _overlay = null;
    _modalGrab = null;
    _entry = null;
    _listBox = null;
    _scrollView = null;
    _hintLabel = null;
    _favoriteTabBtn = null;
    _historyTabBtn = null;
    _clearHistoryBtn = null;
    _state = null;
    _tab = 'history';
    _selectedIndex = -1;
    _confirmDeleteId = null;
    _confirmClearHistory = false;
    _closed = true;

    constructor(callbacks) {
        this._callbacks = callbacks;
    }

    get isOpen() {
        return !this._closed && this._overlay !== null;
    }

    show({state, historyEnabled, initialTab, placement = 'cursor', anchor = null}) {
        if (this.isOpen)
            return true;
        if (!state) {
            console.error('[clipboard-picker] picker shown without state');
            return false;
        }

        this._closed = false;
        // Placement modes: 'cursor' (next to pointer, centered fallback),
        // 'panel' (centered under the panel icon anchor), 'centered'
        // (panel requested but no usable anchor).
        let placementMode = 'cursor';
        if (placement === 'panel')
            placementMode = anchor ? 'panel' : 'centered';
        this._placementMode = placementMode;
        this._anchor = anchor;
        this._placementPointer = null;
        this._placementMonitor = null;
        this._state = state;
        this._historyEnabled = historyEnabled !== false;
        let tab = 'history';
        if (!this._historyEnabled)
            tab = 'favorites';
        else if (initialTab === 'favorites' || initialTab === 'history')
            tab = initialTab;
        this._tab = tab;
        this._selectedIndex = -1;
        this._confirmDeleteId = null;
        this._confirmClearHistory = false;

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
            // Position after the first render, when the panel height is
            // measurable with rows and theme applied, so clamping to the
            // monitor bounds uses the real size.
            this._positionPanel();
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
        if (this._tab === 'history' && !this._historyEnabled) {
            this._tab = 'favorites';
            this._confirmClearHistory = false;
        }
        if (!this._state?.history?.length)
            this._confirmClearHistory = false;
        if (selectedId) {
            const index = this._visibleEntries()
                .findIndex(entry => entry.id === selectedId);
            if (index >= 0)
                this._selectedIndex = index;
        }
        this._render();
    }

    _positionPanel() {
        if (!this._panel || this._placementMode === 'centered')
            return;

        let panelHeight = LIST_HEIGHT + 200;
        try {
            const [, naturalHeight] =
                this._panel.get_preferred_height(this._panelWidth);
            if (naturalHeight > 0)
                panelHeight = naturalHeight;
        } catch {
            // Keep the estimate; clamping remains conservative.
        }

        let pos = null;
        if (this._placementMode === 'panel' && this._anchor) {
            pos = computeAnchoredPanelPosition({
                anchorCenterX: this._anchor.centerX,
                anchorBottomY: this._anchor.bottomY,
                monitor: this._placementMonitor ?? getPrimaryMonitorRect(),
                panelWidth: this._panelWidth,
                panelHeight,
                offset: PANEL_ANCHOR_OFFSET,
                edge: EDGE_MARGIN,
            });
        } else if (this._placementPointer) {
            pos = computeCursorPanelPosition({
                pointer: this._placementPointer,
                monitor: this._placementMonitor ?? getPrimaryMonitorRect(),
                panelWidth: this._panelWidth,
                panelHeight,
                offset: CURSOR_OFFSET,
                edge: EDGE_MARGIN,
            });
        }
        if (pos)
            this._panel.set_position(pos.x, pos.y);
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
        this._panel = null;
        this._panelWidth = 0;
        this._placementMode = null;
        this._placementPointer = null;
        this._placementMonitor = null;
        this._anchor = null;
        this._entry = null;
        this._listBox = null;
        this._scrollView = null;
        this._hintLabel = null;
        this._favoriteTabBtn = null;
        this._historyTabBtn = null;
        this._clearHistoryBtn = null;
        this._state = null;
        this._selectedIndex = -1;
        this._confirmDeleteId = null;
        this._confirmClearHistory = false;
    }

    _visibleEntries() {
        const list = this._tab === 'favorites'
            ? this._state.favorites
            : this._state.history;
        const matches = searchEntries(list, this._entry?.get_text() ?? '');
        // In History, surface favorites above the rest (recency order is
        // kept within each group).
        return this._tab === 'history'
            ? favoritesFirst(matches, this._state.favorites)
            : matches;
    }

    _makeSingleLineLabel(text, styleClass) {
        const label = new St.Label({
            text,
            style_class: styleClass,
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        // Keep rows to one line: ellipsize at the end instead of wrapping
        // (wrapping inflates row height and can clip text at the edges).
        try {
            label.set_property('ellipsize', Pango.EllipsizeMode.END);
        } catch {
            // Ellipsize property unavailable on this Shell version; the
            // JS-side truncation in entryTitle/entrySnippet still applies.
        }
        try {
            label.set_property('line-wrap', false);
        } catch {
            // See above.
        }
        return label;
    }

    _resolveBuildPlacement(stageWidth) {
        // Resolve placement: panel-icon anchor, live pointer, or centered
        // fallback. Positioning itself is deferred to _positionPanel()
        // after the first render (see show()).
        const pointer = this._placementMode === 'cursor'
            ? getPointerCoords()
            : null;
        let monitor = getPrimaryMonitorRect();
        if (this._placementMode === 'panel' && this._anchor) {
            monitor = getMonitorContainingPoint(
                this._anchor.centerX, this._anchor.bottomY) ?? monitor;
        } else if (pointer) {
            monitor = getMonitorContainingPoint(pointer.x, pointer.y) ??
                monitor;
        }
        this._placementPointer = pointer;
        this._placementMonitor = monitor;

        const panelWidth = Math.max(
            280, Math.min(PANEL_WIDTH, stageWidth - PANEL_MARGIN));
        this._panelWidth = panelWidth;
        // Keep the whole panel on screen on short displays: shrink the
        // list viewport before it would push the panel past the bottom.
        const listHeight = Math.max(
            120, Math.min(LIST_HEIGHT, monitor.height - 240));

        return {
            monitor,
            panelWidth,
            listHeight,
            useDirectPlacement: this._placementMode === 'panel' ||
                pointer !== null,
        };
    }

    _buildHeaderRow(panel) {
        const header = new St.BoxLayout({
            style_class: 'cp-header',
            x_expand: true,
        });
        panel.add_child(header);

        const title = new St.Label({
            text: 'Clipboard Picker',
            style_class: 'cp-title',
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        header.add_child(title);

        // Gear button: closes the picker and opens Preferences (same
        // action as Ctrl+, and as "Preferences…" in the panel menu).
        const settingsBtn = new St.Button({
            style_class: 'cp-row-btn cp-settings-btn',
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: 'preferences-system-symbolic',
                icon_size: 16,
            }),
        });
        try {
            settingsBtn.set_tooltip_text?.('Settings');
        } catch {
            // Tooltip API unavailable on this Shell version; the gear
            // icon and the Ctrl+, hint still communicate the action.
        }
        settingsBtn.connect('button-press-event', () => {
            this._openPreferences();
            return Clutter.EVENT_STOP;
        });
        header.add_child(settingsBtn);
    }

    _buildSearchEntry(panel) {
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
            this._confirmClearHistory = false;
            this._render();
        };
        try {
            textActor.connect('text-changed', onTextChanged);
        } catch (e) {
            try {
                entry.connect('text-changed', onTextChanged);
            } catch (error_) {
                console.error('[clipboard-picker] could not connect ' +
                    `text-changed: ${error_.message}`);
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
        return entry;
    }


    _buildTabsRow(panel) {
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

            // Clear-history button at the right end of the tabs row,
            // after the History tab. Visibility/label are refreshed in
            // _renderTabs(): shown only on the History tab while
            // history is non-empty. Destructive, so it uses a two-step
            // inline confirm (see _clearHistory()).
            this._clearHistoryBtn = new St.Button({
                style_class: 'cp-clear-history-btn',
                label: 'Clear History',
                can_focus: false,
                y_align: Clutter.ActorAlign.CENTER,
            });
            try {
                this._clearHistoryBtn.set_tooltip_text?.(
                    'Delete all clipboard history (favorites are kept)');
            } catch {
                // Tooltip API unavailable; the label is self-explanatory.
            }
            this._clearHistoryBtn.connect('clicked', () => {
                this._clearHistory();
            });
            tabsBox.add_child(this._clearHistoryBtn);
        }
    }

    _build() {
        const stageWidth = global.stage.width;
        const stageHeight = global.stage.height;
        const {monitor, panelWidth, listHeight, useDirectPlacement} =
            this._resolveBuildPlacement(stageWidth);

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

        // Direct placement (cursor or panel anchor) positions the panel
        // explicitly in _positionPanel(); otherwise use the centered
        // BinLayout placement.
        let monitorBin = null;
        if (!useDirectPlacement) {
            monitorBin = new St.Widget({
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
                layout_manager: new Clutter.BinLayout(),
            });
            overlay.add_child(monitorBin);
        }

        const panel = new St.BoxLayout({
            vertical: true,
            style_class: 'cp-panel',
            width: panelWidth,
            ...(useDirectPlacement
                ? {}
                : {
                      x_align: Clutter.ActorAlign.CENTER,
                      y_align: Clutter.ActorAlign.CENTER,
                  }),
        });
        this._panel = panel;
        if (monitorBin)
            monitorBin.add_child(panel);
        else
            overlay.add_child(panel);

        this._buildHeaderRow(panel);

        const entry = this._buildSearchEntry(panel);

        this._buildTabsRow(panel);

        this._scrollView = new St.ScrollView({
            style_class: 'cp-list-scroll',
            overlay_scrollbars: true,
            height: listHeight,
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
        this._confirmClearHistory = false;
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

    _openPreferences() {
        if (this._closed)
            return;
        this.close();
        try {
            this._callbacks.onOpenPreferences?.();
        } catch (e) {
            console.error(`[clipboard-picker] onOpenPreferences failed: ${e.message}`);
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
        this._confirmClearHistory = false;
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
                this._confirmClearHistory = false;
                this._render();
                return;
            }
        }

        this._confirmDeleteId = null;
        this._confirmClearHistory = false;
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

    _clearHistory() {
        if (this._closed || this._tab !== 'history' ||
            !this._historyEnabled || !this._state?.history?.length)
            return;

        // Destructive bulk action: first click arms the inline confirm
        // (button turns into "Confirm Clear" and the hint explains);
        // a second click wipes history. Favorites are always kept.
        // Esc, tab switch, typing, or moving the selection disarms it.
        if (!this._confirmClearHistory) {
            this._confirmClearHistory = true;
            this._confirmDeleteId = null;
            this._render();
            this._entry?.grab_key_focus();
            return;
        }

        this._confirmClearHistory = false;
        let alreadyRefreshed = false;
        try {
            const state = this._callbacks.onClearHistory?.();
            if (state) {
                // The extension's onClearHistory already called
                // refreshState(state) with this same object, which
                // assigned this._state and rendered it; skip the
                // picker-side assign/render to avoid rendering twice.
                alreadyRefreshed = state === this._state;
                if (!alreadyRefreshed)
                    this._state = state;
            }
        } catch (e) {
            console.error(`[clipboard-picker] clear history failed: ${e.message}`);
        }
        this._selectedIndex = -1;
        if (!alreadyRefreshed)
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
        this._confirmClearHistory = false;
        this._render();
    }

    _handleEscapeKey() {
        if (this._confirmClearHistory) {
            this._confirmClearHistory = false;
            this._render();
        } else if (this._confirmDeleteId) {
            this._confirmDeleteId = null;
            this._render();
        } else {
            this.close();
        }
        return Clutter.EVENT_STOP;
    }

    _handleDeleteKey(ctrl) {
        const query = this._entry?.get_text() ?? '';
        // Plain Delete edits the search text unless the search is
        // empty; Ctrl+Delete always deletes the selected entry.
        if (!ctrl && query !== '')
            return Clutter.EVENT_PROPAGATE;
        this._deleteEntry();
        return Clutter.EVENT_STOP;
    }

    _handleTabKey() {
        if (this._historyTabBtn)
            this._switchTab(this._tab === 'favorites' ? 'history' : 'favorites');
        return Clutter.EVENT_STOP;
    }

    _onKeyPressEvent(event) {
        if (this._closed)
            return Clutter.EVENT_PROPAGATE;

        const keysym = event.get_key_symbol();
        const modifiers = event.get_state() ?? 0;
        const ctrl = (modifiers & Clutter.ModifierType.CONTROL_MASK) !== 0;

        if (keysym === Clutter.KEY_Escape)
            return this._handleEscapeKey();
        if (keysym === Clutter.KEY_Tab ||
            keysym === Clutter.KEY_ISO_Left_Tab)
            return this._handleTabKey();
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
        if (ctrl && keysym === Clutter.KEY_comma) {
            this._openPreferences();
            return Clutter.EVENT_STOP;
        }
        if (keysym === Clutter.KEY_Delete)
            return this._handleDeleteKey(ctrl);

        return Clutter.EVENT_PROPAGATE;
    }

    _renderTabs() {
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
        if (this._clearHistoryBtn) {
            const hasHistory = (this._state.history?.length ?? 0) > 0;
            this._clearHistoryBtn.visible =
                this._tab === 'history' && this._historyEnabled && hasHistory;
            this._clearHistoryBtn.label = this._confirmClearHistory
                ? 'Confirm Clear'
                : 'Clear History';
            this._clearHistoryBtn.style_class = this._confirmClearHistory
                ? 'cp-clear-history-btn cp-clear-history-confirm'
                : 'cp-clear-history-btn';
        }
    }

    _renderHint() {
        if (!this._hintLabel)
            return;

        if (this._confirmClearHistory)
            this._hintLabel.text = CONFIRM_CLEAR_HISTORY_TEXT;
        else if (this._confirmDeleteId)
            this._hintLabel.text = CONFIRM_DELETE_TEXT;
        else
            this._hintLabel.text = HINT_TEXT;
    }

    _clearListRows() {
        let child = this._listBox.get_first_child();
        while (child) {
            const next = child.get_next_sibling();
            this._listBox.remove_child(child);
            // Rows and the empty-list label are freshly built on every
            // render (see _renderEntries/_renderEmptyList) and never
            // reused, so destroy the detached actor and its handlers
            // instead of leaving it for GC finalization.
            child.destroy();
            child = next;
        }
    }

    _emptyListText() {
        const query = this._entry?.get_text().trim() ?? '';
        if (query !== '')
            return `No matches for “${query}”.`;
        if (this._tab === 'favorites')
            return EMPTY_FAVORITES_TEXT;
        if (!this._historyEnabled)
            return HISTORY_DISABLED_TEXT;
        return EMPTY_HISTORY_TEXT;
    }

    _renderEmptyList() {
        this._listBox.add_child(new St.Label({
            text: this._emptyListText(),
            style_class: 'cp-empty',
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        }));
    }

    _scrollSelectedRowIntoView(selectedRow) {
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

    _renderEntries(entries) {
        if (this._selectedIndex < 0)
            this._selectedIndex = 0;

        let selectedRow = null;
        entries.forEach((entry, index) => {
            const row = this._buildRow(entry, index);
            this._listBox.add_child(row);
            if (index === this._selectedIndex)
                selectedRow = row;
        });

        if (selectedRow)
            this._scrollSelectedRowIntoView(selectedRow);
    }

    _render() {
        if (this._closed || !this._listBox || !this._state)
            return;

        this._renderTabs();
        this._renderHint();
        this._clearListRows();

        const entries = this._visibleEntries();
        if (this._selectedIndex >= entries.length)
            this._selectedIndex = entries.length - 1;

        if (entries.length === 0) {
            this._renderEmptyList();
            return;
        }

        this._renderEntries(entries);
    }

    _buildRow(entry, index) {
        const isSelected = index === this._selectedIndex;
        const isConfirming = this._tab === 'favorites' &&
            this._confirmDeleteId === entry.id;
        const favorite = isFavorite(this._state, entry.text);

        // The row itself is the horizontal box: the text box expands to
        // fill the row (pushing the fixed-size action buttons to the
        // right edge), and everything is vertically centered. A nested
        // inner box inside a plain St.Widget does not reliably fill the
        // row width, which left the buttons hugging the text.
        const row = new St.BoxLayout({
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
            this._confirmDeleteId = null;
            this._confirmClearHistory = false;
            this._render();
            return Clutter.EVENT_PROPAGATE;
        });

        const textBox = new St.BoxLayout({
            vertical: true,
            style_class: 'cp-entry-textbox',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(textBox);

        const titleText = entryTitle(entry);
        const title = this._makeSingleLineLabel(
            titleText, entry.label ? 'cp-entry-label' : 'cp-entry-title');
        textBox.add_child(title);

        const snippet = entrySnippet(entry.text, {maxLines: 1, maxChars: 120});
        if (snippet !== titleText) {
            textBox.add_child(this._makeSingleLineLabel(
                snippet, 'cp-entry-text'));
        }

        const pinBtn = new St.Button({
            style_class: 'cp-row-btn',
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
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
        row.add_child(pinBtn);

        const deleteBtn = new St.Button({
            style_class: 'cp-row-btn cp-row-btn-delete',
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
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
        row.add_child(deleteBtn);

        return row;
    }
}
