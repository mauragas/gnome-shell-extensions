import assert from 'node:assert/strict';
import test from 'node:test';

import {
    buildDeviceItemLabel,
    buildRefreshedDeviceMaps,
    getNormalMenuLegendLabel,
    handleDeviceSelection,
    resolveUpdatedDevice,
} from '../selection.js';

test('normal menu labels append preferred suffix explicitly', () => {
    assert.equal(buildDeviceItemLabel({desc: 'Speaker'}), 'Speaker');
    assert.equal(
        buildDeviceItemLabel({desc: 'Speaker', isPreferred: true}),
        'Speaker  (preferred)'
    );
});

test('manage-mode labels reflect visibility state and preferred suffix', () => {
    assert.equal(
        buildDeviceItemLabel({desc: 'Monitor', manageMode: true}),
        '✓  Monitor'
    );
    assert.equal(
        buildDeviceItemLabel({desc: 'Monitor', manageMode: true, isHidden: true}),
        '○  Monitor'
    );
    assert.equal(
        buildDeviceItemLabel({desc: 'Monitor', manageMode: true, isDisabled: true, isPreferred: true}),
        '✘  Monitor  (preferred)'
    );
});

test('normal menu legend text is explicit about current vs preferred state', () => {
    assert.equal(
        getNormalMenuLegendLabel(),
        '✓ current device  •  (preferred) saved target'
    );
});

test('resolveUpdatedDevice prefers cached device map then lookup and default-stream fallback', () => {
    const mapped = {name: 'mapped'};
    const lookedUp = {name: 'lookup'};
    const fallback = {name: 'fallback'};
    const defaultSink = {id: 'sink'};

    assert.equal(resolveUpdatedDevice({
        direction: 'output',
        id: 4,
        deviceMap: new Map([[4, mapped]]),
        control: {
            lookup_output_id() {
                return lookedUp;
            },
            get_default_sink() {
                return defaultSink;
            },
            lookup_device_from_stream() {
                return fallback;
            },
        },
    }), mapped);

    assert.equal(resolveUpdatedDevice({
        direction: 'output',
        id: 7,
        deviceMap: new Map(),
        control: {
            lookup_output_id(requestedId) {
                return requestedId === 7 ? lookedUp : null;
            },
            get_default_sink() {
                return defaultSink;
            },
            lookup_device_from_stream() {
                return fallback;
            },
        },
    }), lookedUp);

    assert.equal(resolveUpdatedDevice({
        direction: 'output',
        id: 9,
        deviceMap: new Map(),
        control: {
            lookup_output_id() {
                return null;
            },
            get_default_sink() {
                return defaultSink;
            },
            lookup_device_from_stream(stream) {
                return stream === defaultSink ? fallback : null;
            },
        },
    }), fallback);
});

test('current output selection saves preference and reapplies routing', () => {
    const device = {id: 11};
    const saved = [];
    const applied = [];
    const changed = [];

    const result = handleDeviceSelection({
        direction: 'output',
        dev: device,
        desc: 'Example Monitor (DP-8)',
        id: 11,
        control: {
            change_output(dev) {
                changed.push(dev);
            },
        },
        isCurrentDevice() {
            return true;
        },
        savePreferredDevice(dev, direction) {
            saved.push({dev, direction});
        },
        getStableKeyForDevice() {
            return 'name:ExampleMonitor';
        },
        applyPreferredSink(deviceKey, options) {
            applied.push({deviceKey, options});
        },
    });

    assert.deepEqual(saved, [{dev: device, direction: 'output'}]);
    assert.deepEqual(applied, [{deviceKey: 'name:ExampleMonitor', options: {force: true}}]);
    assert.deepEqual(changed, []);
    assert.deepEqual(result, {kind: 'reapplied-current', stableKey: 'name:ExampleMonitor'});
});

test('device refresh keeps streamless Headset device alongside Handsfree sink', () => {
    // A Bluetooth card exposes one UIDevice per profile port. While the
    // HFP profile is active only the Handsfree (SCO) sink stream exists;
    // the Headset (A2DP) UIDevice has no stream yet, so it can only be
    // discovered via the output-added signal. Refreshing from streams
    // alone must not drop it, or selecting Headset becomes impossible
    // and a saved "Headset" preference never matches any live device.
    const headset = {get_id: () => 16};
    const handsfree = {get_id: () => 18};
    const handsfreeInput = {get_id: () => 17};
    const mic = {get_id: () => 10};

    const {outputDevices, inputDevices} = buildRefreshedDeviceMaps({
        control: {
            get_sinks: () => [{id: 'handsfree-sink'}],
            get_sources: () => [{id: 'handsfree-source'}],
            lookup_device_from_stream(stream) {
                return stream.id === 'handsfree-sink' ? handsfree : handsfreeInput;
            },
            lookup_output_id: id => [headset, handsfree].find(dev => dev.get_id() === id) ?? null,
            lookup_input_id: id => [handsfreeInput, mic].find(dev => dev.get_id() === id) ?? null,
        },
        outputDevices: new Map([[16, headset]]),
        inputDevices: new Map([[10, mic]]),
    });

    assert.deepEqual([...outputDevices.keys()].sort((a, b) => a - b), [16, 18]);
    assert.deepEqual([...inputDevices.keys()].sort((a, b) => a - b), [10, 17]);
});

test('device refresh seeds stream-backed devices and prunes removed ones', () => {
    const speaker = {get_id: () => 4};
    const removedDock = {get_id: () => 14};

    const {outputDevices, inputDevices} = buildRefreshedDeviceMaps({
        control: {
            get_sinks: () => [{id: 'speaker-sink'}],
            get_sources: () => [],
            lookup_device_from_stream: () => speaker,
            lookup_output_id: id => (id === 4 ? speaker : null),
            lookup_input_id: () => null,
        },
        outputDevices: new Map([[14, removedDock]]),
        inputDevices: new Map(),
    });

    assert.deepEqual([...outputDevices.keys()], [4]);
    assert.deepEqual([...inputDevices.keys()], []);
});

test('device refresh tolerates controls without device lookup helpers', () => {
    const headset = {get_id: () => 16};

    const {outputDevices} = buildRefreshedDeviceMaps({
        control: {
            get_sinks: () => [],
            get_sources: () => [],
            lookup_device_from_stream: () => null,
        },
        outputDevices: new Map([[16, headset]]),
        inputDevices: new Map(),
    });

    assert.deepEqual([...outputDevices.keys()], [16]);
});

test('non-current input selection saves preference and switches input directly', () => {
    const device = {id: 22};
    const saved = [];
    const changed = [];

    const result = handleDeviceSelection({
        direction: 'input',
        dev: device,
        desc: 'Example-Headset-USB (USB)',
        id: 22,
        control: {
            change_input(dev) {
                changed.push(dev);
            },
        },
        isCurrentDevice() {
            return false;
        },
        savePreferredDevice(dev, direction) {
            saved.push({dev, direction});
        },
        getStableKeyForDevice() {
            return 'name:Example-Headset-USB';
        },
    });

    assert.deepEqual(saved, [{dev: device, direction: 'input'}]);
    assert.deepEqual(changed, [device]);
    assert.deepEqual(result, {
        kind: 'switch-requested',
        stableKey: 'name:Example-Headset-USB',
    });
});
