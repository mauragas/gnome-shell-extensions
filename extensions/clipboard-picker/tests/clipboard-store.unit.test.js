import test from 'node:test';
import assert from 'node:assert/strict';

import {
    MAX_ITEM_BYTES,
    MAX_HISTORY_MAX_AGE_HOURS,
    MS_PER_HOUR,
    applyHistoryCleanup,
    clampHistoryLimit,
    clampHistoryMaxAgeHours,
    countExpiredHistory,
    describeHistoryMaxAge,
    pruneExpiredHistory,
    emptyState,
    deserialize,
    serialize,
    normalizeText,
    shouldRecord,
    addToHistory,
    pinByText,
    pinHistoryEntry,
    unpinByText,
    togglePinByText,
    isFavorite,
    removeEntry,
    moveFavorite,
    updateFavorite,
    wipeHistory,
    wipeFavorites,
    favoritesFirst,
    computeCursorPanelPosition,
    computeAnchoredPanelPosition,
    searchEntries,
    entrySnippet,
    entryTitle,
    SYNC_FILE_NAME,
    decideSyncTarget,
    expandHomePath,
    isPlausibleAccelerator,
    resolveSyncPath,
    sanitizeSettingsSnapshot,
    parseSyncFile,
} from '../lib/clipboard-store.js';

function ids(prefix = 'id') {
    let n = 0;
    return () => `${prefix}-${++n}`;
}

test('clampHistoryLimit bounds values and falls back to the default', () => {
    assert.equal(clampHistoryLimit(100), 100);
    assert.equal(clampHistoryLimit(5), 10);
    assert.equal(clampHistoryLimit(9999), 500);
    assert.equal(clampHistoryLimit('nope'), 100);
    assert.equal(clampHistoryLimit(undefined), 100);
});

test('clampHistoryMaxAgeHours bounds values and falls back to disabled', () => {
    assert.equal(clampHistoryMaxAgeHours(0), 0);
    assert.equal(clampHistoryMaxAgeHours(6), 6);
    assert.equal(clampHistoryMaxAgeHours(24), 24);
    assert.equal(clampHistoryMaxAgeHours(-5), 0);
    assert.equal(clampHistoryMaxAgeHours(999999), MAX_HISTORY_MAX_AGE_HOURS);
    assert.equal(clampHistoryMaxAgeHours(1.9), 1);
    assert.equal(clampHistoryMaxAgeHours('nope'), 0);
    assert.equal(clampHistoryMaxAgeHours(undefined), 0);
});

test('describeHistoryMaxAge renders hours and days', () => {
    assert.equal(describeHistoryMaxAge(0), 'Never');
    assert.equal(describeHistoryMaxAge(1), '1 hour');
    assert.equal(describeHistoryMaxAge(6), '6 hours');
    assert.equal(describeHistoryMaxAge(23), '23 hours');
    assert.equal(describeHistoryMaxAge(24), '1 day');
    assert.equal(describeHistoryMaxAge(48), '2 days');
    assert.equal(describeHistoryMaxAge(30 * 24), '30 days');
    assert.equal(describeHistoryMaxAge(25), '25 hours');
    assert.equal(describeHistoryMaxAge('nope'), 'Never');
});

test('pruneExpiredHistory removes entries older than the max age only', () => {
    const state = emptyState();
    const opts = {idFactory: ids()};
    const now = 100 * MS_PER_HOUR;
    addToHistory(state, 'old', {...opts, now: now - 8 * MS_PER_HOUR});
    addToHistory(state, 'edge', {...opts, now: now - 7 * MS_PER_HOUR});
    addToHistory(state, 'fresh', {...opts, now: now - 1 * MS_PER_HOUR});
    pinByText(state, 'old', {...opts, now});

    // 0 = disabled: nothing is removed, however old.
    assert.equal(pruneExpiredHistory(state, {now, maxAgeHours: 0}), 0);
    assert.equal(state.history.length, 3);

    // Exactly at the limit is not "older than" the limit: kept.
    assert.equal(countExpiredHistory(state, {now, maxAgeHours: 7}), 1);
    assert.equal(state.history.length, 3, 'counting does not mutate');
    assert.equal(pruneExpiredHistory(state, {now, maxAgeHours: 7}), 1);
    assert.deepEqual(state.history.map(e => e.text).sort(),
        ['edge', 'fresh']);
    // The expired history copy is gone, but the favorite survives.
    assert.deepEqual(state.favorites.map(e => e.text), ['old']);

    // A larger limit prunes nothing further at the same instant.
    assert.equal(pruneExpiredHistory(state, {now, maxAgeHours: 24 * 30}), 0);
});

test('pruneExpiredHistory treats unknown-age entries as expired', () => {
    const state = emptyState();
    state.history = [
        {id: 'legacy', text: 'legacy', label: '', createdAt: 0, pinnedAt: null},
    ];
    const now = 1000 * MS_PER_HOUR;
    assert.equal(countExpiredHistory(state, {now, maxAgeHours: 24}), 1);
    assert.equal(pruneExpiredHistory(state, {now, maxAgeHours: 24}), 1);
    assert.equal(state.history.length, 0);
});

test('applyHistoryCleanup: clear-on-startup wins over age pruning', () => {
    const state = emptyState();
    const opts = {idFactory: ids()};
    addToHistory(state, 'hist', {...opts, now: 1});
    pinByText(state, 'fav', {...opts, now: 1});

    const cleared = applyHistoryCleanup(state,
        {now: 2, maxAgeHours: 0, clearOnStartup: true});
    assert.deepEqual(cleared, {removed: 1, clearedAll: true});
    assert.equal(state.history.length, 0);
    assert.equal(state.favorites.length, 1, 'favorites are kept');

    addToHistory(state, 'again', {...opts, now: 1});
    const untouched = applyHistoryCleanup(state,
        {now: 2, maxAgeHours: 0, clearOnStartup: false});
    assert.deepEqual(untouched, {removed: 0, clearedAll: false});
    assert.equal(state.history.length, 1);
});

test('normalizeText unifies line endings and rejects non-strings', () => {
    assert.equal(normalizeText('a\r\nb\rc\n'), 'a\nb\nc\n');
    assert.equal(normalizeText('  indented  '), '  indented  ');
    assert.equal(normalizeText(null), '');
    assert.equal(normalizeText(42), '');
});

test('shouldRecord applies empty, size, lock, sensitivity, and self-copy guards', () => {
    assert.deepEqual(shouldRecord('hello'),
        {ok: true, reason: null, text: 'hello'});
    assert.equal(shouldRecord('').reason, 'empty');
    assert.equal(shouldRecord('   \n ').reason, 'empty');
    assert.equal(shouldRecord('x', {locked: true}).reason, 'locked');
    assert.equal(shouldRecord('x', {sensitive: true}).reason, 'sensitive');
    assert.equal(shouldRecord('x', {selfCopy: true}).reason, 'self-copy');
    assert.equal(shouldRecord('x', {historyEnabled: false}).reason,
        'history-disabled');
    assert.equal(shouldRecord('x'.repeat(MAX_ITEM_BYTES + 1)).reason,
        'too-large');
    assert.equal(shouldRecord('same', {currentText: 'same'}).reason,
        'duplicate');
    assert.equal(shouldRecord('same', {currentText: 'other'}).ok, true);
});

test('addToHistory prepends new entries and dedupes by moving to top', () => {
    const state = emptyState();
    const opts = {now: 1000, idFactory: ids()};

    const first = addToHistory(state, 'alpha', opts);
    assert.equal(first.added, true);
    addToHistory(state, 'beta', {...opts, now: 2000});
    assert.deepEqual(state.history.map(e => e.text), ['beta', 'alpha']);

    const again = addToHistory(state, 'alpha', {...opts, now: 3000});
    assert.equal(again.added, true);
    assert.equal(again.entry.id, first.entry.id);
    assert.equal(state.history.length, 2);
    assert.deepEqual(state.history.map(e => e.text), ['alpha', 'beta']);
    assert.equal(state.history[0].createdAt, 3000);
});

test('addToHistory rejects guarded text without mutating state', () => {
    const state = emptyState();
    assert.equal(addToHistory(state, '').added, false);
    assert.equal(addToHistory(state, 'x', {locked: true}).added, false);
    assert.equal(addToHistory(state, 'y', {historyEnabled: false}).added, false);
    assert.equal(state.history.length, 0);
});

test('history cap evicts the oldest non-favorite entry first', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), historyLimit: 10};
    for (let i = 0; i < 10; i++)
        addToHistory(state, `item-${i}`, {...opts, now: i});
    // history is newest-first: item-9 ... item-0. Pin the oldest.
    pinByText(state, 'item-0', {...opts, now: 100});

    addToHistory(state, 'item-10', {...opts, now: 11});
    const texts = state.history.map(e => e.text);
    assert.equal(texts.length, 10);
    assert.equal(texts[0], 'item-10');
    assert.ok(!texts.includes('item-1'), 'next-oldest non-favorite evicted');
    assert.ok(texts.includes('item-0'), 'favorited entry spared');
});

test('pinByText and pinHistoryEntry create favorites at the front', () => {
    const state = emptyState();
    const opts = {idFactory: ids()};

    addToHistory(state, 'from history', {...opts, now: 1});
    const historyEntry = state.history[0];
    const pinned = pinHistoryEntry(state, historyEntry.id, {...opts, now: 2});
    assert.equal(pinned.pinned, true);
    assert.equal(state.favorites.length, 1);
    assert.equal(state.favorites[0].text, 'from history');
    assert.equal(state.favorites[0].pinnedAt, 2);
    assert.ok(isFavorite(state, 'from history'));

    pinByText(state, 'manual favorite', {...opts, now: 3, label: 'My label'});
    assert.deepEqual(state.favorites.map(e => e.text),
        ['manual favorite', 'from history']);
    assert.equal(state.favorites[0].label, 'My label');

    // Re-pinning updates the label and moves to front without duplicating.
    pinByText(state, 'from history', {...opts, now: 4, label: 'Now labeled'});
    assert.equal(state.favorites.length, 2);
    assert.equal(state.favorites[0].text, 'from history');
    assert.equal(state.favorites[0].label, 'Now labeled');

    assert.equal(pinHistoryEntry(state, 'missing-id', opts).pinned, false);
    assert.equal(pinByText(state, '   ', opts).pinned, false);
});

test('unpinByText and togglePinByText round-trip', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 1};

    assert.equal(togglePinByText(state, 'text', opts).pinned, true);
    assert.ok(isFavorite(state, 'text'));
    assert.equal(togglePinByText(state, 'text', opts).pinned, false);
    assert.ok(!isFavorite(state, 'text'));

    pinByText(state, 'text', opts);
    assert.equal(unpinByText(state, 'text'), true);
    assert.equal(unpinByText(state, 'text'), false);
});

test('removeEntry and moveFavorite operate on the requested list', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 1};
    pinByText(state, 'one', opts);
    pinByText(state, 'two', opts);
    pinByText(state, 'three', opts);
    addToHistory(state, 'hist', opts);

    const favIds = state.favorites.map(e => e.id); // three, two, one
    assert.equal(moveFavorite(state, favIds[2], -1), true);
    assert.deepEqual(state.favorites.map(e => e.text),
        ['three', 'one', 'two']);
    assert.equal(moveFavorite(state, favIds[2], -1), true);
    assert.deepEqual(state.favorites.map(e => e.text),
        ['one', 'three', 'two']);
    assert.equal(moveFavorite(state, favIds[2], -1), false,
        'front entry cannot move up');
    assert.equal(moveFavorite(state, 'missing', 1), false);

    const historyId = state.history[0].id;
    assert.equal(removeEntry(state, 'history', historyId), true);
    assert.equal(state.history.length, 0);
    assert.equal(state.favorites.length, 3, 'history delete spares favorites');
    assert.equal(removeEntry(state, 'favorites', 'missing'), false);
});

test('updateFavorite edits label/text and rejects collisions', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 1};
    pinByText(state, 'first', opts);
    pinByText(state, 'second', opts);
    const [second, first] = state.favorites;

    assert.equal(updateFavorite(state, first.id, {label: 'First!'}), true);
    assert.equal(first.label, 'First!');
    assert.equal(updateFavorite(state, first.id, {text: 'edited'}), true);
    assert.equal(first.text, 'edited');
    assert.equal(updateFavorite(state, first.id, {text: 'second'}), false);
    assert.equal(first.text, 'edited', 'colliding edit rejected wholesale');
    assert.equal(
        updateFavorite(state, first.id, {text: 'second', label: 'SNEAKY'}),
        false);
    assert.equal(first.label, 'First!',
        'rejected edit must not partially apply the label either');
    assert.equal(updateFavorite(state, first.id, {text: '  '}), false);
    assert.equal(updateFavorite(state, 'missing', {label: 'x'}), false);
    assert.equal(second.text, 'second');
});

test('wipeHistory leaves favorites; wipeFavorites leaves history', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 1};
    addToHistory(state, 'hist', opts);
    pinByText(state, 'fav', opts);

    wipeHistory(state);
    assert.equal(state.history.length, 0);
    assert.equal(state.favorites.length, 1);

    addToHistory(state, 'hist2', opts);
    wipeFavorites(state);
    assert.equal(state.favorites.length, 0);
    assert.equal(state.history.length, 1);
});

test('favoritesFirst surfaces favorites on top, stably', () => {
    const mk = text => ({id: text, text, label: '', createdAt: 0, pinnedAt: null});
    const entries = [mk('newest'), mk('fav-b'), mk('middle'), mk('fav-a')];
    const favorites = [mk('fav-a'), mk('fav-b')];

    assert.deepEqual(
        favoritesFirst(entries, favorites).map(e => e.text),
        ['fav-b', 'fav-a', 'newest', 'middle'],
        'favorites keep their relative order and come first');
    assert.deepEqual(favoritesFirst(entries, []).map(e => e.text),
        entries.map(e => e.text), 'no favorites: order unchanged');
    assert.deepEqual(favoritesFirst([], favorites), []);
    assert.deepEqual(favoritesFirst(null, null), []);
    assert.deepEqual(favoritesFirst(entries, null).map(e => e.text),
        entries.map(e => e.text), 'null favorites tolerated');
});

test('computeCursorPanelPosition places panel below-right of the cursor', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const pos = computeCursorPanelPosition({
        pointer: {x: 100, y: 100}, monitor, panelWidth: 600, panelHeight: 500,
    });
    assert.deepEqual(pos, {x: 116, y: 116});
});

test('computeCursorPanelPosition flips at right and bottom edges', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const size = {monitor, panelWidth: 600, panelHeight: 500};

    // Right edge: 1800 + 16 + 600 would overflow; flip to the left side.
    assert.deepEqual(
        computeCursorPanelPosition({pointer: {x: 1800, y: 100}, ...size}),
        {x: 1184, y: 116});
    // Bottom edge: flip above the cursor.
    assert.deepEqual(
        computeCursorPanelPosition({pointer: {x: 100, y: 1000}, ...size}),
        {x: 116, y: 484});
    // Bottom-right corner: flip both axes.
    assert.deepEqual(
        computeCursorPanelPosition({pointer: {x: 1900, y: 1070}, ...size}),
        {x: 1284, y: 554});
});

test('computeCursorPanelPosition clamps to monitor insets', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const size = {monitor, panelWidth: 600, panelHeight: 500};

    // Pointer in the top-left corner still respects the 12px inset via
    // the offset-preferred position (16 >= 12, so no clamping needed).
    assert.deepEqual(
        computeCursorPanelPosition({pointer: {x: 0, y: 0}, ...size}),
        {x: 16, y: 16});
    // Custom offset 0 at the very corner clamps up to the inset.
    assert.deepEqual(
        computeCursorPanelPosition({
            pointer: {x: 0, y: 0}, ...size, offset: 0,
        }),
        {x: 12, y: 12});
});

test('computeCursorPanelPosition respects non-zero monitor origin', () => {
    const monitor = {x: 1920, y: 0, width: 1920, height: 1080};
    const pos = computeCursorPanelPosition({
        pointer: {x: 2000, y: 100},
        monitor, panelWidth: 600, panelHeight: 500,
    });
    assert.deepEqual(pos, {x: 2016, y: 116});
});

test('computeCursorPanelPosition handles a panel larger than the monitor', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const pos = computeCursorPanelPosition({
        pointer: {x: 960, y: 540},
        monitor, panelWidth: 3000, panelHeight: 2000,
    });
    assert.deepEqual(pos, {x: 12, y: 12},
        'oversized panel pins to the monitor inset origin');
});

test('computeAnchoredPanelPosition centers horizontally under the anchor', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const pos = computeAnchoredPanelPosition({
        anchorCenterX: 960, anchorBottomY: 32,
        monitor, panelWidth: 600, panelHeight: 500,
    });
    // Centered on 960 → x = 960 - 300; just below the anchor.
    assert.deepEqual(pos, {x: 660, y: 40});
});

test('computeAnchoredPanelPosition clamps at monitor edges', () => {
    const monitor = {x: 0, y: 0, width: 1920, height: 1080};
    const size = {monitor, panelWidth: 600, panelHeight: 500};

    // Anchor at the far left: centering would go negative → clamp to inset.
    assert.deepEqual(
        computeAnchoredPanelPosition({
            anchorCenterX: 40, anchorBottomY: 32, ...size,
        }),
        {x: 12, y: 40});
    // Anchor at the far right → clamp to the right inset.
    assert.deepEqual(
        computeAnchoredPanelPosition({
            anchorCenterX: 1900, anchorBottomY: 32, ...size,
        }),
        {x: 1308, y: 40});
});

test('computeAnchoredPanelPosition flips above when there is no room below', () => {
    const monitor = {x: 1920, y: 0, width: 1920, height: 1080};
    const pos = computeAnchoredPanelPosition({
        anchorCenterX: 2900, anchorBottomY: 1040,
        monitor, panelWidth: 600, panelHeight: 500,
    });
    // Below would overflow the 1080-high monitor → above the anchor.
    assert.deepEqual(pos, {x: 2600, y: 532});
});

test('searchEntries matches label and text case-insensitively', () => {
    const entries = [
        {id: '1', text: 'Hello World', label: '', createdAt: 0, pinnedAt: null},
        {id: '2', text: 'some code', label: 'Greeting', createdAt: 0, pinnedAt: null},
        {id: '3', text: 'other', label: '', createdAt: 0, pinnedAt: null},
    ];
    assert.deepEqual(searchEntries(entries, 'hello').map(e => e.id), ['1']);
    assert.deepEqual(searchEntries(entries, 'GREETING').map(e => e.id), ['2']);
    assert.equal(searchEntries(entries, '').length, 3);
    assert.equal(searchEntries(entries, '  ').length, 3);
    assert.deepEqual(searchEntries(entries, 'nope'), []);
    assert.deepEqual(searchEntries(null, 'x'), []);
});

test('serialize/deserialize round-trips and tolerates corruption', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 42};
    addToHistory(state, 'multi\nline\ttext', opts);
    pinByText(state, 'pinned', {...opts, label: 'Pin'});

    const roundTripped = deserialize(serialize(state));
    assert.deepEqual(roundTripped, state);

    assert.deepEqual(deserialize(''), emptyState());
    assert.deepEqual(deserialize('not json {'), emptyState());
    assert.deepEqual(deserialize('null'), emptyState());
    assert.deepEqual(deserialize('[]'), emptyState());
    assert.deepEqual(deserialize(undefined), emptyState());
    assert.deepEqual(deserialize(serialize(null)), emptyState());
});

test('deserialize drops malformed and duplicate entries', () => {
    const raw = JSON.stringify({
        version: 1,
        favorites: [
            {id: 'a', text: 'keep', label: 'L', createdAt: 5, pinnedAt: 6},
            {id: 'b', text: 'keep'},
            {id: 'c', text: 42},
            null,
            {id: 'd', text: '   '},
        ],
        history: 'not-an-array',
    });
    const state = deserialize(raw);
    assert.equal(state.favorites.length, 1);
    assert.equal(state.favorites[0].text, 'keep');
    assert.equal(state.favorites[0].label, 'L');
    assert.equal(state.favorites[0].pinnedAt, 6);
    assert.deepEqual(state.history, []);
});

test('entrySnippet collapses whitespace and truncates', () => {
    assert.equal(entrySnippet('  hello\n  world  '), 'hello world');
    assert.equal(entrySnippet('one\ntwo\nthree'), 'one two');
    assert.equal(entrySnippet('one\ntwo\nthree', {maxLines: 3}), 'one two three');
    const long = entrySnippet('x'.repeat(500));
    assert.ok(long.length <= 180);
    assert.ok(long.endsWith('…'));
    assert.equal(entrySnippet(''), '');
});

test('resolveSyncPath appends the default file name for folders only', () => {
    assert.equal(SYNC_FILE_NAME, 'clipboard.json');
    assert.equal(resolveSyncPath('/backups', true), '/backups/clipboard.json');
    assert.equal(resolveSyncPath('/backups/', true), '/backups/clipboard.json');
    assert.equal(resolveSyncPath('/', true), '/clipboard.json');
    assert.equal(resolveSyncPath('/backups/my.json', false), '/backups/my.json');
    assert.equal(resolveSyncPath('', true), '');
    assert.equal(resolveSyncPath('   ', true), '');
    assert.equal(resolveSyncPath('/backups/my.json', true), '/backups/my.json/clipboard.json');
});

test('expandHomePath expands ~ and ~/ against the given home dir', () => {
    assert.equal(expandHomePath('~', '/home/u'), '/home/u');
    assert.equal(expandHomePath('~/sync', '/home/u'), '/home/u/sync');
    assert.equal(expandHomePath('~/sync', '/home/u/'), '/home/u/sync');
    assert.equal(expandHomePath('/abs/path', '/home/u'), '/abs/path');
    assert.equal(expandHomePath('~other/path', '/home/u'), '~other/path');
    assert.equal(expandHomePath('  ~/sync  ', '/home/u'), '/home/u/sync');
    assert.equal(resolveSyncPath('~/sync', true, '/home/u'), '/home/u/sync/clipboard.json');
    assert.equal(resolveSyncPath('~/sync/f.json', false, '/home/u'), '/home/u/sync/f.json');
});

test('sanitizeSettingsSnapshot keeps known typed keys and clamps ints', () => {
    const snapshot = sanitizeSettingsSnapshot({
        'enable-history': false,
        'show-panel-icon': true,
        'clear-history-on-startup': true,
        'history-limit': 99999,
        'history-max-age-hours': 25.9,
        'open-picker': ['<Super>v', '<Super>c'],
        'sync-file-path': '/should/be/dropped.json',
        'unknown-key': 'nope',
    });
    assert.deepEqual(snapshot, {
        'enable-history': false,
        'show-panel-icon': true,
        'clear-history-on-startup': true,
        'history-limit': 500,
        'history-max-age-hours': 25,
        'open-picker': ['<Super>v', '<Super>c'],
    });

    // Wrongly-typed values are dropped, not coerced to defaults.
    assert.deepEqual(sanitizeSettingsSnapshot({
        'enable-history': 'yes',
        'history-limit': '100',
        'history-max-age-hours': null,
        'open-picker': '<Super>v',
    }), {});
    assert.deepEqual(sanitizeSettingsSnapshot({
        'history-limit': 5,
        'open-picker': [],
    }), {'history-limit': 10, 'open-picker': []});
    assert.deepEqual(sanitizeSettingsSnapshot(null), {});
    assert.deepEqual(sanitizeSettingsSnapshot([1, 2]), {});
    assert.deepEqual(sanitizeSettingsSnapshot('x'), {});
});

test('parseSyncFile accepts sync and legacy forms and normalizes entries', () => {
    const entry = {id: 'a', text: 'keep', label: 'L', createdAt: 5, pinnedAt: 6};

    const sync = parseSyncFile(JSON.stringify({
        version: 1,
        settings: {'history-limit': 42, 'enable-history': true},
        favorites: [entry],
        history: [{id: 'b', text: 'gone'}],
    }));
    assert.equal(sync.ok, true);
    assert.equal(sync.state.favorites[0].text, 'keep');
    assert.equal(sync.state.history[0].text, 'gone');
    assert.deepEqual(sync.settings, {'history-limit': 42, 'enable-history': true});

    // Legacy built-in file (no settings section) is a valid restore source.
    const legacy = parseSyncFile(JSON.stringify({version: 1, favorites: [entry]}));
    assert.equal(legacy.ok, true);
    assert.deepEqual(legacy.settings, {});
    assert.deepEqual(legacy.state.history, []);

    // Empty-but-valid object: missing sections default.
    const empty = parseSyncFile('{}');
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.state, emptyState());
});

test('parseSyncFile rejects corrupt or wrong-shape contents', () => {
    assert.equal(parseSyncFile('not json {').ok, false);
    assert.equal(parseSyncFile('').ok, false);
    assert.equal(parseSyncFile('[]').ok, false);
    assert.equal(parseSyncFile('null').ok, false);
    assert.equal(parseSyncFile(undefined).ok, false);
    assert.equal(parseSyncFile(JSON.stringify({version: 2})).ok, false);
    assert.equal(parseSyncFile(JSON.stringify({favorites: {}})).ok, false);
    assert.equal(parseSyncFile(JSON.stringify({history: 'x'})).ok, false);
    assert.equal(parseSyncFile(JSON.stringify({settings: []})).ok, false);
    assert.ok(parseSyncFile(JSON.stringify({settings: []})).error.includes('settings'));
});

test('serialize with a settings snapshot round-trips through parseSyncFile', () => {
    const state = emptyState();
    const opts = {idFactory: ids(), now: 7};
    addToHistory(state, 'copied', opts);
    pinByText(state, 'pinned', opts);

    const plain = JSON.parse(serialize(state));
    assert.equal('settings' in plain, false);

    const withSettings = serialize(state, {
        'history-limit': 99999,
        'show-panel-icon': false,
        'sync-file-path': '/dropped.json',
    });
    const parsed = parseSyncFile(withSettings);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.state, state);
    assert.deepEqual(parsed.settings, {'history-limit': 500, 'show-panel-icon': false});

    // An empty/invalid snapshot falls back to the legacy shape.
    assert.equal('settings' in JSON.parse(serialize(state, {})), false);
    assert.equal('settings' in JSON.parse(serialize(state, {nope: 1})), false);
    // deserialize() ignores the settings section entirely.
    assert.deepEqual(deserialize(withSettings), state);
});

test('entryTitle prefers the label, then a one-line snippet', () => {
    assert.equal(entryTitle({text: 'body', label: 'Title'}), 'Title');
    assert.equal(entryTitle({text: 'body\nmore', label: '  '}), 'body');
    assert.equal(entryTitle({text: ''}), '(empty)');
});

test('expandHomePath anchors plain relative paths to the home dir', () => {
    // Shell and Prefs run with different CWDs; a relative sync path
    // must not resolve to different files per process.
    assert.equal(expandHomePath('sync/clipboard.json', '/home/u'),
        '/home/u/sync/clipboard.json');
    assert.equal(expandHomePath('clipboard.json', '/home/u/'),
        '/home/u/clipboard.json');
    assert.equal(expandHomePath('../shared/c.json', '/home/u'),
        '/home/u/../shared/c.json');
    // Without a home dir (pure callers/tests) paths pass through.
    assert.equal(expandHomePath('sync/c.json', undefined), 'sync/c.json');
    assert.equal(expandHomePath('sync/c.json', ''), 'sync/c.json');
    assert.equal(resolveSyncPath('sync', true, '/home/u'),
        '/home/u/sync/clipboard.json');
});

test('sanitizeSettingsSnapshot drops implausible accelerators', () => {
    assert.deepEqual(sanitizeSettingsSnapshot({
        'open-picker': ['<Super>v', 'XF86AudioRaiseVolume', '<Control><Alt>x'],
    }), {'open-picker': ['<Super>v', 'XF86AudioRaiseVolume', '<Control><Alt>x']});
    assert.deepEqual(sanitizeSettingsSnapshot({
        'open-picker': ['', '  ', '<Super>', '<Super v', 'a b', '<Super>v>'],
    }), {'open-picker': []});
    assert.equal(isPlausibleAccelerator('<Super>v'), true);
    assert.equal(isPlausibleAccelerator('Page_Down'), true);
    assert.equal(isPlausibleAccelerator('<Super>'), false);
    assert.equal(isPlausibleAccelerator(''), false);
    assert.equal(isPlausibleAccelerator(42), false);
});

test('decideSyncTarget resolves builtin/sync/blocked from probe facts', () => {
    // No sync path or pending handshake -> built-in, never blocked.
    assert.deepEqual(decideSyncTarget({}), {kind: 'builtin', blocked: false});
    assert.deepEqual(decideSyncTarget({syncPath: '/s/c.json', pending: true}),
        {kind: 'builtin', blocked: false});
    // Missing sync file -> sync mode (created on next write), not blocked.
    assert.deepEqual(decideSyncTarget({syncPath: '/s/c.json'}),
        {kind: 'sync', blocked: false});
    // Exists but not a regular file -> blocked fallback.
    assert.deepEqual(decideSyncTarget(
        {syncPath: '/s/c.json', exists: true, isRegular: false}),
        {kind: 'builtin', blocked: true});
    // Regular but invalid content -> blocked fallback.
    assert.deepEqual(decideSyncTarget(
        {syncPath: '/s/c.json', exists: true, isRegular: true, valid: false}),
        {kind: 'builtin', blocked: true});
    // Valid regular file -> sync.
    assert.deepEqual(decideSyncTarget(
        {syncPath: '/s/c.json', exists: true, isRegular: true, valid: true}),
        {kind: 'sync', blocked: false});
});
