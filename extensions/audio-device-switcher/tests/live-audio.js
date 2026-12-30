import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname} from 'node:path';

function resolveWpctlPath() {
    const candidates = [
        process.env.WPCTL,
        '/usr/bin/wpctl',
        '/bin/wpctl',
        '/usr/local/bin/wpctl',
    ].filter(Boolean);

    for (const candidate of candidates) {
        if (existsSync(candidate))
            return candidate;
    }

    return '/usr/bin/wpctl';
}

function runWpctl(args) {
    // Invoke wpctl by absolute path (never a bare name resolved through
    // PATH) and pin PATH to the wpctl directory plus fixed system
    // directories instead of inheriting a potentially writable/relative
    // PATH from the environment.
    const wpctlPath = resolveWpctlPath();
    return execFileSync(wpctlPath, args, {
        encoding: 'utf8',
        env: {...process.env, PATH: `${dirname(wpctlPath)}:/usr/bin:/bin`},
    });
}

function escapeRegExp(value) {
    return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function stripVolumeSuffix(name) {
    // Remove a trailing " [vol: …]" suffix (wpctl annotates volumes that
    // way) with plain string scans instead of a regex, whose quantified
    // character class backtracked on long device names.
    const trimmed = name.trimEnd();
    const volIndex = trimmed.lastIndexOf('[vol:');
    if (volIndex <= 0 || !trimmed.endsWith(']'))
        return trimmed;

    if (!/\s/.test(trimmed[volIndex - 1]))
        return trimmed;

    const volume = trimmed.slice(volIndex + '[vol:'.length, -1);
    if (!volume || volume.includes(']'))
        return trimmed;

    return trimmed.slice(0, volIndex).trimEnd();
}

function parseStatusEntries(output, sectionName) {
    const entries = [];
    const lines = output.split('\n');
    let inAudioSection = false;
    let currentSection = '';

    for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const trimmed = line.trim();
        if (trimmed === 'Audio') {
            inAudioSection = true;
            currentSection = '';
            continue;
        }

        if (!inAudioSection)
            continue;

        if (trimmed === 'Video' || trimmed === 'Settings')
            break;

        const sectionMatch = trimmed.match(/^[├└]─ (.+):$/u);
        if (sectionMatch) {
            currentSection = sectionMatch[1];
            continue;
        }

        if (currentSection !== sectionName)
            continue;

        // Parse "<ws>│ [<ws>] [*] <id>.<ws+><name>" by index scan, not
        // regex: adjacent `\s*` quantifiers around the optional '*'
        // group backtracked super-linearly on long non-matching lines.
        let rest = line.trimStart();
        if (!rest.startsWith('│'))
            continue;
        rest = rest.slice(1).trimStart();
        let isDefault = false;
        if (rest.startsWith('*')) {
            isDefault = true;
            rest = rest.slice(1).trimStart();
        }
        let digitEnd = 0;
        while (digitEnd < rest.length &&
            rest[digitEnd] >= '0' && rest[digitEnd] <= '9')
            digitEnd++;
        if (digitEnd === 0 || rest[digitEnd] !== '.')
            continue;
        const id = Number.parseInt(rest.slice(0, digitEnd), 10);
        rest = rest.slice(digitEnd + 1);
        if (!rest || !/\s/.test(rest[0]))
            continue;
        const listedName = rest.trimStart();
        if (!listedName)
            continue;

        entries.push({
            id,
            isDefault,
            listedName: stripVolumeSuffix(listedName).trim(),
        });
    }

    return entries;
}

function readInspectProperty(output, propertyName) {
    const pattern = new RegExp(
        String.raw`^\s*\*?\s*${escapeRegExp(propertyName)} = "(.*)"$`,
        'm'
    );
    return output.match(pattern)?.[1] ?? '';
}

function inspectNode(idOrAlias) {
    const output = runWpctl(['inspect', String(idOrAlias)]);
    const id = Number.parseInt(output.match(/^id\s+(\d+),/m)?.[1] ?? '', 10);

    return {
        id: Number.isFinite(id) ? id : null,
        nodeName: readInspectProperty(output, 'node.name'),
        nodeDescription: readInspectProperty(output, 'node.description'),
        mediaClass: readInspectProperty(output, 'media.class'),
        objectPath: readInspectProperty(output, 'object.path'),
    };
}

function createLiveDevice(entry, inspect) {
    const label = inspect.nodeDescription || entry.listedName;
    const key = inspect.nodeName || label || `id:${entry.id}`;

    return {
        id: entry.id,
        key,
        label,
        listedName: entry.listedName,
        nodeName: inspect.nodeName,
        nodeDescription: inspect.nodeDescription,
        mediaClass: inspect.mediaClass,
        objectPath: inspect.objectPath,
        stream: {
            get_id() {
                return entry.id;
            },
        },
    };
}

function detectDefaultNodeId(alias, entries) {
    const inspect = inspectNode(alias);
    if (inspect.id !== null)
        return inspect.id;

    return entries.find(entry => entry.isDefault)?.id ?? null;
}

export function detectLiveAudioEnvironment() {
    const statusOutput = runWpctl(['status', '--name']);
    const outputEntries = parseStatusEntries(statusOutput, 'Sinks');
    const inputEntries = parseStatusEntries(statusOutput, 'Sources');
    const outputs = outputEntries.map(entry => createLiveDevice(entry, inspectNode(entry.id)));
    const inputs = inputEntries.map(entry => createLiveDevice(entry, inspectNode(entry.id)));
    const defaultOutputId = detectDefaultNodeId('@DEFAULT_AUDIO_SINK@', outputEntries);
    const defaultInputId = detectDefaultNodeId('@DEFAULT_AUDIO_SOURCE@', inputEntries);

    return {
        outputs,
        inputs,
        defaultOutput: outputs.find(device => device.id === defaultOutputId) ?? null,
        defaultInput: inputs.find(device => device.id === defaultInputId) ?? null,
    };
}

export function pickAlternateDevice(devices, currentDevice) {
    if (!currentDevice)
        return null;

    return devices.find(device => device.id !== currentDevice.id) ?? null;
}

function setDefaultNode(id) {
    runWpctl(['set-default', String(id)]);
}

function refreshLiveEnvironment() {
    return detectLiveAudioEnvironment();
}

function getStableKeyForLiveDevice(dev) {
    return dev.key;
}

function restoreLiveDefaults(defaultOutput, defaultInput) {
    if (defaultOutput)
        setDefaultNode(defaultOutput.id);
    if (defaultInput)
        setDefaultNode(defaultInput.id);
}

export function findSwitchableAlternateDevice(direction, devices, currentDevice) {
    const originalEnvironment = refreshLiveEnvironment();
    const originalOutput = originalEnvironment.defaultOutput;
    const originalInput = originalEnvironment.defaultInput;

    for (const candidate of devices) {
        if (!currentDevice || candidate.id === currentDevice.id)
            continue;

        try {
            setDefaultNode(candidate.id);
            const currentEnvironment = refreshLiveEnvironment();
            const selectedDevice = direction === 'output'
                ? currentEnvironment.defaultOutput
                : currentEnvironment.defaultInput;
            if (selectedDevice?.id === candidate.id)
                return candidate;
        } finally {
            restoreLiveDefaults(originalOutput, originalInput);
        }
    }

    return null;
}

export function createLiveAudioHarness() {
    const state = {
        preferredOutput: '',
        preferredInput: '',
        applyOutputCalls: [],
        applyInputCalls: [],
        changeOutputCalls: [],
        changeInputCalls: [],
    };

    function getCurrentDevice(direction) {
        const liveEnvironment = refreshLiveEnvironment();
        return direction === 'output'
            ? liveEnvironment.defaultOutput
            : liveEnvironment.defaultInput;
    }

    const control = {
        change_output(dev) {
            state.changeOutputCalls.push(dev.key);
            setDefaultNode(dev.id);
        },
        change_input(dev) {
            state.changeInputCalls.push(dev.key);
            setDefaultNode(dev.id);
        },
    };

    function savePreferredDevice(dev, direction) {
        if (direction === 'output')
            state.preferredOutput = dev.key;
        else
            state.preferredInput = dev.key;
    }

    function findDeviceByKey(direction, deviceKey) {
        const liveEnvironment = refreshLiveEnvironment();
        const devices = direction === 'output'
            ? liveEnvironment.outputs
            : liveEnvironment.inputs;
        return devices.find(device => device.key === deviceKey) ?? null;
    }

    function applyPreferredSink(deviceKey, options) {
        state.applyOutputCalls.push({deviceKey, options});
        const device = findDeviceByKey('output', deviceKey);
        if (!device)
            throw new Error(`Unable to find live output for key: ${deviceKey}`);
        control.change_output(device);
    }

    function applyPreferredSource(deviceKey, options) {
        state.applyInputCalls.push({deviceKey, options});
        const device = findDeviceByKey('input', deviceKey);
        if (!device)
            throw new Error(`Unable to find live input for key: ${deviceKey}`);
        control.change_input(device);
    }

    function isCurrentDevice(dev, direction) {
        return getCurrentDevice(direction)?.id === dev.id;
    }

    return {
        state,
        refresh: refreshLiveEnvironment,
        control,
        savePreferredDevice,
        getStableKeyForDevice: getStableKeyForLiveDevice,
        applyPreferredSink,
        applyPreferredSource,
        isCurrentDevice,
        restoreDefaults: restoreLiveDefaults,
        getCurrentDevice,
    };
}
