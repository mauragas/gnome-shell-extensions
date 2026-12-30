import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

import {
    guessLegacyPortLabel,
    isLegacyPortBasedKey,
    legacyNodeToken,
    looksLikeLegacyNodeName,
    makeStableKey,
    parseStoredKey,
} from './device-key.js';
import {
    getAlsaHdmiMonitorMetadata,
    getMonitorTopology,
    getPipeWireAudioNodeMetadata,
    removeWpStabilityConfig,
    restartWirePlumber,
    removeWpDisableConfig,
    writeWpDisableConfig,
    writeWpStabilityConfig,
} from './shared.js';
import {
    createTaggedLogger,
} from './shared-pure.js';
import {
    buildDeviceItemLabel,
    buildRefreshedDeviceMaps,
    getNormalMenuLegendLabel,
    handleDeviceSelection,
} from './selection.js';

const MIXER_CONTROL_STATE_READY = 1;
const DISPLAY_CONFIG_IFACE = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const PANEL_MENU_ALIGNMENT = 0.5;
const DEBUG_LOGS = GLib.getenv('ADS_DEBUG_LOGS') === '1';

// ── Extension class ──────────────────────────────────────────────────────────
export default class AudioDeviceSwitcher extends Extension {
    enable() {
        this._settings = this.getSettings(
            'org.gnome.shell.extensions.audio-device-switcher');
        this._control = getMixerControl();

        this._indicator = new PanelMenu.Button(
            PANEL_MENU_ALIGNMENT,
            this.metadata.name,
            false
        );
        const icon = new St.Icon({
            icon_name: 'audio-headphones-symbolic',
            style_class: 'system-status-icon',
        });
        this._indicator.add_child(icon);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._menuOpenSignalId = this._indicator.menu.connect(
            'open-state-changed',
            (_menu, isOpen) => {
                if (!isOpen || !this._indicator)
                    return;

                this._refreshKnownDevices();
                // Self-heal stale caches: monitor topology is otherwise only
                // refreshed at enable()/MonitorsChanged, so an early-boot
                // miss would otherwise stick for the whole session. The
                // async refreshes schedule a rebuild on completion.
                this._refreshAlsaHdmiMetadata();
                this._refreshMonitorTopology();
                this._refreshPipeWireNodeMetadata();
                this._buildMenu();
            }
        );

        // Track UIDevices (GNOME's high-level device abstraction that
        // handles card profiles and ports properly)
        this._outputDevices = new Map();
        this._inputDevices = new Map();
        this._monitorTopology = new Map();
        this._monitorRefreshSeq = 0;
        this._pipeWireNodeMetadata = new Map();
        this._pipeWireRefreshSeq = 0;
        this._alsaHdmiMetadata = new Map();
        this._lastDeviceCacheSummary = null;
        this._monitorsChangedId = null;
        this._wpRestartTimeout = null;
        this._wpRestoreTimeout = null;
        this._outputRebindTimeout = null;
        this._rebuildTimeout = null;
        this._unlockTimeout = null;
        this._pendingWpRestore = null;
        this._stabilizedOutputKeys = new Set();
        this._screenShieldSignalId = null;
        // Set to true when ADS explicitly restarts WirePlumber so the 5-second
        // check timer can force change_output even when the stream name already
        // matches (ports may not be active after a restart).
        this._wentThroughRestart = false;
        this._restartRestoreTriggered = false;
        this._wpRestartCount = 0;
        this._manageMode = false;
        this._preferredSinkIsBluetooth = false;
        this._logger = createTaggedLogger({
            prefix: 'ADS',
            debugEnabled: DEBUG_LOGS,
            infoSink: message => console.log(message),
            warnSink: message => console.warn(message),
            errorSink: message => console.error(message),
        });

        const c = this._control;

        this._monitorsChangedId = Gio.DBus.session.signal_subscribe(
            DISPLAY_CONFIG_IFACE, DISPLAY_CONFIG_IFACE,
            'MonitorsChanged', DISPLAY_CONFIG_PATH, null,
            Gio.DBusSignalFlags.NONE, () => this._refreshMonitorTopology()
        );
        this._refreshAlsaHdmiMetadata();
        this._refreshMonitorTopology();
        this._refreshPipeWireNodeMetadata();

        // UIDevice signals — track available devices
        this._controlSignalIds = [
            c.connect('state-changed', () => {
                const state = c.get_state();
                this._logDebug(`Mixer state changed: ${state}`);
                if (state !== MIXER_CONTROL_STATE_READY)
                    return;

                this._refreshKnownDevices();
                this._refreshAlsaHdmiMetadata();
                this._refreshMonitorTopology();
                this._refreshPipeWireNodeMetadata();
                this._scheduleWpCheck();
                this._scheduleRebuild();
            }),
            c.connect('output-added', (_c, id) => {
                const dev = c.lookup_output_id(id);
                if (dev)
                    this._outputDevices.set(dev.get_id(), dev);
                this._refreshAlsaHdmiMetadata();
                this._refreshMonitorTopology();
                this._refreshPipeWireNodeMetadata();
                this._scheduleWpCheck();
                this._scheduleRebuild();
            }),
            c.connect('output-removed', (_c, id) => {
                // If the preferred output disappeared (WP crash, HDMI unplug, etc.)
                // mark that a forced re-apply is needed when it comes back, because
                // the card profile/port may not be re-activated automatically.
                const removedDevice = this._outputDevices.get(id);
                const preferred = this._settings.get_string('default-sink');
                if (removedDevice &&
                    this._storedKeyMatchesDevice(preferred, removedDevice, 'output')) {
                    this._wentThroughRestart = true;
                }
                this._outputDevices.delete(id);
                this._refreshAlsaHdmiMetadata();
                this._refreshMonitorTopology();
                this._refreshPipeWireNodeMetadata();
                this._scheduleRebuild();
            }),
            c.connect('input-added', (_c, id) => {
                const dev = c.lookup_input_id(id);
                if (dev)
                    this._inputDevices.set(dev.get_id(), dev);
                this._refreshPipeWireNodeMetadata();
                this._scheduleRebuild();
            }),
            c.connect('input-removed', (_c, id) => {
                this._inputDevices.delete(id);
                this._refreshPipeWireNodeMetadata();
                this._scheduleRebuild();
            }),

            // Active device changed — refresh the menu checkmarks
            c.connect('active-output-update', () => {
                this._scheduleRebuild();
            }),
            c.connect('active-input-update', () => {
                this._scheduleRebuild();
            }),

            // Stream-added: auto-apply when preferred device appears
            c.connect('stream-added', (_c, id) => this._onStreamAdded(id)),
        ];

        // Seed after connecting output-added/input-added so streamless
        // devices announced by those signals are merged, not clobbered.
        if (c.get_state() === MIXER_CONTROL_STATE_READY)
            this._refreshKnownDevices();

        // React to settings changes from prefs
        this._settingsSignalIds = [
            this._settings.connect('changed::default-sink', () => this._scheduleRebuild()),
            this._settings.connect('changed::default-source', () => this._scheduleRebuild()),
            this._settings.connect('changed::hidden-outputs', () => this._scheduleRebuild()),
            this._settings.connect('changed::hidden-inputs', () => this._scheduleRebuild()),
            this._settings.connect('changed::disabled-outputs', () => this._scheduleRebuild()),
            this._settings.connect('changed::disabled-inputs', () => this._scheduleRebuild()),
            this._settings.connect('changed::stabilized-outputs', () =>
                this._syncStabilizedOutputs({reason: 'preference toggle'})),
        ];

        // Re-apply preferred audio after screen unlock (monitor audio sink
        // disappears on lock and reappears on unlock, causing a race between
        // stream-added and output-added that makes _onStreamAdded miss the switch)
        if (Main.screenShield) {
            this._screenShieldSignalId = Main.screenShield.connect(
                'notify::active',
                () => {
                    if (!Main.screenShield.active)
                        this._onScreenUnlocked();
                });
        }

        // Deferred startup: apply saved defaults after mixer settles
        this._startupTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500,
            () => {
                this._startupTimeout = null;
                // If an unlock restore was also scheduled (screen-shield fired
                // at the same time as enable() on login), cancel it — startup
                // applies devices once to avoid a double change_output that
                // disrupts already-playing media applications.
                if (this._unlockTimeout) {
                    GLib.source_remove(this._unlockTimeout);
                    this._unlockTimeout = null;
                }
                // On some logins PipeWire, ALSA ELD, and monitor topology
                // data settle a little later than the initial enable() pass.
                // Refresh once more so monitor labels can pick up their real
                // names instead of only generic HDMI / DisplayPort descriptions.
                this._refreshAlsaHdmiMetadata();
                this._refreshMonitorTopology();
                this._refreshPipeWireNodeMetadata();
                this._applyOnStartup();
                this._buildMenu();
                return GLib.SOURCE_REMOVE;
            });
    }

    disable() {
        // Tolerate partially-initialized state if enable() failed midway.
        for (const id of this._controlSignalIds ?? [])
            this._control?.disconnect(id);
        this._controlSignalIds = [];

        for (const id of this._settingsSignalIds ?? [])
            this._settings?.disconnect(id);
        this._settingsSignalIds = [];

        if (this._startupTimeout) {
            GLib.source_remove(this._startupTimeout);
            this._startupTimeout = null;
        }
        if (this._rebuildTimeout) {
            GLib.source_remove(this._rebuildTimeout);
            this._rebuildTimeout = null;
        }
        if (this._wpRestartTimeout) {
            GLib.source_remove(this._wpRestartTimeout);
            this._wpRestartTimeout = null;
        }
        if (this._wpRestoreTimeout) {
            GLib.source_remove(this._wpRestoreTimeout);
            this._wpRestoreTimeout = null;
        }
        if (this._outputRebindTimeout) {
            GLib.source_remove(this._outputRebindTimeout);
            this._outputRebindTimeout = null;
        }
        if (this._unlockTimeout) {
            GLib.source_remove(this._unlockTimeout);
            this._unlockTimeout = null;
        }
        if (this._screenShieldSignalId) {
            Main.screenShield?.disconnect(this._screenShieldSignalId);
            this._screenShieldSignalId = null;
        }
        if (this._menuOpenSignalId) {
            this._indicator?.menu?.disconnect(this._menuOpenSignalId);
            this._menuOpenSignalId = null;
        }
        if (this._monitorsChangedId != null) {
            Gio.DBus.session.signal_unsubscribe(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }

        this._outputDevices?.clear();
        this._inputDevices?.clear();
        this._monitorRefreshSeq = (this._monitorRefreshSeq ?? 0) + 1;
        this._monitorTopology?.clear();
        this._pipeWireRefreshSeq = (this._pipeWireRefreshSeq ?? 0) + 1;
        this._pipeWireNodeMetadata?.clear();
        this._alsaHdmiMetadata?.clear();
        this._lastDeviceCacheSummary = null;
        this._pendingWpRestore = null;
        this._stabilizedOutputKeys = new Set();
        this._wentThroughRestart = false;
        this._restartRestoreTriggered = false;
        this._wpRestartCount = 0;
        this._manageMode = false;
        this._preferredSinkIsBluetooth = false;
        this._logger = null;
        this._settings = null;
        this._control = null;
        this._indicator?.destroy();
        this._indicator = null;
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    _logDebug(message) {
        this._logger?.debug(message);
    }

    /** Find the UIDevice for a given stored device identifier. */
    _findOutputDevice(deviceKey) {
        for (const [, dev] of this._outputDevices) {
            if (this._storedKeyMatchesDevice(deviceKey, dev, 'output'))
                return dev;
        }
        return null;
    }

    _findInputDevice(deviceKey) {
        for (const [, dev] of this._inputDevices) {
            if (this._storedKeyMatchesDevice(deviceKey, dev, 'input'))
                return dev;
        }
        return null;
    }

    _refreshKnownDevices() {
        if (this._control?.get_state() !== MIXER_CONTROL_STATE_READY)
            return false;

        // Merge instead of replacing: streamless UIDevices announced via
        // output-added/input-added (e.g. a Bluetooth card's inactive
        // A2DP "Headset" output while HFP "Handsfree" is active) have no
        // sink/source stream and must survive a refresh.
        const {outputDevices, inputDevices} = buildRefreshedDeviceMaps({
            control: this._control,
            outputDevices: this._outputDevices,
            inputDevices: this._inputDevices,
        });

        this._outputDevices = outputDevices;
        this._inputDevices = inputDevices;

        this._logDeviceCacheSummary(outputDevices.size, inputDevices.size);
        return true;
    }

    _logDeviceCacheSummary(outputCount, inputCount) {
        const summary = `${outputCount}:${inputCount}`;
        if (this._lastDeviceCacheSummary === summary)
            return;

        this._lastDeviceCacheSummary = summary;
        this._logDebug(`Refreshed device cache: ${outputCount} outputs, ` +
            `${inputCount} inputs`);
    }

    _refreshMonitorTopology() {
        const refreshSeq = ++this._monitorRefreshSeq;

        getMonitorTopology()
            .then(topology => {
                if (!this._indicator || refreshSeq !== this._monitorRefreshSeq)
                    return;

                this._monitorTopology = topology;
                const activeOutputs = [...topology.values()]
                    .filter(monitor => monitor.active && !monitor.isBuiltin)
                    .map(monitor => `${monitor.model} (${monitor.connector})`)
                    .join(', ');
                this._logDebug(`Refreshed monitor topology: ${activeOutputs || 'none'}`);
                this._scheduleRebuild();
            })
            .catch(e =>
                console.error(`[ADS] Failed to refresh monitor topology: ${e.message}`));
    }

    _refreshAlsaHdmiMetadata() {
        try {
            this._alsaHdmiMetadata = getAlsaHdmiMonitorMetadata();
        } catch (e) {
            console.error(`[ADS] Failed to refresh ALSA HDMI metadata: ${e.message}`);
            return;
        }

        this._scheduleRebuild();
    }

    _refreshPipeWireNodeMetadata() {
        const refreshSeq = ++this._pipeWireRefreshSeq;

        getPipeWireAudioNodeMetadata()
            .then(metadata => {
                if (!this._indicator || refreshSeq !== this._pipeWireRefreshSeq)
                    return;

                this._pipeWireNodeMetadata = metadata;
                // Lazy, label-only refresh: opening the menu (or any other
                // metadata poll) must never restart WirePlumber just
                // because a node.nick/description changed — a WP restart
                // drops Bluetooth A2DP/HFP and interrupts playback.
                // allowRestart: false still writes updated WP config
                // files, which take effect on the next natural WP start;
                // an explicit prefs toggle still restarts immediately.
                this._syncStabilizedOutputs({
                    reason: 'PipeWire metadata refresh',
                    allowRestart: false,
                });
                this._scheduleRebuild();
            })
            .catch(e =>
                console.error(`[ADS] Failed to refresh PipeWire node metadata: ${e.message}`));
    }

    _streamForDevice(dev) {
        if (!dev)
            return null;
        const streamId = dev.get_stream_id();
        if (streamId === -1)
            return null;
        return this._control.lookup_stream_id(streamId);
    }

    _deviceLabel(dev, direction) {
        const desc = dev.get_description?.()?.trim() ?? '';
        if (desc)
            return desc;

        const stream = this._streamForDevice(dev);
        const streamDescription = stream?.get_description()?.trim() ?? '';
        if (streamDescription)
            return streamDescription;

        const origin = dev.get_origin?.()?.trim() ?? '';
        if (origin)
            return origin;

        return `${direction}:${dev.get_id()}`;
    }

    _normalizeIdentityLabel(value) {
        return value?.trim().toLowerCase().replaceAll(/\s+/g, ' ') ?? '';
    }

    _identityLabelsForDevice(dev, direction) {
        const labels = new Set();
        const add = value => {
            const normalized = this._normalizeIdentityLabel(value);
            if (normalized)
                labels.add(normalized);
        };

        const stream = this._streamForDevice(dev);
        const nodeMetadata = this._pipeWireMetadataForDevice(dev, direction);
        const alsaMetadata = this._alsaHdmiMetadataForDevice(dev, direction);
        const legacyPortLabel = this._legacyPortLabelForDevice(dev, direction);
        add(dev.get_description?.());
        add(dev.get_origin?.());
        add(stream?.get_description?.());
        add(stream?.get_name?.());
        add(legacyPortLabel);
        add(nodeMetadata?.nodeNick);
        add(nodeMetadata?.nodeDescription);
        add(nodeMetadata?.deviceProductName);
        add(nodeMetadata?.objectPath);
        add(nodeMetadata?.apiAlsaPath);
        add(alsaMetadata?.monitorName);
        add(this._wirePlumberNodeDescription(dev, direction));

        return labels;
    }

    _pipeWireLookupCandidatesForDevice(dev, direction) {
        const candidates = new Set();
        const add = value => {
            const normalized = this._normalizeIdentityLabel(value);
            if (normalized)
                candidates.add(normalized);
        };

        const stream = this._streamForDevice(dev);
        const description = dev.get_description?.()?.trim() ?? '';
        const origin = dev.get_origin?.()?.trim() ?? '';
        add(stream?.get_name?.());
        add(stream?.get_description?.());
        add(description);
        add(origin);
        add([origin, description].filter(Boolean).join(' '));
        add(this._wirePlumberNodeDescription(dev, direction));

        return candidates;
    }

    _pipeWireMetadataForDevice(dev, direction = '') {
        const streamName = this._streamForDevice(dev)?.get_name?.() ?? '';
        if (streamName) {
            const metadata = this._pipeWireNodeMetadata.get(streamName) ?? null;
            if (metadata)
                return metadata;
        }

        let mediaClass = '';
        if (direction === 'input')
            mediaClass = 'Audio/Source';
        else if (direction === 'output')
            mediaClass = 'Audio/Sink';
        const candidates = this._pipeWireLookupCandidatesForDevice(dev, direction);
        if (candidates.size === 0)
            return null;

        for (const metadata of this._pipeWireNodeMetadata.values()) {
            if (mediaClass && metadata.mediaClass !== mediaClass)
                continue;

            const metadataLabels = [
                metadata.nodeDescription,
                metadata.nodeNick,
                metadata.deviceProductName,
            ];
            if (metadataLabels.some(label =>
                candidates.has(this._normalizeIdentityLabel(label)))) {
                return metadata;
            }
        }

        return null;
    }

    _alsaHdmiMetadataForDevice(dev, direction = 'output') {
        if (direction !== 'output')
            return null;

        const pwMetadata = this._pipeWireMetadataForDevice(dev, direction);
        const apiAlsaPath = pwMetadata?.apiAlsaPath ?? '';
        if (apiAlsaPath) {
            const metadata = this._alsaHdmiMetadata.get(apiAlsaPath) ?? null;
            if (metadata)
                return metadata;
        }

        // Fallback: derive the ALSA path from the sink stream name when
        // PipeWire metadata is unavailable (e.g. pw-dump raced WirePlumber
        // startup on cold boot), so ELD monitor names still resolve:
        // alsa_output.pci-....HiFi__hw_Generic_3__sink -> hw:Generic,3
        const streamName = this._streamForDevice(dev)?.get_name?.() ?? '';
        const match = streamName.match(/hw_(.+)_(\d+)__sink$/);
        if (match) {
            const metadata = this._alsaHdmiMetadata.get(`hw:${match[1]},${match[2]}`) ?? null;
            if (metadata)
                return metadata;
        }

        // Last resort: WirePlumber's node.nick for HDMI sinks is the raw
        // ALSA name ("HDMI 0"), which is exactly the ELD HDMI index. Use
        // it only when it identifies a single ELD entry across all cards.
        const nickMatch = (pwMetadata?.nodeNick?.trim() ?? '').match(/^hdmi\s+(\d+)$/i);
        if (nickMatch) {
            const hdmiIndex = Number.parseInt(nickMatch[1], 10);
            const matches = [...this._alsaHdmiMetadata.values()]
                .filter(entry => entry.hdmiIndex === hdmiIndex);
            if (matches.length === 1)
                return matches[0];
        }

        return null;
    }

    _isGenericInputLabel(label) {
        const normalized = this._normalizeIdentityLabel(label);
        return normalized === 'microphone' || normalized === 'analog input';
    }

    _isGenericOutputLabel(label) {
        const normalized = this._normalizeIdentityLabel(label);
        return normalized === 'analog output' ||
            normalized === 'digital output (s/pdif)' ||
            normalized === 'digital output' ||
            /^hdmi(\s*\/\s*displayport)?(\s+\d+)? output$/.test(normalized) ||
            /^displayport(\s+\d+)? output$/.test(normalized) ||
            // Bare ALSA/PipeWire nick, e.g. "HDMI 0" (node.nick for HDMI
            // sinks): a slot number, not a monitor name.
            /^hdmi\s+\d+$/.test(normalized) ||
            /^displayport\s+\d+$/.test(normalized);
    }

    _looksLikeTechnicalDeviceName(label) {
        const normalized = this._normalizeIdentityLabel(label);
        return /^sn\d+ analog$/.test(normalized) ||
            normalized === 'hd-audio generic' ||
            normalized === 'analog stereo';
    }

    _outputBaseLabelForDevice(dev, baseLabel) {
        if (!this._isGenericOutputLabel(baseLabel))
            return baseLabel;

        const nodeMetadata = this._pipeWireMetadataForDevice(dev, 'output');
        const alsaMetadata = this._alsaHdmiMetadataForDevice(dev, 'output');
        const candidates = [
            alsaMetadata?.monitorName,
            nodeMetadata?.nodeNick,
            nodeMetadata?.deviceProductName,
            nodeMetadata?.nodeDescription,
            dev.get_origin?.(),
        ];

        for (const candidate of candidates) {
            const trimmed = candidate?.trim() ?? '';
            if (!trimmed || this._isGenericOutputLabel(trimmed) ||
                this._looksLikeTechnicalDeviceName(trimmed)) {
                continue;
            }

            return trimmed;
        }

        return baseLabel;
    }

    _inputBaseLabelForDevice(dev, baseLabel) {
        if (!this._isGenericInputLabel(baseLabel))
            return baseLabel;

        const nodeMetadata = this._pipeWireMetadataForDevice(dev, 'input');
        const candidates = [
            nodeMetadata?.nodeNick,
            nodeMetadata?.deviceProductName,
            dev.get_origin?.(),
            nodeMetadata?.nodeDescription,
        ];

        for (const candidate of candidates) {
            const trimmed = candidate?.trim() ?? '';
            if (!trimmed || this._isGenericInputLabel(trimmed) ||
                this._looksLikeTechnicalDeviceName(trimmed)) {
                continue;
            }

            return trimmed;
        }

        return baseLabel;
    }

    _deviceIdentityMatches(dev, direction, pattern) {
        for (const label of this._identityLabelsForDevice(dev, direction)) {
            if (pattern.test(label))
                return true;
        }

        return false;
    }

    _deviceIdentityMatchesAny(dev, direction, patterns) {
        return patterns.some(pattern =>
            this._deviceIdentityMatches(dev, direction, pattern));
    }

    _monitorAliases(monitor) {
        const aliases = new Set();
        const add = value => {
            const normalized = this._normalizeIdentityLabel(value);
            if (normalized)
                aliases.add(normalized);
        };

        add(monitor.model);
        add(`${monitor.vendor} ${monitor.model}`);

        return aliases;
    }

    _monitorMatchesCandidate(monitor, candidate) {
        for (const alias of this._monitorAliases(monitor)) {
            if (candidate === alias || candidate.includes(alias) || alias.includes(candidate))
                return true;
        }

        return false;
    }

    _findMonitorForDevice(dev, direction) {
        if (direction !== 'output' || !this._monitorTopology?.size)
            return null;

        const candidates = this._identityLabelsForDevice(dev, direction);
        if (candidates.size === 0)
            return null;

        const matches = new Map();
        for (const monitor of this._monitorTopology.values()) {
            if (!monitor.active || monitor.isBuiltin)
                continue;

            for (const candidate of candidates) {
                if (!this._monitorMatchesCandidate(monitor, candidate))
                    continue;

                matches.set(monitor.connector, monitor);
                break;
            }
        }

        if (matches.size !== 1)
            return null;

        return matches.values().next().value;
    }

    _looksLikeDockOutput(dev) {
        return this._deviceIdentityMatches(
            dev,
            'output',
            /\bdock\b|\bthunderbolt\b/
        );
    }

    _looksLikeLaptopOutput(dev) {
        const hasBuiltInMarkers = this._deviceIdentityMatchesAny(dev, 'output', [
            /\bspeaker\b/,
            /\bheadphones?\b/,
            /\bbuilt-in\b/,
            /\bbuilt in\b/,
            /\binternal\b/,
        ]);
        if (hasBuiltInMarkers)
            return true;

        return this._deviceIdentityMatches(dev, 'output', /\banalog\b/) &&
            !this._deviceIdentityMatches(
                dev,
                'output',
                /\bdisplayport\b|\bhdmi\b|\bdock\b|\bthunderbolt\b|\busb\b|\bbluetooth\b/
            );
    }

    _looksLikeUsbOutput(dev) {
        const nodeName = this._pipeWireMetadataForDevice(dev, 'output')?.nodeName ?? '';
        return nodeName.includes('usb-') ||
            this._deviceIdentityMatches(dev, 'output', /\busb\b/);
    }

    _looksLikeWebcamInput(dev) {
        return this._deviceIdentityMatchesAny(dev, 'input', [
            /\bcamera\b/,
            /\bwebcam\b/,
        ]);
    }

    _looksLikeDockInput(dev) {
        return this._deviceIdentityMatches(dev, 'input', /\bdock\b|\bthunderbolt\b/);
    }

    _looksLikeHeadsetJackInput(dev) {
        return this._deviceIdentityMatches(dev, 'input', /\bheadphones? stereo microphone\b/);
    }

    _looksLikeLaptopInput(dev) {
        return this._deviceIdentityMatchesAny(dev, 'input', [
            /\bdigital microphone\b/,
            /\binternal\b/,
            /\bbuilt-in\b/,
            /\bbuilt in\b/,
        ]);
    }

    _looksLikeUsbInput(dev) {
        const nodeName = this._pipeWireMetadataForDevice(dev, 'input')?.nodeName ?? '';
        return nodeName.includes('usb-') || this._deviceIdentityMatches(dev, 'input', /\busb\b/);
    }

    _stableIdentityLabelForDevice(dev, direction) {
        const baseLabel = this._deviceLabel(dev, direction);
        if (direction !== 'output')
            return this._inputBaseLabelForDevice(dev, baseLabel);

        const monitor = this._findMonitorForDevice(dev, direction);
        const monitorLabel = monitor?.model?.trim() ?? '';
        if (monitorLabel)
            return monitorLabel;

        const alsaMonitorName = this._alsaHdmiMetadataForDevice(dev, direction)
            ?.monitorName?.trim() ?? '';
        if (alsaMonitorName)
            return alsaMonitorName;

        return this._outputBaseLabelForDevice(dev, baseLabel);
    }

    _outputSuffixForDevice(dev) {
        const monitor = this._findMonitorForDevice(dev, 'output');
        if (monitor?.connector)
            return monitor.connector;

        if (this._looksLikeDockOutput(dev))
            return 'Dock';

        if (this._looksLikeUsbOutput(dev))
            return 'USB';

        if (this._looksLikeLaptopOutput(dev))
            return 'Laptop';

        return '';
    }

    _inputSuffixForDevice(dev) {
        if (this._looksLikeWebcamInput(dev))
            return 'Webcam';

        if (this._looksLikeDockInput(dev))
            return 'Dock';

        if (this._looksLikeHeadsetJackInput(dev))
            return 'Headset Jack';

        if (this._looksLikeLaptopInput(dev))
            return 'Laptop';

        if (this._looksLikeUsbInput(dev))
            return 'USB';

        return '';
    }

    _appendLabelSuffix(baseLabel, suffix) {
        if (!suffix || baseLabel.endsWith(`(${suffix})`))
            return baseLabel;

        return `${baseLabel} (${suffix})`;
    }

    _displayLabelForDevice(dev, direction) {
        const baseLabel = dev.get_description?.()?.trim() ??
            this._deviceLabel(dev, direction);
        if (direction !== 'output') {
            return this._appendLabelSuffix(
                this._inputBaseLabelForDevice(dev, baseLabel),
                this._inputSuffixForDevice(dev)
            );
        }

        const monitor = this._findMonitorForDevice(dev, direction);
        if (monitor?.connector) {
            const monitorLabel = monitor.model?.trim() || baseLabel;
            return this._appendLabelSuffix(monitorLabel, monitor.connector);
        }

        return this._appendLabelSuffix(
            this._outputBaseLabelForDevice(dev, baseLabel),
            this._outputSuffixForDevice(dev)
        );
    }

    _wirePlumberNodeDescription(dev, direction) {
        const stream = this._streamForDevice(dev);
        const streamDescription = stream?.get_description()?.trim() ?? '';
        if (streamDescription)
            return streamDescription;

        const origin = dev.get_origin?.()?.trim() ?? '';
        const desc = dev.get_description?.()?.trim() ?? '';
        const combined = [origin, desc].filter(Boolean).join(' ').trim();
        if (combined)
            return combined;

        return this._deviceLabel(dev, direction);
    }

    _makeStableKey(parts) {
        return makeStableKey(parts);
    }

    _legacyPortLabelForDevice(dev, direction) {
        const stream = this._streamForDevice(dev);
        const nodeMetadata = this._pipeWireMetadataForDevice(dev, direction);

        return guessLegacyPortLabel({
            direction,
            streamDescription: stream?.get_description?.()?.trim() ?? '',
            nodeDescription: nodeMetadata?.nodeDescription?.trim() ?? '',
            deviceDescription: dev.get_description?.()?.trim() ?? '',
        });
    }

    _legacyStableKeyForStream(stream, direction) {
        if (!stream)
            return '';

        const dev = this._control?.lookup_device_from_stream?.(stream) ?? null;
        const portId = dev
            ? this._legacyPortLabelForDevice(dev, direction)
            : guessLegacyPortLabel({
                direction,
                streamDescription: stream.get_description?.()?.trim() ?? '',
                nodeDescription: this._pipeWireNodeMetadata.get(
                    stream.get_name?.() ?? '')?.nodeDescription?.trim() ?? '',
            });
        const sysfsPath = stream.get_sysfs_path?.() ?? '';
        const description = stream.get_description?.() ?? '';
        const name = stream.get_name?.() ?? '';

        if (sysfsPath && portId)
            return this._makeStableKey([
                ['sysfs', sysfsPath],
                ['port', portId],
            ]);
        if (description)
            return this._makeStableKey([['desc', description]]);
        if (name)
            return this._makeStableKey([['name', name]]);
        return '';
    }

    _nameStableKeyPartsForDevice(dev, direction) {
        const name = this._stableIdentityLabelForDevice(dev, direction)?.trim() ?? '';
        return name ? [['name', name]] : [];
    }

    _namedOriginStableKeyPartsForDevice(dev, direction) {
        const parts = this._nameStableKeyPartsForDevice(dev, direction);
        const origin = dev.get_origin?.()?.trim() ?? '';
        if (origin)
            parts.push(['origin', origin]);
        return parts;
    }

    _resolvedDescStableKeyPartsForDevice(dev, direction) {
        const origin = dev.get_origin?.()?.trim() ?? '';
        const label = this._stableIdentityLabelForDevice(dev, direction);
        const parts = [];
        if (origin)
            parts.push(['origin', origin]);
        if (label)
            parts.push(['desc', label]);
        return parts;
    }

    _legacyBaseStableKeyPartsForDevice(dev, direction) {
        const origin = dev.get_origin?.()?.trim() ?? '';
        const label = this._deviceLabel(dev, direction);
        const parts = [];
        if (origin)
            parts.push(['origin', origin]);
        if (label)
            parts.push(['desc', label]);
        return parts;
    }

    _hasStableKeyCollision(key, dev, direction, partsForDevice) {
        if (!key)
            return false;

        const devices = direction === 'output'
            ? this._outputDevices
            : this._inputDevices;
        for (const [, otherDev] of devices) {
            if (otherDev.get_id() === dev.get_id())
                continue;

            const otherKey = this._makeStableKey(partsForDevice(otherDev, direction));
            if (otherKey === key)
                return true;
        }

        return false;
    }

    _stableKeyForStream(stream, direction) {
        if (!stream)
            return '';

        const dev = this._control?.lookup_device_from_stream?.(stream) ?? null;
        if (dev)
            return this._stableKeyForDevice(dev, direction);

        return this._legacyStableKeyForStream(stream, direction);
    }

    _stableKeyForDevice(dev, direction) {
        const stream = this._streamForDevice(dev);
        const nameParts = this._nameStableKeyPartsForDevice(dev, direction);
        const nameKey = this._makeStableKey(nameParts);
        if (nameKey && !this._hasStableKeyCollision(
            nameKey,
            dev,
            direction,
            (otherDev, otherDirection) =>
                this._nameStableKeyPartsForDevice(otherDev, otherDirection)
        )) {
            return nameKey;
        }

        const namedOriginParts = this._namedOriginStableKeyPartsForDevice(dev, direction);
        const namedOriginKey = this._makeStableKey(namedOriginParts);
        if (namedOriginKey && !this._hasStableKeyCollision(
            namedOriginKey,
            dev,
            direction,
            (otherDev, otherDirection) =>
                this._namedOriginStableKeyPartsForDevice(otherDev, otherDirection)
        )) {
            return namedOriginKey;
        }

        const portId = this._legacyPortLabelForDevice(dev, direction);
        const sysfsPath = stream?.get_sysfs_path?.() ?? '';
        if (namedOriginParts.length > 0 && sysfsPath && portId) {
            return this._makeStableKey([
                ...namedOriginParts,
                ['sysfs', sysfsPath],
                ['port', portId],
            ]);
        }

        const legacyStreamKey = this._legacyStableKeyForStream(stream, direction);
        if (legacyStreamKey)
            return legacyStreamKey;

        if (namedOriginKey)
            return namedOriginKey;

        if (nameKey)
            return nameKey;

        const origin = dev.get_origin?.() ?? '';
        const devicePort = this._legacyPortLabelForDevice(dev, direction);
        if (origin && devicePort) {
            return this._makeStableKey([
                ['origin', origin],
                ['port', devicePort],
            ]);
        }

        return this._makeStableKey([
            ['name', this._stableIdentityLabelForDevice(dev, direction)],
        ]);
    }

    _bluetoothMacForDevice(dev, direction) {
        const pattern = /^bluez_(?:output|input)\.([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})\b/;
        const streamName = this._streamForDevice(dev)?.get_name?.() ?? '';
        let match = streamName.match(pattern);

        if (!match) {
            const nodeName =
                this._pipeWireMetadataForDevice(dev, direction)?.nodeName ?? '';
            match = nodeName.match(pattern);
        }

        return match ? match[1].toUpperCase().replaceAll('_', ':') : '';
    }

    _isBluetoothDevice(dev, direction) {
        return !!this._bluetoothMacForDevice(dev, direction);
    }

    _preferredSinkLooksBluetooth(storedKey) {
        const parts = parseStoredKey(storedKey);
        if (parts.has('bluez'))
            return true;

        const name = this._normalizeIdentityLabel(parts.get('name') ?? '');
        return name === 'headset' || name === 'handsfree';
    }

    _stableKeyAliasesForDevice(dev, direction) {
        const aliases = new Set();
        const stableKey = this._stableKeyForDevice(dev, direction);
        if (stableKey)
            aliases.add(stableKey);

        const nameKey = this._makeStableKey(
            this._nameStableKeyPartsForDevice(dev, direction));
        if (nameKey)
            aliases.add(nameKey);

        const namedOriginKey = this._makeStableKey(
            this._namedOriginStableKeyPartsForDevice(dev, direction));
        if (namedOriginKey)
            aliases.add(namedOriginKey);

        const resolvedDescKey = this._makeStableKey(
            this._resolvedDescStableKeyPartsForDevice(dev, direction));
        if (resolvedDescKey)
            aliases.add(resolvedDescKey);

        const legacyBaseKey = this._makeStableKey(
            this._legacyBaseStableKeyPartsForDevice(dev, direction));
        if (legacyBaseKey)
            aliases.add(legacyBaseKey);

        const stream = this._streamForDevice(dev);
        const legacyStreamKey = this._legacyStableKeyForStream(stream, direction);
        if (legacyStreamKey)
            aliases.add(legacyStreamKey);

        const origin = dev.get_origin?.() ?? '';
        const port = this._legacyPortLabelForDevice(dev, direction);
        if (origin && port) {
            aliases.add(this._makeStableKey([
                ['origin', origin],
                ['port', port],
            ]));
        }

        const labelKey = this._makeStableKey([
            ['desc', this._deviceLabel(dev, direction)],
        ]);
        if (labelKey)
            aliases.add(labelKey);

        const nameFromDisplayKey = this._makeStableKey([
            ['name', this._displayLabelForDevice(dev, direction)],
        ]);
        if (nameFromDisplayKey)
            aliases.add(nameFromDisplayKey);

        const wpDescriptionKey = this._makeStableKey([
            ['desc', this._wirePlumberNodeDescription(dev, direction)],
        ]);
        if (wpDescriptionKey)
            aliases.add(wpDescriptionKey);

        return aliases;
    }

    _storedKeyMatchesDevice(storedKey, dev, direction) {
        if (!storedKey || !dev)
            return false;

        if (this._stableKeyAliasesForDevice(dev, direction).has(storedKey))
            return true;

        const stream = this._streamForDevice(dev);
        const streamName = stream?.get_name() ?? '';
        if (storedKey === streamName)
            return true;

        if (looksLikeLegacyNodeName(storedKey) && streamName &&
            legacyNodeToken(storedKey) === legacyNodeToken(streamName)) {
            return true;
        }

        return false;
    }

    _setHasDevice(storedSet, dev, direction) {
        for (const storedKey of storedSet) {
            if (this._storedKeyMatchesDevice(storedKey, dev, direction))
                return true;
        }
        return false;
    }

    _migrateStoredKey(storedKey, direction) {
        const dev = direction === 'output'
            ? this._findOutputDevice(storedKey)
            : this._findInputDevice(storedKey);
        return dev ? this._stableKeyForDevice(dev, direction) : storedKey;
    }

    _migrateStringSetting(key, direction) {
        const current = this._settings.get_string(key);
        if (!current)
            return;

        const migrated = this._migrateStoredKey(current, direction);
        if (migrated && migrated !== current) {
            this._settings.set_string(key, migrated);
            console.log(`[ADS] Migrated ${key} to stable device ID`);
        }
    }

    _migrateListSetting(key, direction) {
        const current = this._settings.get_strv(key);
        const migrated = [...new Set(current.map(value =>
            this._migrateStoredKey(value, direction)))];

        const changed = migrated.length !== current.length ||
            migrated.some((value, index) => value !== current[index]);
        if (changed) {
            this._settings.set_strv(key, migrated);
            console.log(`[ADS] Migrated ${key} entries to stable device IDs`);
        }
    }

    _migrateDisabledEntry(entry, direction) {
        const sep = entry.indexOf('|');
        const storedKey = sep === -1 ? entry : entry.substring(0, sep);
        const dev = direction === 'output'
            ? this._findOutputDevice(storedKey)
            : this._findInputDevice(storedKey);

        if (!dev) {
            return {
                changed: false,
                entry,
                shouldRestartWp: false,
            };
        }

        const stableKey = this._stableKeyForDevice(dev, direction);
        const desc = dev.get_description();
        const migratedEntry = `${stableKey}|${desc}`;

        if (stableKey === storedKey) {
            return {
                changed: migratedEntry !== entry,
                entry: migratedEntry,
                shouldRestartWp: false,
            };
        }

        try {
            removeWpDisableConfig(storedKey);
        } catch (e) {
            console.error(`[ADS] Failed to remove legacy WP config: ${e.message}`);
        }

        let shouldRestartWp = false;
        const stream = this._streamForDevice(dev);
        const nodeName = stream?.get_name() ?? '';
        const nodeDescription = this._wirePlumberNodeDescription(dev, direction);
        try {
            writeWpDisableConfig(stableKey, {
                nodeName,
                nodeDescription,
                direction,
            });
            shouldRestartWp = true;
        } catch (e) {
            console.error(`[ADS] Failed to migrate WP config: ${e.message}`);
        }

        return {
            changed: true,
            entry: migratedEntry,
            shouldRestartWp,
        };
    }

    _dedupeDisabledEntries(entries) {
        return [...new Map(entries.map(entry => {
            const sep = entry.indexOf('|');
            const storedKey = sep === -1 ? entry : entry.substring(0, sep);
            return [storedKey, entry];
        })).values()];
    }

    _migrateDisabledListSetting(key, direction) {
        const current = this._settings.get_strv(key);
        const migrated = [];
        let changed = false;
        let shouldRestartWp = false;

        for (const entry of current) {
            const migration = this._migrateDisabledEntry(entry, direction);
            migrated.push(migration.entry);
            if (migration.changed)
                changed = true;
            if (migration.shouldRestartWp)
                shouldRestartWp = true;
        }

        const deduped = this._dedupeDisabledEntries(migrated);
        const listChanged = changed || deduped.length !== current.length ||
            deduped.some((value, index) => value !== current[index]);
        if (listChanged) {
            this._settings.set_strv(key, deduped);
            console.log(`[ADS] Migrated ${key} entries to stable device IDs`);
        }

        return shouldRestartWp;
    }

    _refreshStoredState() {
        this._migrateStringSetting('default-sink', 'output');
        this._migrateStringSetting('default-source', 'input');
        this._migrateListSetting('hidden-outputs', 'output');
        this._migrateListSetting('hidden-inputs', 'input');
        this._migrateListSetting('stabilized-outputs', 'output');

        const restartOutputWp = this._migrateDisabledListSetting('disabled-outputs', 'output');
        const restartInputWp = this._migrateDisabledListSetting('disabled-inputs', 'input');
        if (restartOutputWp || restartInputWp) {
            this._restartWirePlumberWithRestore('disabled-device migration');
        }
    }

    _getStabilizedOutputSet() {
        return new Set(this._settings.get_strv('stabilized-outputs'));
    }

    _stabilityMatchForOutput(dev) {
        const metadata = this._pipeWireMetadataForDevice(dev, 'output');
        const stream = this._streamForDevice(dev);
        return {
            nodeName: metadata?.nodeName ?? stream?.get_name?.() ?? '',
            nodeNick: metadata?.nodeNick?.trim() ?? '',
            nodeDescription: metadata?.nodeDescription?.trim() ??
                this._wirePlumberNodeDescription(dev, 'output'),
            direction: 'output',
        };
    }

    _removeObsoleteStabilityConfigs(previous, next) {
        let changed = false;

        for (const deviceKey of previous) {
            if (next.has(deviceKey))
                continue;

            try {
                if (removeWpStabilityConfig(deviceKey))
                    changed = true;
            } catch (e) {
                console.error(`[ADS] Failed to remove WP stability config: ${e.message}`);
            }
        }

        return changed;
    }

    _writeStabilityConfigs(next) {
        let changed = false;

        for (const deviceKey of next) {
            const dev = this._findOutputDevice(deviceKey);
            if (!dev) {
                this._logDebug(`Stabilized output not currently available: ${deviceKey}`);
                continue;
            }

            try {
                if (writeWpStabilityConfig(deviceKey, this._stabilityMatchForOutput(dev)))
                    changed = true;
            } catch (e) {
                console.error(`[ADS] Failed to write WP stability config: ${e.message}`);
            }
        }

        return changed;
    }

    _syncStabilizedOutputs({reason = 'settings update', allowRestart = true} = {}) {
        if (!this._settings)
            return;

        const next = this._getStabilizedOutputSet();
        const previous = this._stabilizedOutputKeys ?? new Set();
        const removedChanged = this._removeObsoleteStabilityConfigs(previous, next);
        const writtenChanged = this._writeStabilityConfigs(next);

        this._stabilizedOutputKeys = next;

        if (!removedChanged && !writtenChanged)
            return;

        if (!allowRestart) {
            this._logDebug(`Updated stabilized outputs without restart: ${reason}`);
            return;
        }

        console.log('[ADS] Stabilized output config changed — restarting WirePlumber ' +
            'to apply updated buffering and suspend settings');
        this._restartWirePlumberWithRestore(`stabilized outputs updated (${reason})`);
    }

    // ── Hidden / Disabled helpers ────────────────────────────────────────

    /** Return a Set of persisted hidden device identifiers. */
    _getHiddenSet(direction) {
        const key = direction === 'output' ? 'hidden-outputs' : 'hidden-inputs';
        return new Set(this._settings.get_strv(key));
    }

    /** Return a Set of persisted disabled device identifiers. */
    _getDisabledSet(direction) {
        const key = direction === 'output' ? 'disabled-outputs' : 'disabled-inputs';
        return new Set(this._settings.get_strv(key).map(
            entry => entry.split('|')[0]));
    }

    /** Return disabled entries as [{name, desc}] for the given direction. */
    _getDisabledEntries(direction) {
        const key = direction === 'output' ? 'disabled-outputs' : 'disabled-inputs';
        return this._settings.get_strv(key).map(entry => {
            const sep = entry.indexOf('|');
            return sep === -1
                ? {name: entry, desc: entry}
                : {name: entry.substring(0, sep), desc: entry.substring(sep + 1)};
        });
    }

    /** Add a value to a GSettings string-array key (if not already present). */
    _addToStrv(key, value) {
        const arr = this._settings.get_strv(key);
        if (!arr.includes(value)) {
            arr.push(value);
            this._settings.set_strv(key, arr);
        }
    }

    /** Remove a value (or values matching a prefix) from a GSettings strv. */
    _removeFromStrv(key, value) {
        const arr = this._settings.get_strv(key);
        const filtered = arr.filter(v => v !== value && !v.startsWith(`${value}|`));
        if (filtered.length !== arr.length)
            this._settings.set_strv(key, filtered);
    }

    /**
     * Cycle a device through: visible → hidden → disabled → visible.
     * @param {string} deviceKey - Stable device identifier
     * @param {string} description - Human-readable device description
     * @param {string} direction - 'output' or 'input'
     */
    _cycleDeviceState(deviceKey, description, direction, options = {}) {
        const {hasStream = true, nodeName = '', nodeDescription = ''} = options;
        const hiddenKey = direction === 'output' ? 'hidden-outputs' : 'hidden-inputs';
        const disabledKey = direction === 'output' ? 'disabled-outputs' : 'disabled-inputs';
        const hiddenSet = this._getHiddenSet(direction);
        const disabledSet = this._getDisabledSet(direction);

        if (disabledSet.has(deviceKey)) {
            // Disabled → Visible: remove the WP config file, but defer the
            // WirePlumber restart so active playback streams are not interrupted.
            this._removeFromStrv(disabledKey, deviceKey);
            try {
                removeWpDisableConfig(deviceKey);
            } catch (e) {
                console.error(`[ADS] Failed to remove WP config: ${e.message}`);
            }
            this._logDebug(`[ADS] Re-enabled device: ${deviceKey}`);
            console.log('[ADS] Deferred WirePlumber restart after re-enabling device ' +
                'to avoid interrupting active playback');
        } else if (hiddenSet.has(deviceKey)) {
            if (hasStream) {
                // Hidden → Disabled: write the WP config file, but defer the
                // WirePlumber restart so active playback streams keep running.
                this._removeFromStrv(hiddenKey, deviceKey);
                this._addToStrv(disabledKey, `${deviceKey}|${description}`);
                this._clearPreferenceIfMatch(deviceKey, direction);
                this._switchAwayFromDeviceIfCurrent(deviceKey, direction);
                try {
                    writeWpDisableConfig(deviceKey, {
                        nodeName,
                        nodeDescription,
                        direction,
                    });
                } catch (e) {
                    console.error(`[ADS] Failed to write WP config: ${e.message}`);
                }
                this._logDebug(`[ADS] Disabled device (WP level pending next restart): ${deviceKey}`);
                console.log('[ADS] Deferred WirePlumber restart after disabling device ' +
                    'to avoid interrupting active playback');
            } else {
                // No PipeWire node — can't disable at WP level, cycle back to visible
                this._removeFromStrv(hiddenKey, deviceKey);
                this._logDebug(`[ADS] Unhidden device (no stream): ${deviceKey}`);
            }
        } else {
            // Visible → Hidden
            this._addToStrv(hiddenKey, deviceKey);
            this._clearPreferenceIfMatch(deviceKey, direction);
            this._logDebug(`[ADS] Hidden device: ${deviceKey}`);
        }
        this._buildMenu();
    }

    /** Clear the preferred device setting if it matches the given name. */
    _clearPreferenceIfMatch(deviceKey, direction) {
        const prefKey = direction === 'output' ? 'default-sink' : 'default-source';
        if (this._settings.get_string(prefKey) === deviceKey) {
            this._settings.set_string(prefKey, '');
            console.log(`[ADS] Cleared preferred ${direction} (was hidden/disabled)`);
        }
    }

    _captureRestoreTargets() {
        return {
            sinkKey: this._stableKeyForStream(this._control?.get_default_sink(), 'output') ||
                this._settings?.get_string('default-sink') || '',
            sourceKey: this._stableKeyForStream(this._control?.get_default_source(), 'input') ||
                this._settings?.get_string('default-source') || '',
        };
    }

    _firstAvailableDeviceKey(direction, candidates) {
        const hiddenSet = this._getHiddenSet(direction);
        const disabledSet = this._getDisabledSet(direction);
        const seen = new Set();

        for (const candidate of candidates) {
            if (!candidate || seen.has(candidate))
                continue;
            seen.add(candidate);

            if (hiddenSet.has(candidate) || disabledSet.has(candidate))
                continue;

            const dev = direction === 'output'
                ? this._findOutputDevice(candidate)
                : this._findInputDevice(candidate);
            if (dev)
                return candidate;
        }

        return '';
    }

    _findFallbackDevice(direction, excludedDeviceKey) {
        const devices = direction === 'output' ? this._outputDevices : this._inputDevices;
        const hiddenSet = this._getHiddenSet(direction);
        const disabledSet = this._getDisabledSet(direction);

        for (const [, dev] of devices) {
            if (excludedDeviceKey &&
                this._storedKeyMatchesDevice(excludedDeviceKey, dev, direction)) {
                continue;
            }

            if (this._setHasDevice(hiddenSet, dev, direction) ||
                this._setHasDevice(disabledSet, dev, direction)) {
                continue;
            }

            return dev;
        }

        return null;
    }

    _switchAwayFromDeviceIfCurrent(deviceKey, direction) {
        const currentStream = direction === 'output'
            ? this._control.get_default_sink()
            : this._control.get_default_source();
        const currentDev = currentStream
            ? this._control.lookup_device_from_stream(currentStream)
            : null;

        if (!currentDev || !this._storedKeyMatchesDevice(deviceKey, currentDev, direction))
            return false;

        const fallbackDev = this._findFallbackDevice(direction, deviceKey);
        if (!fallbackDev) {
            this._logDebug(`[ADS] Current ${direction} ${deviceKey} was marked disabled, ` +
                `but no fallback ${direction} is available`);
            return false;
        }

        const fallbackKey = this._stableKeyForDevice(fallbackDev, direction);
        this._logDebug(`[ADS] Current ${direction} ${deviceKey} was marked disabled — ` +
            `switching to ${fallbackKey}`);

        if (direction === 'output')
            this._control.change_output(fallbackDev);
        else
            this._control.change_input(fallbackDev);

        return true;
    }

    _findAlternateOutputDevice(preferredSink) {
        return this._findFallbackDevice('output', preferredSink);
    }

    _forceRebindOutput(preferredSink, dev) {
        if (!this._control)
            return;

        if (this._outputRebindTimeout) {
            GLib.source_remove(this._outputRebindTimeout);
            this._outputRebindTimeout = null;
        }

        const alternateDev = this._findAlternateOutputDevice(preferredSink);
        if (!alternateDev) {
            this._logDebug(`No alternate output available for restart rebind; reapplying ${preferredSink}`);
            this._control.change_output(dev);
            return;
        }

        const alternateKey = this._stableKeyForDevice(alternateDev, 'output');
        this._logDebug(`Rebinding output via ${alternateKey} -> ${preferredSink}`);
        this._control.change_output(alternateDev);
        this._outputRebindTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150,
            () => {
                this._outputRebindTimeout = null;
                if (!this._control)
                    return GLib.SOURCE_REMOVE;

                this._control.change_output(dev);
                return GLib.SOURCE_REMOVE;
            });
    }

    _schedulePostWpRestore(reason, restoreTargets = this._captureRestoreTargets()) {
        if (!this._settings || !this._control)
            return;

        this._pendingWpRestore = restoreTargets;

        if (this._wpRestoreTimeout) {
            GLib.source_remove(this._wpRestoreTimeout);
            this._wpRestoreTimeout = null;
        }

        this._logDebug(`Scheduling post-WP audio restore (2s): ${reason}`);
        this._wpRestoreTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000,
            () => {
                this._wpRestoreTimeout = null;
                if (!this._settings || !this._control)
                    return GLib.SOURCE_REMOVE;

                this._refreshKnownDevices();

                const targets = this._pendingWpRestore ?? {};
                this._pendingWpRestore = null;

                const sinkKey = this._firstAvailableDeviceKey('output', [
                    targets.sinkKey,
                    this._settings.get_string('default-sink'),
                    this._stableKeyForStream(this._control.get_default_sink(), 'output'),
                ]);
                const sourceKey = this._firstAvailableDeviceKey('input', [
                    targets.sourceKey,
                    this._settings.get_string('default-source'),
                    this._stableKeyForStream(this._control.get_default_source(), 'input'),
                ]);

                if (sinkKey) {
                    const shouldForceSink = !this._restartRestoreTriggered;
                    this._applyPreferredSink(sinkKey, {force: shouldForceSink});
                }
                if (sourceKey)
                    this._applyPreferredSource(sourceKey, {force: true});
                if (!sinkKey && !sourceKey)
                    this._logDebug('No device available for post-WP audio restore');

                const preferredSink = this._settings.get_string('default-sink');
                if (!preferredSink || this._findOutputDevice(preferredSink))
                    this._wentThroughRestart = false;
                this._restartRestoreTriggered = false;

                return GLib.SOURCE_REMOVE;
            });
    }

    _restartWirePlumberWithRestore(reason, restoreTargets = this._captureRestoreTargets()) {
        this._wentThroughRestart = true;
        this._restartRestoreTriggered = false;
        restartWirePlumber()
            .then(() => this._schedulePostWpRestore(reason, restoreTargets))
            .catch(e => console.error(`[ADS] WP restart (${reason}): ${e.message}`));
    }

    _restartAudioDevices() {
        if (!this._settings || !this._control)
            return;

        if (this._wpRestartTimeout) {
            GLib.source_remove(this._wpRestartTimeout);
            this._wpRestartTimeout = null;
        }
        if (this._wpRestoreTimeout) {
            GLib.source_remove(this._wpRestoreTimeout);
            this._wpRestoreTimeout = null;
        }
        if (this._outputRebindTimeout) {
            GLib.source_remove(this._outputRebindTimeout);
            this._outputRebindTimeout = null;
        }
        if (this._unlockTimeout) {
            GLib.source_remove(this._unlockTimeout);
            this._unlockTimeout = null;
        }

        this._pendingWpRestore = null;
        this._wpRestartCount = 0;

        this._indicator?.menu?.close();

        console.log('[ADS] Manual audio restart requested from panel menu');
        this._restartWirePlumberWithRestore('manual restart');
    }

    // ── Menu ─────────────────────────────────────────────────────────────

    _isCurrentDevice(dev, direction) {
        const currentStream = direction === 'output'
            ? this._control?.get_default_sink()
            : this._control?.get_default_source();
        const stream = this._streamForDevice(dev);
        return !!currentStream && !!stream && currentStream.get_id() === stream.get_id();
    }

    _savePreferredDevice(dev, direction) {
        const deviceKey = this._stableKeyForDevice(dev, direction);
        if (!deviceKey)
            return;

        const key = direction === 'output' ? 'default-sink' : 'default-source';
        this._settings.set_string(key, deviceKey);
        this._logDebug(`Saved preferred ${direction}: ${deviceKey}`);
    }

    _selectDevice(dev, desc, id, direction) {
        handleDeviceSelection({
            direction,
            dev,
            desc,
            id,
            control: this._control,
            isCurrentDevice: candidate => this._isCurrentDevice(candidate, direction),
            savePreferredDevice: candidate => this._savePreferredDevice(candidate, direction),
            getStableKeyForDevice: candidate => this._stableKeyForDevice(candidate, direction),
            applyPreferredSink: (deviceKey, options) =>
                this._applyPreferredSink(deviceKey, options),
            applyPreferredSource: (deviceKey, options) =>
                this._applyPreferredSource(deviceKey, options),
            log: message => this._logDebug(message),
        });
    }

    _scheduleRebuild() {
        if (this._rebuildTimeout) return;
        this._rebuildTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100,
            () => {
                this._rebuildTimeout = null;
                this._buildMenu();
                return GLib.SOURCE_REMOVE;
            });
    }

    _buildDeviceSectionItemState(dev, defaultStream, preferredName, direction) {
        const desc = this._displayLabelForDevice(dev, direction);
        const storedDesc = dev.get_description?.()?.trim() ??
            this._deviceLabel(dev, direction);
        const stream = this._streamForDevice(dev);
        const streamName = stream?.get_name() ?? '';
        const nodeDescription = this._wirePlumberNodeDescription(dev, direction);
        const deviceKey = this._stableKeyForDevice(dev, direction);
        const isDefault = Boolean(defaultStream && stream &&
            defaultStream.get_id() === stream.get_id());
        const isPreferred = this._storedKeyMatchesDevice(preferredName, dev, direction);

        return {
            desc,
            dev,
            deviceKey,
            isDefault,
            isPreferred,
            nodeDescription,
            storedDesc,
            streamName,
        };
    }

    _shouldIncludeDeviceInSection(dev, hiddenSet, disabledSet, direction) {
        if (this._manageMode)
            return true;

        return !this._setHasDevice(hiddenSet, dev, direction) &&
            !this._setHasDevice(disabledSet, dev, direction);
    }

    _addManageModeDeviceMenuItem(menu, deviceState, hiddenSet, disabledSet, direction) {
        const isHidden = this._setHasDevice(hiddenSet, deviceState.dev, direction);
        const isDisabled = this._setHasDevice(disabledSet, deviceState.dev, direction);
        const label = buildDeviceItemLabel({
            desc: deviceState.desc,
            isPreferred: deviceState.isPreferred,
            manageMode: true,
            isHidden,
            isDisabled,
        });

        const item = new PopupMenu.PopupMenuItem(label);
        if (isDisabled)
            item.add_style_class_name('ads-device-disabled');
        else if (isHidden)
            item.add_style_class_name('ads-device-hidden');

        item.connect('activate', () =>
            this._cycleDeviceState(deviceState.deviceKey, deviceState.storedDesc, direction, {
                hasStream: !!deviceState.streamName,
                nodeName: deviceState.streamName,
                nodeDescription: deviceState.nodeDescription,
            }));
        menu.addMenuItem(item);
    }

    _addNormalModeDeviceMenuItem(menu, deviceState, id, onActivate) {
        const label = buildDeviceItemLabel({
            desc: deviceState.desc,
            isPreferred: deviceState.isPreferred,
        });
        const item = new PopupMenu.PopupMenuItem(label);
        item.setOrnament(deviceState.isDefault
            ? PopupMenu.Ornament.CHECK
            : PopupMenu.Ornament.NONE);
        if (deviceState.isDefault)
            item.add_style_class_name('ads-device-active');
        item.connect('activate', () => onActivate(deviceState.dev, deviceState.desc, id));
        menu.addMenuItem(item);
    }

    _deviceShownInMixer(devices, storedKey, direction) {
        for (const [, dev] of devices) {
            if (this._storedKeyMatchesDevice(storedKey, dev, direction))
                return true;
        }

        return false;
    }

    _addPersistedDisabledDeviceItems(menu, devices, disabledEntries, direction) {
        let visibleCount = 0;

        for (const {name, desc} of disabledEntries) {
            if (this._deviceShownInMixer(devices, name, direction))
                continue;

            visibleCount++;
            const item = new PopupMenu.PopupMenuItem(`\u2718  ${desc}`);
            item.add_style_class_name('ads-device-disabled');
            item.connect('activate', () =>
                this._cycleDeviceState(name, desc, direction));
            menu.addMenuItem(item);
        }

        return visibleCount;
    }

    _addEmptyDeviceSectionItem(menu, emptyLabel) {
        const empty = new PopupMenu.PopupMenuItem(emptyLabel,
            {reactive: false});
        empty.setSensitive(false);
        menu.addMenuItem(empty);
    }

    _buildDeviceSection({
        menu,
        devices,
        defaultStream,
        preferredName,
        emptyLabel,
        onActivate,
        hiddenSet,
        disabledSet,
        disabledEntries,
        direction,
    }) {
        let visibleCount = 0;

        for (const [id, dev] of devices) {
            if (!this._shouldIncludeDeviceInSection(dev, hiddenSet, disabledSet, direction))
                continue;

            visibleCount++;
            const deviceState = this._buildDeviceSectionItemState(
                dev,
                defaultStream,
                preferredName,
                direction
            );

            if (this._manageMode) {
                this._addManageModeDeviceMenuItem(
                    menu,
                    deviceState,
                    hiddenSet,
                    disabledSet,
                    direction
                );
            } else {
                this._addNormalModeDeviceMenuItem(menu, deviceState, id, onActivate);
            }
        }

        if (this._manageMode)
            visibleCount += this._addPersistedDisabledDeviceItems(
                menu,
                devices,
                disabledEntries,
                direction
            );

        if (visibleCount === 0)
            this._addEmptyDeviceSectionItem(menu, emptyLabel);
    }

    _buildMenu() {
        if (!this._indicator) return;

        const menu = this._indicator.menu;
        menu.removeAll();

        const preferredSink = this._settings.get_string('default-sink');
        const preferredSource = this._settings.get_string('default-source');
        const hiddenOutputs = this._getHiddenSet('output');
        const hiddenInputs = this._getHiddenSet('input');
        const disabledOutputs = this._getDisabledSet('output');
        const disabledInputs = this._getDisabledSet('input');
        const disabledOutputEntries = this._getDisabledEntries('output');
        const disabledInputEntries = this._getDisabledEntries('input');

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Output'));
        this._buildDeviceSection({
            menu,
            devices: this._outputDevices,
            defaultStream: this._control.get_default_sink(),
            preferredName: preferredSink,
            emptyLabel: 'No output devices',
            onActivate: (dev, desc, id) => this._selectDevice(dev, desc, id, 'output'),
            hiddenSet: hiddenOutputs,
            disabledSet: disabledOutputs,
            disabledEntries: disabledOutputEntries,
            direction: 'output',
        });

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Input'));
        this._buildDeviceSection({
            menu,
            devices: this._inputDevices,
            defaultStream: this._control.get_default_source(),
            preferredName: preferredSource,
            emptyLabel: 'No input devices',
            onActivate: (dev, desc, id) => this._selectDevice(dev, desc, id, 'input'),
            hiddenSet: hiddenInputs,
            disabledSet: disabledInputs,
            disabledEntries: disabledInputEntries,
            direction: 'input',
        });

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        if (!this._manageMode) {
            const legend = new PopupMenu.PopupMenuItem(
                getNormalMenuLegendLabel(),
                {reactive: false});
            legend.setSensitive(false);
            menu.addMenuItem(legend);
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }

        // Manage Devices toggle
        const manageLabel = this._manageMode
            ? 'Manage Devices  \u2713'
            : 'Manage Devices\u2026';
        const manageItem = new PopupMenu.PopupMenuItem(manageLabel);
        manageItem.connect('activate', () => {
            this._manageMode = !this._manageMode;
            this._buildMenu();
        });
        menu.addMenuItem(manageItem);

        if (this._manageMode) {
            // Legend
            const legend = new PopupMenu.PopupMenuItem(
                '\u2713 visible  \u25CB hidden  \u2718 disabled',
                {reactive: false});
            legend.setSensitive(false);
            menu.addMenuItem(legend);
        }

        const restartAudioItem = new PopupMenu.PopupMenuItem('Restart Audio\u2026');
        restartAudioItem.connect('activate', () => this._restartAudioDevices());
        menu.addMenuItem(restartAudioItem);

        const prefsItem = new PopupMenu.PopupMenuItem('Preferences\u2026');
        prefsItem.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefsItem);
    }

    // ── Auto-apply logic ─────────────────────────────────────────────────

    // force=true: call change_output/change_input unconditionally, even if the
    // stream name already matches. Needed after an ADS-triggered WP restart and
    // after screen unlock — the stream name looks correct but the card profile/
    // port may not be active. Defaults to false to avoid disrupting media
    // applications when everything is already correctly routed at startup.
    _applyPreferredSink(preferredSink, {force = false} = {}) {
        const dev = this._findOutputDevice(preferredSink);
        if (!dev) return; // Not present yet — _scheduleWpCheck handles the restart fallback
        if (this._setHasDevice(this._getHiddenSet('output'), dev, 'output') ||
            this._setHasDevice(this._getDisabledSet('output'), dev, 'output')) {
            this._logDebug(`Preferred output is hidden/disabled, skipping: ${preferredSink}`);
            return;
        }
        const currentSink = this._control.get_default_sink();
        const currentSinkKey = this._stableKeyForStream(currentSink, 'output');
        if (force || currentSinkKey !== preferredSink) {
            this._logDebug(`Applying preferred output: ${preferredSink}` +
                (currentSink ? ` (current: ${currentSinkKey})` : ' (no default sink yet)') +
                (force ? ' [forced]' : ''));
            if (force && this._wentThroughRestart && currentSinkKey === preferredSink)
                this._forceRebindOutput(preferredSink, dev);
            else
                this._control.change_output(dev);
        }
    }

    _applyPreferredSource(preferredSource, {force = false} = {}) {
        const dev = this._findInputDevice(preferredSource);
        if (!dev) return;
        if (this._setHasDevice(this._getHiddenSet('input'), dev, 'input') ||
            this._setHasDevice(this._getDisabledSet('input'), dev, 'input')) {
            this._logDebug(`Preferred input is hidden/disabled, skipping: ${preferredSource}`);
            return;
        }
        const currentSource = this._control.get_default_source();
        const currentSourceKey = this._stableKeyForStream(currentSource, 'input');
        if (force || currentSourceKey !== preferredSource) {
            this._logDebug(`Applying preferred input: ${preferredSource}` +
                (currentSource ? ` (current: ${currentSourceKey})` : ' (no default source yet)') +
                (force ? ' [forced]' : ''));
            this._control.change_input(dev);
        }
    }

    _applyOnStartup() {
        this._refreshKnownDevices();
        this._refreshStoredState();

        let preferredSink = this._settings.get_string('default-sink');
        let preferredSource = this._settings.get_string('default-source');

        // First run: save whatever is currently the default
        if (!preferredSink) {
            const cur = this._control.get_default_sink();
            if (cur) {
                preferredSink = this._stableKeyForStream(cur, 'output');
                this._settings.set_string('default-sink', preferredSink);
                this._logDebug(`Initialized preferred output: ${preferredSink}`);
            }
        }
        if (!preferredSource) {
            const cur = this._control.get_default_source();
            if (cur) {
                preferredSource = this._stableKeyForStream(cur, 'input');
                this._settings.set_string('default-source', preferredSource);
                this._logDebug(`Initialized preferred input: ${preferredSource}`);
            }
        }

        if (!this._settings.get_boolean('auto-apply')) return;
        if (preferredSink)
            this._applyPreferredSink(preferredSink);
        if (preferredSource)
            this._applyPreferredSource(preferredSource);
    }

    // ── Screen unlock restore ────────────────────────────────────────────

    _onScreenUnlocked() {
        if (!this._settings?.get_boolean('auto-apply')) return;
        // On initial login the screen-shield fires at the same time as enable().
        // The startup timeout will handle device application — skip scheduling
        // a redundant unlock restore that would call change_output a second time
        // and disrupt already-playing media applications.
        if (this._startupTimeout) return;
        const preferredSink = this._settings.get_string('default-sink');
        const preferredSource = this._settings.get_string('default-source');
        if (!preferredSink && !preferredSource) return;

        // Cancel any in-flight unlock timer before rescheduling
        if (this._unlockTimeout) {
            GLib.source_remove(this._unlockTimeout);
        }
        this._logDebug('Screen unlocked — scheduling audio restore (2s)...');
        // 2 s gives WirePlumber and PipeWire time to re-enumerate the
        // monitor's audio sink before we try change_output()
        this._unlockTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000,
            () => {
                this._unlockTimeout = null;
                // Read fresh values — user may have changed the default
                // between unlock and this callback firing
                const sink = this._settings?.get_string('default-sink');
                const source = this._settings?.get_string('default-source');
                // force=true: after unlock the monitor HDMI port needs
                // reactivation even if the stream name already matches.
                if (sink)
                    this._applyPreferredSink(sink, {force: true});
                if (source)
                    this._applyPreferredSource(source, {force: true});
                return GLib.SOURCE_REMOVE;
            });
    }

    _onStreamAdded(id) {
        if (!this._settings.get_boolean('auto-apply')) return;

        const stream = this._control.lookup_stream_id(id);
        if (!stream) return;

        const preferredSink = this._settings.get_string('default-sink');
        const preferredSource = this._settings.get_string('default-source');

        if (preferredSink)
            this._applyPreferredSink(preferredSink);
        if (preferredSource)
            this._applyPreferredSource(preferredSource);
    }

    // ── WirePlumber restart check ────────────────────────────────────────

    _preferredSinkIsHiddenOrDisabled(preferredSink, preferredDevice) {
        // The exact-key check covers devices that are currently absent;
        // the alias-aware check covers stored keys that are legacy
        // aliases of a live device.
        if (this._getHiddenSet('output').has(preferredSink) ||
            this._getDisabledSet('output').has(preferredSink))
            return true;

        if (!preferredDevice)
            return false;

        return this._setHasDevice(this._getHiddenSet('output'), preferredDevice, 'output') ||
            this._setHasDevice(this._getDisabledSet('output'), preferredDevice, 'output');
    }

    _handlePresentPreferredSink(preferredSink, preferredDevice) {
        if (this._isBluetoothDevice(preferredDevice, 'output'))
            this._preferredSinkIsBluetooth = true;

        if (this._wentThroughRestart && !this._restartRestoreTriggered) {
            this._restartRestoreTriggered = true;
            this._logDebug('Preferred output returned after restart — forcing immediate restore');
            this._applyPreferredSink(preferredSink, {force: true});
        }
        this._wpRestartCount = 0;
    }

    _onWpRestartTimeout(preferredSink) {
        this._wpRestartTimeout = null;
        if (this._findOutputDevice(preferredSink)) {
            // Device appeared. Use force=true only when ADS triggered
            // the WP restart — the port/profile may not be active even
            // though the stream name matches. On normal startup (no ADS
            // restart) force=false avoids disrupting media playback.
            const force = this._wentThroughRestart;
            this._wentThroughRestart = false;
            this._wpRestartCount = 0;
            this._applyPreferredSink(preferredSink, {force});
            return GLib.SOURCE_REMOVE;
        }

        if (this._preferredSinkIsBluetooth ||
            this._preferredSinkLooksBluetooth(preferredSink)) {
            this._logDebug(`[ADS] Bluetooth preferred output "${preferredSink}" ` +
                'still not present — not restarting WirePlumber.');
            return GLib.SOURCE_REMOVE;
        }

        this._wpRestartCount++;
        console.log(`[ADS] Restarting WirePlumber... ` +
            `[attempt ${this._wpRestartCount}/3]`);
        this._wentThroughRestart = true;
        this._restartWirePlumberWithRestore('missing preferred output');
        return GLib.SOURCE_REMOVE;
    }

    _scheduleWpCheck() {
        if (!this._settings.get_boolean('auto-apply')) return;
        if (!this._settings.get_boolean('wireplumber-restart')) return;

        const preferredSink = this._settings.get_string('default-sink');
        if (!preferredSink) return;

        const preferredDevice = this._findOutputDevice(preferredSink);

        // Skip if preferred sink is hidden or disabled.
        if (this._preferredSinkIsHiddenOrDisabled(preferredSink, preferredDevice))
            return;

        // Preferred sink already exists — nothing to do
        if (preferredDevice) {
            this._handlePresentPreferredSink(preferredSink, preferredDevice);
            return;
        }

        if (isLegacyPortBasedKey(preferredSink, 'output') &&
            this._outputDevices.size > 0) {
            console.log('[ADS] Preferred output uses a legacy HDMI-slot identifier ' +
                'that no longer matches the current monitor audio labels; ' +
                'skipping WirePlumber restart. Re-select the monitor once to ' +
                'migrate it to the new monitor-based ID.');
            return;
        }

        // Never restart WirePlumber for a missing Bluetooth preferred
        // output: a WP restart drops the A2DP/HFP connection and resets
        // BlueZ profile negotiation, so restarting while the headset is
        // (re)connecting only makes it reconnect repeatedly. Bluetooth
        // sinks appear on their own once the profile is negotiated.
        if (this._preferredSinkIsBluetooth ||
            this._preferredSinkLooksBluetooth(preferredSink)) {
            this._logDebug(`[ADS] Bluetooth preferred output "${preferredSink}" ` +
                'not present yet — not restarting WirePlumber.');
            return;
        }

        // Already scheduled
        if (this._wpRestartTimeout) return;

        // Give up after 3 failed restarts to avoid an infinite loop when the
        // preferred device cannot be matched to any current live output.
        if (this._wpRestartCount >= 3) {
            this._logDebug(`[ADS] Preferred output "${preferredSink}" not found ` +
                `after ${this._wpRestartCount} WP restarts — giving up. ` +
                `Select the device manually from the panel menu.`);
            return;
        }

        this._logDebug(`[ADS] Preferred output "${preferredSink}" not found ` +
            `— scheduling WP restart check (5s) ` +
            `[attempt ${this._wpRestartCount + 1}/3]`);
        this._wpRestartTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5000,
            () => this._onWpRestartTimeout(preferredSink));
    }
}
