import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences}
    from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    BLOCKED_IPS,
    DEFAULT_LEVEL,
    LEVELS,
    isValidBlockedIp,
    isValidLevel,
} from './lib/hosts-status.js';
import {getGeneratedHostsPath} from './shared.js';

const LEVEL_DESCRIPTIONS = {
    essential: 'Firebog ticked lists only. Near-zero false positives.',
    light: 'Adds reliable ad/tracking lists. Rare false positives.',
    normal: 'Adds malware, phishing, and spam lists. Occasional false positives.',
    hard: 'Adds aggressive phishing, IoT/SmartTV trackers, and threat intel.',
    full: 'Adds the very large extended lists. Expect some false positives.',
};

// ── Preferences window ───────────────────────────────────────────────────────
export default class HostsAdsBlockerPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings(
            'org.gnome.shell.extensions.hosts-ads-blocker');

        // Repair out-of-list values (e.g. set by hand via gsettings) so the
        // rows below never display one value while the setting holds
        // another; the extension also validates before running.
        if (!isValidLevel(settings.get_string('level')))
            settings.set_string('level', DEFAULT_LEVEL);
        if (!isValidBlockedIp(settings.get_string('blocked-ip')))
            settings.set_string('blocked-ip', '0.0.0.0');

        window.set_default_size(580, -1);

        const page = new Adw.PreferencesPage({
            title: 'Hosts Ads Blocker',
            icon_name: 'network-offline-symbolic',
        });
        window.add(page);

        // ── Blocklist group ──────────────────────────────────────────────
        const blocklistGroup = new Adw.PreferencesGroup({
            title: 'Blocklists',
            description: 'Levels are cumulative: each level includes all levels below it.',
        });
        page.add(blocklistGroup);

        let syncing = false;

        const levelModel = new Gtk.StringList();
        levelModel.splice(0, 0, LEVELS);

        const levelRow = new Adw.ComboRow({
            title: 'Blocking Level',
            model: levelModel,
            selected: Math.max(0, LEVELS.indexOf(settings.get_string('level'))),
        });
        const syncLevelRow = () => {
            const level = settings.get_string('level');
            syncing = true;
            levelRow.selected = Math.max(0, LEVELS.indexOf(level));
            levelRow.subtitle = LEVEL_DESCRIPTIONS[level] ?? '';
            syncing = false;
        };
        syncLevelRow();
        levelRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const level = LEVELS[levelRow.selected];
            if (level && level !== settings.get_string('level'))
                settings.set_string('level', level);
        });
        blocklistGroup.add(levelRow);

        const ipModel = new Gtk.StringList();
        ipModel.splice(0, 0, BLOCKED_IPS);

        const ipRow = new Adw.ComboRow({
            title: 'Blocked Host Address',
            subtitle: 'Address assigned to every blocked host entry',
            subtitle_lines: 0,
            model: ipModel,
            selected: Math.max(0, BLOCKED_IPS.indexOf(settings.get_string('blocked-ip'))),
        });
        const syncIpRow = () => {
            syncing = true;
            ipRow.selected = Math.max(0,
                BLOCKED_IPS.indexOf(settings.get_string('blocked-ip')));
            syncing = false;
        };
        ipRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const ip = BLOCKED_IPS[ipRow.selected];
            if (ip && ip !== settings.get_string('blocked-ip'))
                settings.set_string('blocked-ip', ip);
        });
        blocklistGroup.add(ipRow);

        const threadsRow = new Adw.ActionRow({
            title: 'Concurrent Downloads',
            subtitle: 'Number of blocklist sources fetched in parallel',
        });
        const threadsButton = new Gtk.SpinButton({
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 64,
                step_increment: 1,
                page_increment: 4,
                value: settings.get_int('threads'),
            }),
            valign: Gtk.Align.CENTER,
        });
        threadsButton.connect('value-changed', () => {
            if (syncing)
                return;
            const value = threadsButton.get_value_as_int();
            if (value !== settings.get_int('threads'))
                settings.set_int('threads', value);
        });
        threadsRow.add_suffix(threadsButton);
        blocklistGroup.add(threadsRow);

        // ── Files group ──────────────────────────────────────────────────
        const filesGroup = new Adw.PreferencesGroup({
            title: 'Files',
            description: 'Applying to /etc/hosts asks for administrator authentication ' +
                'and installs a clearly marked managed block that can be removed again ' +
                'from the panel menu.',
        });
        page.add(filesGroup);

        const generatedRow = new Adw.ActionRow({
            title: 'Generated Blocklist',
            subtitle: getGeneratedHostsPath(),
            subtitle_lines: 0,
        });
        filesGroup.add(generatedRow);

        // Keep rows in sync with external settings changes.
        const levelChangedId = settings.connect('changed::level', syncLevelRow);
        const ipChangedId = settings.connect('changed::blocked-ip', syncIpRow);
        const threadsChangedId = settings.connect('changed::threads', () => {
            syncing = true;
            threadsButton.set_value(settings.get_int('threads'));
            syncing = false;
        });

        window.connect('close-request', () => {
            settings.disconnect(levelChangedId);
            settings.disconnect(ipChangedId);
            settings.disconnect(threadsChangedId);
        });
    }
}
