import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {formatStoredDeviceValue} from './device-key.js';
import {removeWpDisableConfig} from './shared.js';

import {ExtensionPreferences}
    from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// ── Preferences window ───────────────────────────────────────────────────────
export default class AudioDevicePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings(
            'org.gnome.shell.extensions.audio-device-switcher');

        window.set_default_size(580, -1);

        const page = new Adw.PreferencesPage({
            title: 'Audio Devices',
            icon_name: 'audio-headphones-symbolic',
        });
        window.add(page);

        // ── Saved Defaults group ─────────────────────────────────────────
        const defaultsGroup = new Adw.PreferencesGroup({
            title: 'Saved Defaults',
            description: 'Select devices from the panel menu to save them here.',
        });
        page.add(defaultsGroup);

        // Output preference
        const sinkName = settings.get_string('default-sink');
        const outputRow = new Adw.ActionRow({
            title: 'Output Device',
            subtitle: formatStoredDeviceValue(sinkName),
            subtitle_lines: 0,
        });
        const clearSinkBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Clear saved output',
        });
        clearSinkBtn.connect('clicked', () => {
            settings.set_string('default-sink', '');
            outputRow.subtitle = '(none)';
        });
        outputRow.add_suffix(clearSinkBtn);
        defaultsGroup.add(outputRow);

        // Input preference
        const sourceName = settings.get_string('default-source');
        const inputRow = new Adw.ActionRow({
            title: 'Input Device',
            subtitle: formatStoredDeviceValue(sourceName),
            subtitle_lines: 0,
        });
        const clearSourceBtn = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Clear saved input',
        });
        clearSourceBtn.connect('clicked', () => {
            settings.set_string('default-source', '');
            inputRow.subtitle = '(none)';
        });
        inputRow.add_suffix(clearSourceBtn);
        defaultsGroup.add(inputRow);

        // Update rows when settings change externally
        const sinkChangedId = settings.connect('changed::default-sink', () => {
            outputRow.subtitle = formatStoredDeviceValue(
                settings.get_string('default-sink'));
            updateStabilizedOutputRow();
        });
        const sourceChangedId = settings.connect('changed::default-source', () => {
            inputRow.subtitle = formatStoredDeviceValue(
                settings.get_string('default-source'));
        });

        // ── Behavior group ───────────────────────────────────────────────
        const behaviorGroup = new Adw.PreferencesGroup({
            title: 'Behavior',
        });
        page.add(behaviorGroup);

        const autoApplyRow = new Adw.SwitchRow({
            title: 'Auto-Apply on Connect',
            subtitle: 'Automatically switch to the saved device when it connects',
        });
        settings.bind('auto-apply', autoApplyRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(autoApplyRow);

        const wpRestartRow = new Adw.SwitchRow({
            title: 'Restart WirePlumber',
            subtitle: 'Restart WirePlumber if the preferred output does not appear (dock HDMI workaround)',
            subtitle_lines: 0,
        });
        settings.bind('wireplumber-restart', wpRestartRow, 'active',
            Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(wpRestartRow);

        const isSavedOutputStabilized = () => {
            const sinkKey = settings.get_string('default-sink');
            return sinkKey
                ? settings.get_strv('stabilized-outputs').includes(sinkKey)
                : false;
        };

        const buildStabilizedOutputSubtitle = () => {
            const sinkKey = settings.get_string('default-sink');
            if (!sinkKey)
                return 'Select and save an output device from the panel menu first.';

            return 'Keep ' + formatStoredDeviceValue(sinkKey) +
                ' active and add extra ALSA headroom for flaky HDMI / DisplayPort ' +
                'monitor audio. Applying the change restarts audio briefly.';
        };

        let syncingStabilizedOutputRow = false;
        const stabilizedOutputToggleRow = new Adw.SwitchRow({
            title: 'Stabilize Saved Output',
            subtitle: buildStabilizedOutputSubtitle(),
            subtitle_lines: 0,
            sensitive: Boolean(settings.get_string('default-sink')),
            active: isSavedOutputStabilized(),
        });
        const updateStabilizedOutputRow = () => {
            syncingStabilizedOutputRow = true;
            stabilizedOutputToggleRow.sensitive = Boolean(settings.get_string('default-sink'));
            stabilizedOutputToggleRow.subtitle = buildStabilizedOutputSubtitle();
            stabilizedOutputToggleRow.active = isSavedOutputStabilized();
            syncingStabilizedOutputRow = false;
        };
        stabilizedOutputToggleRow.connect('notify::active', () => {
            if (syncingStabilizedOutputRow)
                return;

            const sinkKey = settings.get_string('default-sink');
            if (!sinkKey) {
                updateStabilizedOutputRow();
                return;
            }

            const entries = new Set(settings.get_strv('stabilized-outputs'));
            if (stabilizedOutputToggleRow.active)
                entries.add(sinkKey);
            else
                entries.delete(sinkKey);

            settings.set_strv('stabilized-outputs', [...entries]);
        });
        behaviorGroup.add(stabilizedOutputToggleRow);

        // ── Hidden / Disabled Devices group ──────────────────────────────
        const devicesGroup = new Adw.PreferencesGroup({
            title: 'Managed Device Overrides',
            description: 'Use "Manage Devices" in the panel menu to hide devices immediately. ' +
                'Devices marked disabled are staged for the next WirePlumber restart/login ' +
                'to avoid interrupting active playback. Stabilized outputs keep ' +
                'extra headroom and suspend disabled through WirePlumber.',
        });
        page.add(devicesGroup);

        const buildDeviceList = (key) => {
            const values = settings.get_strv(key);
            const names = values.map(formatStoredDeviceValue);
            return names.length > 0 ? names.join(', ') : '(none)';
        };

        const hiddenOutputRow = new Adw.ActionRow({
            title: 'Hidden Outputs',
            subtitle: buildDeviceList('hidden-outputs'),
            subtitle_lines: 0,
        });
        devicesGroup.add(hiddenOutputRow);

        const hiddenInputRow = new Adw.ActionRow({
            title: 'Hidden Inputs',
            subtitle: buildDeviceList('hidden-inputs'),
            subtitle_lines: 0,
        });
        devicesGroup.add(hiddenInputRow);

        const disabledOutputRow = new Adw.ActionRow({
            title: 'Disabled Outputs',
            subtitle: buildDeviceList('disabled-outputs'),
            subtitle_lines: 0,
        });
        devicesGroup.add(disabledOutputRow);

        const disabledInputRow = new Adw.ActionRow({
            title: 'Disabled Inputs',
            subtitle: buildDeviceList('disabled-inputs'),
            subtitle_lines: 0,
        });
        devicesGroup.add(disabledInputRow);

        const stabilizedOutputRow = new Adw.ActionRow({
            title: 'Stabilized Outputs',
            subtitle: buildDeviceList('stabilized-outputs'),
            subtitle_lines: 0,
        });
        devicesGroup.add(stabilizedOutputRow);

        const clearAllBtn = new Gtk.Button({
            label: 'Clear All',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        clearAllBtn.connect('clicked', () => {
            // Remove WP disable config files before clearing the lists
            for (const key of ['disabled-outputs', 'disabled-inputs']) {
                for (const entry of settings.get_strv(key)) {
                    const name = entry.split('|')[0];
                    try {
                        removeWpDisableConfig(name);
                    } catch (e) {
                        console.error(`[ADS] Failed to remove WP config for a disabled device: ${e.message}`);
                    }
                }
            }
            settings.set_strv('hidden-outputs', []);
            settings.set_strv('hidden-inputs', []);
            settings.set_strv('disabled-outputs', []);
            settings.set_strv('disabled-inputs', []);
        });
        const clearRow = new Adw.ActionRow({
            title: 'Re-enable All Devices',
            subtitle: 'Clear all hidden and disabled device lists. Devices removed ' +
                'at the WirePlumber level reappear after the next restart/login.',
            subtitle_lines: 0,
        });
        clearRow.add_suffix(clearAllBtn);
        devicesGroup.add(clearRow);

        // Update rows when settings change
        const hiddenOutId = settings.connect('changed::hidden-outputs', () => {
            hiddenOutputRow.subtitle = buildDeviceList('hidden-outputs');
        });
        const hiddenInId = settings.connect('changed::hidden-inputs', () => {
            hiddenInputRow.subtitle = buildDeviceList('hidden-inputs');
        });
        const disabledOutId = settings.connect('changed::disabled-outputs', () => {
            disabledOutputRow.subtitle = buildDeviceList('disabled-outputs');
        });
        const disabledInId = settings.connect('changed::disabled-inputs', () => {
            disabledInputRow.subtitle = buildDeviceList('disabled-inputs');
        });
        const stabilizedOutputsId = settings.connect('changed::stabilized-outputs', () => {
            stabilizedOutputRow.subtitle = buildDeviceList('stabilized-outputs');
            updateStabilizedOutputRow();
        });

        window.connect('close-request', () => {
            settings.disconnect(sinkChangedId);
            settings.disconnect(sourceChangedId);
            settings.disconnect(hiddenOutId);
            settings.disconnect(hiddenInId);
            settings.disconnect(disabledOutId);
            settings.disconnect(disabledInId);
            settings.disconnect(stabilizedOutputsId);
        });
    }
}
