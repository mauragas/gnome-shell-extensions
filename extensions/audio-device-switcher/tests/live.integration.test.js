import assert from 'node:assert/strict';
import test from 'node:test';

import {handleDeviceSelection} from '../selection.js';
import {
    createLiveAudioHarness,
    detectLiveAudioEnvironment,
    findSwitchableAlternateDevice,
} from './live-audio.js';

const runLiveAudioTests = process.env.ADS_REAL_AUDIO_TESTS === '1';
let liveEnvironment = null;
let liveEnvironmentError = null;

try {
    liveEnvironment = detectLiveAudioEnvironment();
} catch (error) {
    liveEnvironmentError = error;
}

let baseLiveSkipReason = '';
if (runLiveAudioTests) {
    if (liveEnvironmentError)
        baseLiveSkipReason = `Live audio detection failed: ${liveEnvironmentError.message}`;
} else {
    baseLiveSkipReason = 'Set ADS_REAL_AUDIO_TESTS=1 to run live-device audio tests';
}

const liveOutputSwitchSkipReason = baseLiveSkipReason ||
    (liveEnvironment?.outputs.length < 2 ? 'Need at least two live outputs' : '');
const liveInputSwitchSkipReason = baseLiveSkipReason ||
    (liveEnvironment?.inputs.length < 2 ? 'Need at least two live inputs' : '');

function getTestOptions(skipReason = '') {
    return skipReason
        ? {concurrency: false, skip: skipReason}
        : {concurrency: false};
}

function selectLiveDevice(harness, device, direction) {
    return handleDeviceSelection({
        direction,
        dev: device,
        desc: device.label,
        id: device.id,
        control: harness.control,
        isCurrentDevice: candidate => harness.isCurrentDevice(candidate, direction),
        savePreferredDevice: candidate => harness.savePreferredDevice(candidate, direction),
        getStableKeyForDevice: harness.getStableKeyForDevice,
        applyPreferredSink: harness.applyPreferredSink,
        applyPreferredSource: harness.applyPreferredSource,
    });
}

test('live preflight detects currently available real audio devices before running scenarios',
    getTestOptions(baseLiveSkipReason), t => {
    const outputs = liveEnvironment.outputs.map(device => `${device.id}:${device.label}`);
    const inputs = liveEnvironment.inputs.map(device => `${device.id}:${device.label}`);
    t.diagnostic(`Detected outputs: ${outputs.join(', ') || 'none'}`);
    t.diagnostic(`Detected inputs: ${inputs.join(', ') || 'none'}`);

    assert.ok(liveEnvironment.outputs.length >= 1, 'Expected at least one live output');
    assert.ok(liveEnvironment.inputs.length >= 1, 'Expected at least one live input');
    assert.ok(liveEnvironment.defaultOutput, 'Expected a live default output');
    assert.ok(liveEnvironment.defaultInput, 'Expected a live default input');
});

test('live current output reapply uses the detected default output device',
    getTestOptions(baseLiveSkipReason), t => {
    const harness = createLiveAudioHarness();
    const initial = harness.refresh();
    t.after(() => harness.restoreDefaults(initial.defaultOutput, initial.defaultInput));

    const result = selectLiveDevice(harness, initial.defaultOutput, 'output');
    const after = harness.refresh();

    assert.equal(result.kind, 'reapplied-current');
    assert.equal(after.defaultOutput?.id, initial.defaultOutput.id);
    assert.equal(harness.state.preferredOutput, initial.defaultOutput.key);
    assert.deepEqual(harness.state.applyOutputCalls, [{
        deviceKey: initial.defaultOutput.key,
        options: {force: true},
    }]);
});

test('live outputs switch to an alternate detected device and back to the original default',
    getTestOptions(liveOutputSwitchSkipReason), t => {
    const harness = createLiveAudioHarness();
    const initial = harness.refresh();
    t.after(() => harness.restoreDefaults(initial.defaultOutput, initial.defaultInput));
    const alternateOutput = findSwitchableAlternateDevice(
        'output',
        initial.outputs,
        initial.defaultOutput
    );
    if (!alternateOutput)
        t.skip('No switchable alternate live output available');
    t.diagnostic(`Switching output from ${initial.defaultOutput.label} to ${alternateOutput.label}`);

    const toAlternate = selectLiveDevice(harness, alternateOutput, 'output');
    const afterAlternate = harness.refresh();
    assert.equal(toAlternate.kind, 'switch-requested');
    assert.equal(afterAlternate.defaultOutput?.id, alternateOutput.id);
    assert.equal(harness.state.preferredOutput, alternateOutput.key);

    const backToOriginal = selectLiveDevice(harness, initial.defaultOutput, 'output');
    const afterRestore = harness.refresh();
    assert.equal(backToOriginal.kind, 'switch-requested');
    assert.equal(afterRestore.defaultOutput?.id, initial.defaultOutput.id);
    assert.equal(harness.state.preferredOutput, initial.defaultOutput.key);
});

test('live current input reapply uses the detected default input device',
    getTestOptions(baseLiveSkipReason), t => {
    const harness = createLiveAudioHarness();
    const initial = harness.refresh();
    t.after(() => harness.restoreDefaults(initial.defaultOutput, initial.defaultInput));

    const result = selectLiveDevice(harness, initial.defaultInput, 'input');
    const after = harness.refresh();

    assert.equal(result.kind, 'reapplied-current');
    assert.equal(after.defaultInput?.id, initial.defaultInput.id);
    assert.equal(harness.state.preferredInput, initial.defaultInput.key);
    assert.deepEqual(harness.state.applyInputCalls, [{
        deviceKey: initial.defaultInput.key,
        options: {force: true},
    }]);
});

test('live inputs switch to an alternate detected device and back to the original default',
    getTestOptions(liveInputSwitchSkipReason), t => {
    const harness = createLiveAudioHarness();
    const initial = harness.refresh();
    t.after(() => harness.restoreDefaults(initial.defaultOutput, initial.defaultInput));
    const alternateInput = findSwitchableAlternateDevice(
        'input',
        initial.inputs,
        initial.defaultInput
    );
    if (!alternateInput)
        t.skip('No switchable alternate live input available');
    t.diagnostic(`Switching input from ${initial.defaultInput.label} to ${alternateInput.label}`);

    const toAlternate = selectLiveDevice(harness, alternateInput, 'input');
    const afterAlternate = harness.refresh();
    assert.equal(toAlternate.kind, 'switch-requested');
    assert.equal(afterAlternate.defaultInput?.id, alternateInput.id);
    assert.equal(harness.state.preferredInput, alternateInput.key);

    const backToOriginal = selectLiveDevice(harness, initial.defaultInput, 'input');
    const afterRestore = harness.refresh();
    assert.equal(backToOriginal.kind, 'switch-requested');
    assert.equal(afterRestore.defaultInput?.id, initial.defaultInput.id);
    assert.equal(harness.state.preferredInput, initial.defaultInput.key);
});
