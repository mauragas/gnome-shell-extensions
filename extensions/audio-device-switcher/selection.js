const PREFERRED_SUFFIX = '  (preferred)';
const NORMAL_MENU_LEGEND = '\u2713 current device  \u2022  (preferred) saved target';

export function buildDeviceItemLabel({
    desc,
    isPreferred = false,
    manageMode = false,
    isHidden = false,
    isDisabled = false,
}) {
    if (!manageMode)
        return isPreferred ? `${desc}${PREFERRED_SUFFIX}` : desc;

    let label;
    if (isDisabled)
        label = `\u2718  ${desc}`;
    else if (isHidden)
        label = `\u25CB  ${desc}`;
    else
        label = `\u2713  ${desc}`;

    if (isPreferred)
        label += PREFERRED_SUFFIX;

    return label;
}

export function getNormalMenuLegendLabel() {
    return NORMAL_MENU_LEGEND;
}

function switchDevice(direction, control, dev) {
    if (direction === 'output')
        control?.change_output?.(dev);
    else
        control?.change_input?.(dev);
}

function reapplyCurrentDevice({
    direction,
    stableKey,
    control,
    dev,
    applyPreferredSink,
    applyPreferredSource,
}) {
    if (direction === 'output') {
        if (stableKey && applyPreferredSink)
            applyPreferredSink(stableKey, {force: true});
        else
            control?.change_output?.(dev);
        return;
    }

    if (stableKey && applyPreferredSource)
        applyPreferredSource(stableKey, {force: true});
    else
        control?.change_input?.(dev);
}

function mergeStreamDevices(devices, streams, control) {
    for (const stream of streams ?? []) {
        const dev = control?.lookup_device_from_stream?.(stream) ?? null;
        if (dev)
            devices.set(dev.get_id(), dev);
    }

    return devices;
}

function pruneRemovedDevices(devices, lookupById) {
    if (typeof lookupById !== 'function')
        return devices;

    // Deleting the current key while iterating a Map is well-defined:
    // not-yet-visited keys are still visited, visited ones are not revisited.
    for (const id of devices.keys()) {
        if (!lookupById(id))
            devices.delete(id);
    }

    return devices;
}

/**
 * Rebuild the known-device maps from the mixer control without losing
 * streamless UIDevices.
 *
 * Gvc creates one UIDevice per card port/profile (e.g. a Bluetooth
 * card's "Headset" A2DP output and "Handsfree" HFP output are separate
 * devices), but only the active profile has a sink/source stream.
 * Devices without a stream — like Headset while Handsfree is active —
 * are only reported via output-added/input-added signals, never via
 * get_sinks()/get_sources(). Replacing the maps with stream-derived
 * devices therefore drops them; merging keeps them, and the
 * lookup-by-id prune removes devices the control no longer knows.
 */
export function buildRefreshedDeviceMaps({control, outputDevices, inputDevices} = {}) {
    const nextOutputs = pruneRemovedDevices(
        mergeStreamDevices(new Map(outputDevices), control?.get_sinks?.(), control),
        control?.lookup_output_id?.bind(control)
    );
    const nextInputs = pruneRemovedDevices(
        mergeStreamDevices(new Map(inputDevices), control?.get_sources?.(), control),
        control?.lookup_input_id?.bind(control)
    );

    return {outputDevices: nextOutputs, inputDevices: nextInputs};
}

export function resolveUpdatedDevice({direction, id, deviceMap, control}) {
    const mappedDevice = deviceMap?.get(id) ?? null;
    if (mappedDevice)
        return mappedDevice;

    const lookupDevice = direction === 'output'
        ? control?.lookup_output_id?.bind(control)
        : control?.lookup_input_id?.bind(control);
    const lookedUpDevice = lookupDevice?.(id) ?? null;
    if (lookedUpDevice)
        return lookedUpDevice;

    const defaultStream = direction === 'output'
        ? control?.get_default_sink?.()
        : control?.get_default_source?.();
    if (!defaultStream)
        return null;

    return control?.lookup_device_from_stream?.(defaultStream) ?? null;
}

export function handleDeviceSelection({
    direction,
    dev,
    desc,
    id,
    control,
    isCurrentDevice,
    savePreferredDevice,
    getStableKeyForDevice,
    applyPreferredSink,
    applyPreferredSource,
    log = () => {},
}) {
    if (!dev)
        return {kind: 'noop', stableKey: ''};

    savePreferredDevice(dev, direction);

    const stableKey = getStableKeyForDevice?.(dev, direction) ?? '';
    const isCurrent = isCurrentDevice(dev, direction);
    if (isCurrent) {
        log(`[ADS] ${direction} already active: ${desc} ` +
            `(UIDevice ${id}) — saving as preferred and reapplying`);

        reapplyCurrentDevice({
            direction,
            stableKey,
            control,
            dev,
            applyPreferredSink,
            applyPreferredSource,
        });

        return {kind: 'reapplied-current', stableKey};
    }

    log(`[ADS] Switching ${direction}: ${desc} (UIDevice ${id})`);
    switchDevice(direction, control, dev);

    return {kind: 'switch-requested', stableKey};
}
