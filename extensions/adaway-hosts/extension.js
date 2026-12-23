import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {formatCount} from './lib/hosts-status.js';
import {
    getGeneratedHostsPath,
    getGeneratedStatus,
    getSystemHostsApplied,
    runAggregator,
    runApplyScript,
    terminateActiveSubprocesses,
} from './shared.js';

const PANEL_MENU_ALIGNMENT = 0.5;
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.adaway-hosts';

// ── Extension class ──────────────────────────────────────────────────────────
export default class AdawayHostsExtension extends Extension {
    enable() {
        this._settings = this.getSettings(SETTINGS_SCHEMA);
        this._indicator = new PanelMenu.Button(
            PANEL_MENU_ALIGNMENT,
            this.metadata.name,
            false
        );

        const icon = new St.Icon({
            icon_name: 'network-offline-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(icon);
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        this._busy = false;
        this._actionMessage = null;
        this._statusSeq = 0;
        this._generatedStatus = null;
        this._systemHostsApplied = false;

        this._menuOpenSignalId = this._indicator.menu.connect(
            'open-state-changed',
            (_menu, isOpen) => {
                if (!isOpen || !this._indicator)
                    return;

                this._refreshStatus();
                this._buildMenu();
            }
        );

        this._settingsSignalIds = [
            this._settings.connect('changed::level', () => this._buildMenu()),
            this._settings.connect('changed::blocked-ip', () => this._buildMenu()),
            this._settings.connect('changed::threads', () => this._buildMenu()),
        ];

        this._refreshStatus();
    }

    disable() {
        terminateActiveSubprocesses();
        this._statusSeq++;

        for (const id of this._settingsSignalIds ?? [])
            this._settings?.disconnect(id);
        this._settingsSignalIds = [];

        if (this._menuOpenSignalId) {
            this._indicator?.menu?.disconnect(this._menuOpenSignalId);
            this._menuOpenSignalId = null;
        }

        this._settings = null;
        this._indicator?.destroy();
        this._indicator = null;
    }

    // ── Status ───────────────────────────────────────────────────────────────

    async _refreshStatus() {
        const seq = ++this._statusSeq;

        const [generated, applied] = await Promise.all([
            getGeneratedStatus().catch(() => null),
            getSystemHostsApplied().catch(() => false),
        ]);

        if (!this._indicator || seq !== this._statusSeq)
            return;

        this._generatedStatus = generated;
        this._systemHostsApplied = applied;
        this._buildMenu();
    }

    // ── Actions ──────────────────────────────────────────────────────────────

    async _runAction(label, operation) {
        if (this._busy)
            return;

        this._busy = true;
        this._actionMessage = null;
        this._buildMenu();

        try {
            await operation();
            this._actionMessage = label;
        } catch (e) {
            // A failure caused by disable() terminating the subprocess has
            // no live indicator left to report to.
            if (this._indicator) {
                console.error(`[AdAway Hosts] ${e.message}`);
                this._actionMessage = e.message;
            }
        } finally {
            this._busy = false;
            await this._refreshStatus();
        }
    }

    _updateBlocklists() {
        return this._runAction('Blocklists updated', () => runAggregator({
            extensionPath: this.path,
            level: this._settings.get_string('level'),
            ip: this._settings.get_string('blocked-ip'),
            threads: this._settings.get_int('threads'),
            outputPath: getGeneratedHostsPath(),
        }));
    }

    _applyToSystemHosts() {
        return this._runAction('Applied to /etc/hosts', () => runApplyScript({
            extensionPath: this.path,
            action: 'apply',
            generatedPath: getGeneratedHostsPath(),
        }));
    }

    _removeFromSystemHosts() {
        return this._runAction('Removed from /etc/hosts', () => runApplyScript({
            extensionPath: this.path,
            action: 'remove',
        }));
    }

    // ── Menu ─────────────────────────────────────────────────────────────────

    _addStatusRow(menu, label, options = {}) {
        const item = new PopupMenu.PopupMenuItem(label, {reactive: false});
        item.setSensitive(false);
        if (options.styleClass)
            item.add_style_class_name(options.styleClass);
        menu.addMenuItem(item);
        return item;
    }

    _addActionItem(menu, label, sensitive, activate) {
        const item = new PopupMenu.PopupMenuItem(label);
        item.setSensitive(sensitive);
        item.connect('activate', () => activate());
        menu.addMenuItem(item);
        return item;
    }

    _buildMenu() {
        if (!this._indicator)
            return;

        const menu = this._indicator.menu;
        menu.removeAll();

        const generated = this._generatedStatus;
        const configuredLevel = this._settings?.get_string('level') ?? 'normal';

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('AdAway Hosts'));

        if (this._actionMessage)
            this._addStatusRow(menu, this._actionMessage);

        if (generated?.exists) {
            this._addStatusRow(menu,
                `Blocked hosts: ${formatCount(generated.uniqueHosts)}`);
            this._addStatusRow(menu,
                `Level: ${generated.level ?? configuredLevel}`);
            this._addStatusRow(menu,
                `Updated: ${generated.generatedAt ?? 'unknown'}`);
        } else {
            this._addStatusRow(menu, 'Blocklists not generated yet');
            this._addStatusRow(menu, `Level: ${configuredLevel}`);
        }

        this._addStatusRow(menu,
            this._systemHostsApplied ? 'System hosts: Applied' : 'System hosts: Not applied',
            this._systemHostsApplied ? {styleClass: 'adaway-status-applied'} : {});

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._addActionItem(menu,
            this._busy ? 'Updating…' : 'Update Blocklists',
            !this._busy,
            () => this._updateBlocklists());
        this._addActionItem(menu,
            'Apply to /etc/hosts',
            !this._busy && Boolean(generated?.exists),
            () => this._applyToSystemHosts());
        this._addActionItem(menu,
            'Remove from /etc/hosts',
            !this._busy && this._systemHostsApplied,
            () => this._removeFromSystemHosts());

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const prefsItem = new PopupMenu.PopupMenuItem('Preferences…');
        prefsItem.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefsItem);
    }
}
