import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    buildWpDisableConfigContent,
    buildWpStabilityConfigContent,
    parseColonFile,
    parsePwDumpOutput,
    sanitizeDeviceKey,
} from './shared-pure.js';

// ── Mutter DisplayConfig monitor topology ───────────────────────────────────

const DISPLAY_CONFIG_IFACE = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const GET_STATE_REPLY_TYPE = new GLib.VariantType(
    '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})'
);

function _variantLookup(dictVariant, key) {
    for (let i = 0; i < dictVariant.n_children(); i++) {
        const entry = dictVariant.get_child_value(i);
        if (entry.get_child_value(0).get_string()[0] === key)
            return entry.get_child_value(1).get_variant();
    }

    return null;
}

function _readTextFile(filePath) {
    try {
        const [ok, contents] = Gio.File.new_for_path(filePath).load_contents(null);
        if (!ok)
            return '';

        return new TextDecoder().decode(contents);
    } catch {
        return '';
    }
}

function _listDirNames(dirPath) {
    const names = [];

    try {
        const enumerator = Gio.File.new_for_path(dirPath).enumerate_children(
            'standard::name',
            Gio.FileQueryInfoFlags.NONE,
            null
        );

        let info;
        while ((info = enumerator.next_file(null)) !== null)
            names.push(info.get_name());

        enumerator.close(null);
    } catch {
        return [];
    }

    return names;
}

function _findEldFileName(cardDirPath, hdmiIndex) {
    const suffix = `.${hdmiIndex}`;
    return _listDirNames(cardDirPath).find(name =>
        name.startsWith('eld#') && name.endsWith(suffix)) ?? '';
}

function _alsaHdmiMetadataForPlaybackEntry(cardDirPath, cardId, entryName) {
    const pcmMatch = entryName.match(/^pcm(\d+)p$/);
    if (!pcmMatch)
        return null;

    const deviceNumber = Number.parseInt(pcmMatch[1], 10);
    const infoPath = GLib.build_filenamev([cardDirPath, entryName, 'info']);
    const info = parseColonFile(_readTextFile(infoPath));
    if (info.get('stream') !== 'PLAYBACK')
        return null;

    const hdmiMatch = info.get('id')?.match(/^HDMI\s+(\d+)$/);
    if (!hdmiMatch)
        return null;

    const hdmiIndex = Number.parseInt(hdmiMatch[1], 10);
    const eldFileName = _findEldFileName(cardDirPath, hdmiIndex);
    if (!eldFileName)
        return null;

    const eldPath = GLib.build_filenamev([cardDirPath, eldFileName]);
    const eld = parseColonFile(_readTextFile(eldPath));
    if (eld.get('monitor_present') !== '1' || eld.get('eld_valid') !== '1')
        return null;

    const monitorName = eld.get('monitor_name') ?? '';
    if (!monitorName)
        return null;

    return {
        apiAlsaPath: `hw:${cardId},${deviceNumber}`,
        cardId,
        deviceNumber,
        hdmiIndex,
        monitorName,
    };
}

function _alsaHdmiMetadataForCard(cardDirPath, cardId) {
    const entries = [];

    for (const entryName of _listDirNames(cardDirPath)) {
        const metadata = _alsaHdmiMetadataForPlaybackEntry(cardDirPath, cardId, entryName);
        if (metadata)
            entries.push(metadata);
    }

    return entries;
}

/**
 * Return current monitor topology keyed by connector.
 *
 * Each entry contains connector, vendor, model, built-in flag,
 * active flag, position, scale, transform, and primary status.
 *
 * @returns {Promise<Map<string, {
 *   connector: string,
 *   vendor: string,
 *   model: string,
 *   isBuiltin: boolean,
 *   active: boolean,
 *   x: number,
 *   y: number,
 *   scale: number,
 *   transform: number,
 *   isPrimary: boolean,
 * }>>}
 */
export async function getMonitorTopology() {
    const result = await Gio.DBus.session.call(
        DISPLAY_CONFIG_IFACE, DISPLAY_CONFIG_PATH, DISPLAY_CONFIG_IFACE,
        'GetCurrentState', null, GET_STATE_REPLY_TYPE,
        Gio.DBusCallFlags.NONE, 5000, null);

    const monitorsVariant = result.get_child_value(1);
    const logicalsVariant = result.get_child_value(2);

    const connLogical = new Map();
    for (let i = 0; i < logicalsVariant.n_children(); i++) {
        const lm = logicalsVariant.get_child_value(i);
        const x = lm.get_child_value(0).get_int32();
        const y = lm.get_child_value(1).get_int32();
        const scale = lm.get_child_value(2).get_double();
        const transform = lm.get_child_value(3).get_uint32();
        const isPrimary = lm.get_child_value(4).get_boolean();
        const assignedMons = lm.get_child_value(5);

        for (let j = 0; j < assignedMons.n_children(); j++) {
            const connector = assignedMons.get_child_value(j)
                .get_child_value(0).get_string()[0];
            connLogical.set(connector, {x, y, scale, transform, isPrimary});
        }
    }

    const topology = new Map();
    for (let i = 0; i < monitorsVariant.n_children(); i++) {
        const mon = monitorsVariant.get_child_value(i);
        const ident = mon.get_child_value(0);
        const mprops = mon.get_child_value(2);

        const connector = ident.get_child_value(0).get_string()[0];
        const vendor = ident.get_child_value(1).get_string()[0];
        const model = ident.get_child_value(2).get_string()[0];
        const logical = connLogical.get(connector);

        let isBuiltin = false;
        const builtinVal = _variantLookup(mprops, 'is-builtin');
        if (builtinVal !== null)
            isBuiltin = builtinVal.get_boolean();

        topology.set(connector, {
            connector,
            vendor,
            model,
            isBuiltin,
            active: !!logical,
            x: logical?.x ?? 0,
            y: logical?.y ?? 0,
            scale: logical?.scale ?? 1,
            transform: logical?.transform ?? 0,
            isPrimary: logical?.isPrimary ?? false,
        });
    }

    return topology;
}

/**
 * Return HDMI monitor metadata derived from ALSA ELD files, keyed by
 * PipeWire/ALSA paths such as `hw:Generic,7`.
 *
 * @returns {Map<string, {
 *   cardId: string,
 *   deviceNumber: number,
 *   hdmiIndex: number,
 *   monitorName: string,
 * }>}
 */
export function getAlsaHdmiMonitorMetadata() {
    const metadata = new Map();
    const asoundPath = '/proc/asound';

    for (const cardName of _listDirNames(asoundPath)) {
        if (!/^card\d+$/.test(cardName))
            continue;

        const cardDirPath = GLib.build_filenamev([asoundPath, cardName]);
        const cardId = _readTextFile(GLib.build_filenamev([cardDirPath, 'id'])).trim();
        if (!cardId)
            continue;

        for (const entry of _alsaHdmiMetadataForCard(cardDirPath, cardId))
            metadata.set(entry.apiAlsaPath, entry);
    }

    return metadata;
}

/**
 * Return live PipeWire audio node metadata keyed by `node.name`.
 *
 * The metadata contains friendly labels such as `node.nick` that GVC does not
 * always surface via `get_description()`, which is useful when GNOME shows a
 * generic label like `HDMI / DisplayPort 1 Output`.
 *
 * @returns {Promise<Map<string, {
 *   mediaClass: string,
 *   nodeName: string,
 *   nodeNick: string,
 *   nodeDescription: string,
 *   deviceProductName: string,
 *   objectPath: string,
 *   apiAlsaPath: string,
 * }>>}
 */
export function getPipeWireAudioNodeMetadata() {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['pw-dump'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (e) {
            reject(e);
            return;
        }

        proc.communicate_utf8_async(null, null, (_proc, res) => {
            try {
                const [, stdout] = _proc.communicate_utf8_finish(res);
                const parsed = parsePwDumpOutput(stdout);
                const metadata = new Map();

                for (const obj of parsed) {
                    const props = obj?.info?.props ?? {};
                    const mediaClass = props['media.class'] ?? '';
                    if (mediaClass !== 'Audio/Sink' && mediaClass !== 'Audio/Source')
                        continue;

                    const nodeName = props['node.name'] ?? '';
                    if (!nodeName)
                        continue;

                    metadata.set(nodeName, {
                        mediaClass,
                        nodeName,
                        nodeNick: props['node.nick'] ?? '',
                        nodeDescription: props['node.description'] ?? '',
                        deviceProductName: props['device.product.name'] ?? '',
                        objectPath: props['object.path'] ?? '',
                        apiAlsaPath: props['api.alsa.path'] ?? '',
                    });
                }

                resolve(metadata);
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ── WirePlumber restart ──────────────────────────────────────────────────────

// Restart WirePlumber. Returns a Promise that resolves when the service
// has restarted. Device re-enumeration is handled by the stream-added signal.
export function restartWirePlumber() {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['systemctl', '--user', 'restart', 'wireplumber'],
                Gio.SubprocessFlags.NONE);
        } catch (e) {
            reject(e);
            return;
        }

        // Bound the wait so a hung systemctl cannot stall the
        // post-restart restore indefinitely.
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15000, () => {
            try {
                proc.force_exit();
            } catch {}
            return GLib.SOURCE_REMOVE;
        });

        proc.wait_async(null, (_proc, res) => {
            GLib.source_remove(timeoutId);
            try {
                _proc.wait_check_finish(res);
                console.log('[ADS] WirePlumber restarted.');
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
}

// ── WirePlumber device disable config ────────────────────────────────────────

const WP_CONF_DIR = GLib.build_filenamev([
    GLib.get_user_config_dir(), 'wireplumber', 'wireplumber.conf.d',
]);

/** Sanitise a stored device identifier into a safe filename fragment. */
function _configPath(deviceKey) {
    return GLib.build_filenamev([
        WP_CONF_DIR, `ads-disable-${sanitizeDeviceKey(deviceKey)}.conf`,
    ]);
}

function _stabilityConfigPath(deviceKey) {
    return GLib.build_filenamev([
        WP_CONF_DIR, `ads-stabilize-${sanitizeDeviceKey(deviceKey)}.conf`,
    ]);
}

function _replaceConfigContentsIfChanged(file, content) {
    if (file.query_exists(null)) {
        const [ok, existingContents] = file.load_contents(null);
        if (ok) {
            const existingText = new TextDecoder().decode(existingContents);
            if (existingText === content)
                return false;
        }
    }

    file.replace_contents(
        new TextEncoder().encode(content),
        null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        null);
    return true;
}

/**
 * Write a WirePlumber SPA-JSON config that sets node.disabled = true for a
 * device matched by its stable node description instead of node.name.
 *
 * @param {string} deviceKey - Stable internal identifier used for the config filename
 * @param {{nodeName?: string, nodeDescription: string, direction: string}} match
 */
export function writeWpDisableConfig(deviceKey, match) {
    const {nodeName = '', nodeDescription, direction} = match ?? {};
    if (!nodeDescription)
        throw new Error('nodeDescription is required for WP disable config');

    const dir = Gio.File.new_for_path(WP_CONF_DIR);
    try {
        dir.make_directory_with_parents(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
            throw e;
    }

    const content = buildWpDisableConfigContent({
        nodeName,
        nodeDescription,
        direction,
    });

    const file = Gio.File.new_for_path(_configPath(deviceKey));
    file.replace_contents(
        new TextEncoder().encode(content),
        null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION,
        null);
    console.log('[ADS] Wrote WP disable config');
}

/**
 * Remove the WirePlumber disable config for a device identifier, re-enabling it.
 */
export function removeWpDisableConfig(deviceKey) {
    const file = Gio.File.new_for_path(_configPath(deviceKey));
    try {
        file.delete(null);
        console.log('[ADS] Removed WP disable config');
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            throw e;
    }
}

/**
 * Write a WirePlumber SPA-JSON config that keeps a sink active and adds
 * ALSA headroom for outputs prone to choppy HDMI / DisplayPort audio.
 *
 * @param {string} deviceKey - Stable internal identifier used for the config filename
 * @param {{nodeName?: string, nodeNick?: string, nodeDescription?: string, direction?: string}} match
 * @returns {boolean} true when the config file was created or updated
 */
export function writeWpStabilityConfig(deviceKey, match) {
    const {
        nodeName = '',
        nodeNick = '',
        nodeDescription = '',
        direction = 'output',
    } = match ?? {};
    if (!nodeNick && !nodeDescription)
        throw new Error('nodeNick or nodeDescription is required for WP stability config');

    const dir = Gio.File.new_for_path(WP_CONF_DIR);
    try {
        dir.make_directory_with_parents(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
            throw e;
    }

    const content = buildWpStabilityConfigContent({
        nodeName,
        nodeNick,
        nodeDescription,
        direction,
    });

    const path = _stabilityConfigPath(deviceKey);
    const file = Gio.File.new_for_path(path);
    const changed = _replaceConfigContentsIfChanged(file, content);
    if (changed)
        console.log('[ADS] Wrote WP stability config');
    return changed;
}

/**
 * Remove the WirePlumber stability config for a device identifier.
 *
 * @returns {boolean} true when an existing config file was removed
 */
export function removeWpStabilityConfig(deviceKey) {
    const path = _stabilityConfigPath(deviceKey);
    const file = Gio.File.new_for_path(path);
    try {
        file.delete(null);
        console.log('[ADS] Removed WP stability config');
        return true;
    } catch (e) {
        if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            return false;
        throw e;
    }
}
