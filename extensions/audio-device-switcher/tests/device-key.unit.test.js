import assert from 'node:assert/strict';
import test from 'node:test';

import {
    decodeStoredValue,
    formatStoredDeviceValue,
    guessLegacyPortLabel,
    humanizeStoredDeviceKey,
    isLegacyPortBasedKey,
    legacyNodeToken,
    looksLikeLegacyNodeName,
    makeStableKey,
    parseStoredKey,
} from '../device-key.js';

test('makeStableKey and parseStoredKey round-trip encoded values', () => {
    const key = makeStableKey([
        ['name', 'Example Monitor'],
        ['origin', 'Example Dock / USB-C'],
        ['port', '[Out] HDMI 1'],
    ]);

    assert.equal(
        key,
        'name:Example%20Monitor;origin:Example%20Dock%20%2F%20USB-C;port:%5BOut%5D%20HDMI%201'
    );
    assert.deepEqual(parseStoredKey(key), new Map([
        ['name', 'Example Monitor'],
        ['origin', 'Example Dock / USB-C'],
        ['port', '[Out] HDMI 1'],
    ]));
});

test('parseStoredKey keeps raw values when decodeURIComponent fails', () => {
    const parsed = parseStoredKey('name:%E0%A4%A;origin:Example%20Dock');

    assert.equal(parsed.get('name'), '%E0%A4%A');
    assert.equal(parsed.get('origin'), 'Example Dock');
});

test('legacy node helpers recognize and normalize legacy PipeWire node names', () => {
    const legacyNodeName = 'alsa_output.example-device__hw_example_1__sink';

    assert.equal(looksLikeLegacyNodeName(legacyNodeName), true);
    assert.equal(looksLikeLegacyNodeName('name:Example%20Monitor'), false);
    assert.equal(
        legacyNodeToken(legacyNodeName),
        'alsa_output.example-device::1::sink'
    );
});

test('guessLegacyPortLabel derives output and input port labels from safe descriptions', () => {
    assert.equal(guessLegacyPortLabel({
        direction: 'output',
        streamDescription: 'HDMI / DisplayPort 1 Output',
    }), '[Out] HDMI 1');

    assert.equal(guessLegacyPortLabel({
        direction: 'output',
        nodeDescription: 'Example GPU High Definition Audio Controller HDMI / DisplayPort 3 Output',
    }), '[Out] HDMI 3');

    assert.equal(guessLegacyPortLabel({
        direction: 'input',
        streamDescription: 'Headphones Stereo Microphone',
    }), '[In] Headphones Stereo Microphone');

    assert.equal(guessLegacyPortLabel({
        direction: 'output',
        streamDescription: 'Example Monitor',
    }), '');
});

test('isLegacyPortBasedKey identifies old HDMI and input port keys by direction', () => {
    const outputKey = makeStableKey([
        ['sysfs', '/devices/platform/example-audio'],
        ['port', '[Out] HDMI 1'],
    ]);
    const inputKey = makeStableKey([
        ['sysfs', '/devices/platform/example-audio'],
        ['port', '[In] Headphones Stereo Microphone'],
    ]);

    assert.equal(isLegacyPortBasedKey(outputKey, 'output'), true);
    assert.equal(isLegacyPortBasedKey(outputKey, 'input'), false);
    assert.equal(isLegacyPortBasedKey(inputKey, 'input'), true);
});

test('humanizeStoredDeviceKey prefers descriptions and readable tokens', () => {
    assert.equal(
        humanizeStoredDeviceKey('desc:Example%20Monitor'),
        'Example Monitor'
    );
    assert.equal(
        humanizeStoredDeviceKey('origin:Example%20Dock;port:%5BOut%5D%20HDMI%201'),
        'Example Dock — HDMI 1'
    );
    assert.equal(
        humanizeStoredDeviceKey('name:Example-Headset-USB'),
        'Example Headset USB'
    );
});

test('formatStoredDeviceValue prefers persisted descriptions for disabled entries', () => {
    assert.equal(
        formatStoredDeviceValue('name:Example%20Monitor|Example Monitor'),
        'Example Monitor'
    );
    assert.equal(formatStoredDeviceValue(''), '(none)');
    assert.equal(decodeStoredValue('Example%20Dock%20%2F%20USB-C'), 'Example Dock / USB-C');
});
