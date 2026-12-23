import assert from 'node:assert/strict';
import test from 'node:test';

import {handleDeviceSelection} from '../selection.js';

function getStableKeyForDevice(dev) {
    return dev.key;
}

function createDevice(id, key, label, streamId) {
    const stream = {
        get_id() {
            return streamId;
        },
    };

    return {
        id,
        key,
        label,
        stream,
        get_id() {
            return id;
        },
    };
}

function createHarness() {
    const speaker = createDevice(1, 'name:Speaker', 'Speaker (Laptop)', 101);
    const monitorDevice = createDevice(2, 'name:ExampleMonitor', 'Example Monitor (DP-8)', 202);
    const usbHeadset = createDevice(3, 'name:Example-Headset-USB', 'Example-Headset-USB (USB)', 303);

    const devicesByKey = new Map([
        [speaker.key, speaker],
        [monitorDevice.key, monitorDevice],
        [usbHeadset.key, usbHeadset],
    ]);
    const devicesByStream = new Map([
        [speaker.stream, speaker],
        [monitorDevice.stream, monitorDevice],
        [usbHeadset.stream, usbHeadset],
    ]);

    const state = {
        preferredOutput: speaker.key,
        preferredInput: usbHeadset.key,
        defaultSink: speaker.stream,
        defaultSource: usbHeadset.stream,
        changeOutputCalls: [],
        changeInputCalls: [],
        applyOutputCalls: [],
        applyInputCalls: [],
    };

    const control = {
        change_output(dev) {
            state.changeOutputCalls.push(dev.key);
            state.defaultSink = dev.stream;
        },
        change_input(dev) {
            state.changeInputCalls.push(dev.key);
            state.defaultSource = dev.stream;
        },
        get_default_sink() {
            return state.defaultSink;
        },
        get_default_source() {
            return state.defaultSource;
        },
        lookup_device_from_stream(stream) {
            return devicesByStream.get(stream) ?? null;
        },
    };

    function isCurrentDevice(dev, direction) {
        const currentStream = direction === 'output'
            ? control.get_default_sink()
            : control.get_default_source();
        return currentStream?.get_id() === dev.stream.get_id();
    }

    function savePreferredDevice(dev, direction) {
        if (direction === 'output')
            state.preferredOutput = dev.key;
        else
            state.preferredInput = dev.key;
    }

    function applyPreferredSink(deviceKey, options) {
        state.applyOutputCalls.push({deviceKey, options});
        control.change_output(devicesByKey.get(deviceKey));
    }

    function applyPreferredSource(deviceKey, options) {
        state.applyInputCalls.push({deviceKey, options});
        control.change_input(devicesByKey.get(deviceKey));
    }

    function select(dev, direction) {
        return handleDeviceSelection({
            direction,
            dev,
            desc: dev.label,
            id: dev.id,
            control,
            isCurrentDevice: candidate => isCurrentDevice(candidate, direction),
            savePreferredDevice: candidate => savePreferredDevice(candidate, direction),
            getStableKeyForDevice,
            applyPreferredSink,
            applyPreferredSource,
        });
    }

    return {
        speaker,
        monitorDevice,
        usbHeadset,
        state,
        select,
    };
}

test('output selection can switch from speaker to Monitor and back again', () => {
    const harness = createHarness();

    assert.equal(harness.state.preferredOutput, harness.speaker.key);
    assert.equal(harness.state.defaultSink.get_id(), harness.speaker.stream.get_id());

    const toMonitor = harness.select(harness.monitorDevice, 'output');
    assert.equal(toMonitor.kind, 'switch-requested');
    assert.equal(harness.state.preferredOutput, harness.monitorDevice.key);
    assert.equal(harness.state.defaultSink.get_id(), harness.monitorDevice.stream.get_id());

    const toSpeaker = harness.select(harness.speaker, 'output');
    assert.equal(toSpeaker.kind, 'switch-requested');
    assert.equal(harness.state.preferredOutput, harness.speaker.key);
    assert.equal(harness.state.defaultSink.get_id(), harness.speaker.stream.get_id());

    const backToMonitor = harness.select(harness.monitorDevice, 'output');
    assert.equal(backToMonitor.kind, 'switch-requested');
    assert.equal(harness.state.preferredOutput, harness.monitorDevice.key);
    assert.equal(harness.state.defaultSink.get_id(), harness.monitorDevice.stream.get_id());

    assert.deepEqual(harness.state.changeOutputCalls, [
        harness.monitorDevice.key,
        harness.speaker.key,
        harness.monitorDevice.key,
    ]);
});

test('clicking the already-current Monitor output forces a route reapply', () => {
    const harness = createHarness();

    harness.select(harness.monitorDevice, 'output');
    harness.state.changeOutputCalls = [];

    const result = harness.select(harness.monitorDevice, 'output');
    assert.equal(result.kind, 'reapplied-current');
    assert.equal(harness.state.preferredOutput, harness.monitorDevice.key);
    assert.deepEqual(harness.state.applyOutputCalls, [
        {deviceKey: harness.monitorDevice.key, options: {force: true}},
    ]);
    assert.deepEqual(harness.state.changeOutputCalls, [harness.monitorDevice.key]);
});

test('clicking the already-current input forces a route reapply too', () => {
    const harness = createHarness();

    const result = harness.select(harness.usbHeadset, 'input');
    assert.equal(result.kind, 'reapplied-current');
    assert.equal(harness.state.preferredInput, harness.usbHeadset.key);
    assert.deepEqual(harness.state.applyInputCalls, [
        {deviceKey: harness.usbHeadset.key, options: {force: true}},
    ]);
    assert.deepEqual(harness.state.changeInputCalls, [harness.usbHeadset.key]);
});
