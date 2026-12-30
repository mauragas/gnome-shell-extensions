// Pure clipboard store logic: no gi:// imports, so it runs under both
// GNOME Shell (gjs) and Node's test runner.
//
// State shape:
//   {
//     version: 1,
//     favorites: [entry, ...],   // most recently pinned first
//     history:   [entry, ...],   // most recently copied first
//   }
// Entry shape:
//   {id, text, label, createdAt, pinnedAt}
//   - label is '' when unset (favorites only; history entries keep '')
//   - pinnedAt is a timestamp on favorites, null on history entries
//
// The favorites and history lists are independent: an entry's text may
// exist in both. History eviction spares entries whose text is also a
// favorite. Mutating helpers update `state` in place and return it (or a
// small result object where noted); callers reload-modify-write the
// backing file around them.

export const STORE_VERSION = 1;
export const MAX_ITEM_BYTES = 100 * 1024;
export const MIN_HISTORY_LIMIT = 10;
export const MAX_HISTORY_LIMIT = 500;
export const DEFAULT_HISTORY_LIMIT = 100;
// History retention (automatic age-based cleanup). 0 hours disables it;
// otherwise history entries older than the limit are deleted. One year is
// generous headroom over the day-based values offered in Preferences.
export const HISTORY_MAX_AGE_DISABLED_HOURS = 0;
export const MAX_HISTORY_MAX_AGE_HOURS = 8760; // 365 days
export const DEFAULT_HISTORY_MAX_AGE_HOURS = HISTORY_MAX_AGE_DISABLED_HOURS;
export const MS_PER_HOUR = 3_600_000;
export const HOURS_PER_DAY = 24;

let idCounter = 0;

const textEncoder = new TextEncoder();

export function clampHistoryLimit(value) {
    const num = Number(value);
    if (!Number.isFinite(num))
        return DEFAULT_HISTORY_LIMIT;
    return Math.min(
        MAX_HISTORY_LIMIT,
        Math.max(MIN_HISTORY_LIMIT, Math.trunc(num)));
}

/**
 * Clamp a history max-age (in hours) to the supported range.
 * 0 disables age-based cleanup; non-finite input disables it too, so a
 * corrupt setting can never wipe history.
 */
export function clampHistoryMaxAgeHours(value) {
    const num = Number(value);
    if (!Number.isFinite(num))
        return DEFAULT_HISTORY_MAX_AGE_HOURS;
    return Math.min(
        MAX_HISTORY_MAX_AGE_HOURS,
        Math.max(HISTORY_MAX_AGE_DISABLED_HOURS, Math.trunc(num)));
}

/** Human-readable history max-age, e.g. 'Never', '6 hours', '1 day', '30 days'. */
export function describeHistoryMaxAge(hours) {
    const clamped = clampHistoryMaxAgeHours(hours);
    if (clamped === HISTORY_MAX_AGE_DISABLED_HOURS)
        return 'Never';
    if (clamped === 1)
        return '1 hour';
    if (clamped < HOURS_PER_DAY)
        return `${clamped} hours`;
    if (clamped === HOURS_PER_DAY)
        return '1 day';
    if (clamped % HOURS_PER_DAY === 0)
        return `${clamped / HOURS_PER_DAY} days`;
    return `${clamped} hours`;
}

export function defaultIdFactory(now) {
    idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
    const random = Math.floor(Math.random() * 0xffffff).toString(36);
    return `${now.toString(36)}-${idCounter.toString(36)}-${random}`;
}

function resolveNow(options) {
    return typeof options?.now === 'number' && Number.isFinite(options.now)
        ? options.now
        : Date.now();
}

function resolveId(options, now) {
    const factory = options?.idFactory ?? defaultIdFactory;
    const id = factory(now);
    return typeof id === 'string' && id !== '' ? id : defaultIdFactory(now);
}

export function emptyState() {
    return {version: STORE_VERSION, favorites: [], history: []};
}

export function normalizeText(text) {
    if (typeof text !== 'string')
        return '';
    // Normalize line endings only; leading/trailing whitespace is content
    // (e.g. indented code) and must be preserved verbatim.
    return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

export function textByteLength(text) {
    return textEncoder.encode(text).length;
}

/**
 * Guard check before recording a copied text.
 * @returns {{ok: boolean, reason: string|null, text: string}}
 */
export function shouldRecord(text, options = {}) {
    const normalized = normalizeText(text);
    const reject = reason => ({ok: false, reason, text: normalized});

    if (options.historyEnabled === false)
        return reject('history-disabled');
    if (options.locked)
        return reject('locked');
    if (options.sensitive)
        return reject('sensitive');
    if (options.selfCopy)
        return reject('self-copy');
    if (normalized.trim() === '')
        return reject('empty');

    const maxBytes = options.maxBytes ?? MAX_ITEM_BYTES;
    if (textByteLength(normalized) > maxBytes)
        return reject('too-large');
    if (typeof options.currentText === 'string' &&
        normalizeText(options.currentText) === normalized)
        return reject('duplicate');

    return {ok: true, reason: null, text: normalized};
}

function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string')
        return null;
    const text = normalizeText(raw.text);
    if (text.trim() === '')
        return null;
    return {
        id: typeof raw.id === 'string' && raw.id !== ''
            ? raw.id
            : defaultIdFactory(0),
        text,
        label: typeof raw.label === 'string' ? raw.label : '',
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
        pinnedAt: Number.isFinite(raw.pinnedAt) ? raw.pinnedAt : null,
    };
}

function normalizeEntryList(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    const entries = [];
    for (const item of raw) {
        const entry = normalizeEntry(item);
        if (!entry || seen.has(entry.text))
            continue;
        seen.add(entry.text);
        entries.push(entry);
    }
    return entries;
}

export function normalizeState(raw) {
    if (!raw || typeof raw !== 'object')
        return emptyState();
    return {
        version: STORE_VERSION,
        favorites: normalizeEntryList(raw.favorites),
        history: normalizeEntryList(raw.history),
    };
}

/** Parse stored JSON. Corrupt/truncated/non-object input yields an empty state. */
export function deserialize(contents) {
    if (typeof contents !== 'string' || contents.trim() === '')
        return emptyState();
    try {
        return normalizeState(JSON.parse(contents));
    } catch {
        return emptyState();
    }
}

export function serialize(state, settingsSnapshot = null) {
    const normalized = normalizeState(state);
    const snapshot = settingsSnapshot
        ? sanitizeSettingsSnapshot(settingsSnapshot)
        : null;
    if (!snapshot || Object.keys(snapshot).length === 0)
        return JSON.stringify(normalized, null, 2);
    // Sync-file form: the settings snapshot rides along in its own
    // section (see parseSyncFile). The built-in store file is written
    // without one (legacy shape: {version, favorites, history}).
    return JSON.stringify({
        version: STORE_VERSION,
        settings: snapshot,
        favorites: normalized.favorites,
        history: normalized.history,
    }, null, 2);
}

// ── Sync file (single-file backup/restore) ─────────────────────────────
// With a sync file configured (`sync-file-path` GSettings key — the
// bootstrap pointer, deliberately not stored in the file itself), all
// persistent state lives in that one JSON file: favorites + history
// plus a `settings` snapshot of the portable extension settings.
// GSettings stays the runtime source of truth; the snapshot is pushed
// into GSettings at extension startup and written back (debounced by
// the host processes) when settings change. The built-in store file
// (~/.local/share/clipboard-picker/clipboard.json) is the fallback
// whenever no sync file is configured, a switch to an existing sync
// file is pending restart, or the sync file is unreadable/blocked.

// File name a folder selection resolves to: choosing a directory means
// `<folder>/clipboard.json`, so users pick where the sync file lives,
// not its name. Keep in sync with STORE_FILE_NAME in storage.js.
export const SYNC_FILE_NAME = 'clipboard.json';

// Portable settings persisted in the sync file's settings section.
// Deliberately excluded: `sync-file-path` (bootstrap pointer) and
// `sync-file-switch-pending` (internal restart handshake).
export const SNAPSHOT_BOOL_KEYS = [
    'enable-history',
    'show-panel-icon',
    'clear-history-on-startup',
];
export const SNAPSHOT_INT_KEYS = [
    'history-limit',
    'history-max-age-hours',
];
export const SNAPSHOT_STRV_KEYS = [
    'open-picker',
];
export const SETTINGS_SNAPSHOT_KEYS = [
    ...SNAPSHOT_BOOL_KEYS,
    ...SNAPSHOT_INT_KEYS,
    ...SNAPSHOT_STRV_KEYS,
];

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Keep only known snapshot keys with correctly-typed values (ints are
 * clamped to their supported ranges). Unknown/future keys are dropped
 * for forward compatibility; a missing key keeps its GSettings value.
 */
export function sanitizeSettingsSnapshot(raw) {
    if (!isPlainObject(raw))
        return {};
    const snapshot = {};
    for (const key of SNAPSHOT_BOOL_KEYS) {
        if (typeof raw[key] === 'boolean')
            snapshot[key] = raw[key];
    }
    for (const key of SNAPSHOT_INT_KEYS) {
        const value = raw[key];
        if (typeof value !== 'number' || !Number.isFinite(value))
            continue;
        snapshot[key] = key === 'history-limit'
            ? clampHistoryLimit(value)
            : clampHistoryMaxAgeHours(value);
    }
    for (const key of SNAPSHOT_STRV_KEYS) {
        const value = raw[key];
        if (Array.isArray(value) &&
            value.every(item => typeof item === 'string'))
            snapshot[key] = value.filter(isPlausibleAccelerator);
    }
    return snapshot;
}

/**
 * Plausibility check for an accelerator string from a sync file:
 * optional `<Modifier>` groups followed by a non-empty, whitespace-free
 * key name. This is not a full Gtk.accelerator_parse (the pure store
 * layer cannot import Gtk), but it drops empty/garbled entries that
 * would otherwise fail keybinding registration silently. `~other`-style
 * key names with spaces or unbalanced brackets are rejected.
 */
export function isPlausibleAccelerator(value) {
    if (typeof value !== 'string')
        return false;
    const trimmed = value.trim();
    if (!trimmed || /\s/.test(trimmed))
        return false;
    return /^(<[^<>\s]+>)+[^\s<>]+$/.test(trimmed) ||
        /^[^\s<>]+$/.test(trimmed);
}

/**
 * Decide which file is the active store from probe facts (pure, so
 * storage.js resolution can be unit-tested). A configured sync path
 * that exists but is not a valid regular file is blocked (built-in
 * fallback, sync file never overwritten); a missing sync file counts
 * as sync mode (it will be created on the next write).
 */
export function decideSyncTarget({
    syncPath = '',
    pending = false,
    exists = false,
    isRegular = false,
    valid = false,
} = {}) {
    if (!syncPath || pending)
        return {kind: 'builtin', blocked: false};
    if (exists && !isRegular)
        return {kind: 'builtin', blocked: true};
    if (exists && isRegular && !valid)
        return {kind: 'builtin', blocked: true};
    return {kind: 'sync', blocked: false};
}

/**
 * Expand a leading `~/` (and bare `~`) in a user-typed path. A plain
 * relative path is anchored to the home directory when one is given:
 * Shell and Preferences run with different working directories, so an
 * unanchored relative path could silently resolve to different files
 * per process. (`~other/...` stays untouched — unsupported.)
 */
export function expandHomePath(path, homeDir) {
    const trimmed = typeof path === 'string' ? path.trim() : '';
    if (!trimmed || !homeDir)
        return trimmed;
    if (trimmed === '~')
        return homeDir;
    if (trimmed.startsWith('~/'))
        return homeDir.endsWith('/')
            ? `${homeDir}${trimmed.slice(2)}`
            : `${homeDir}/${trimmed.slice(2)}`;
    if (trimmed.startsWith('/') || trimmed.startsWith('~'))
        return trimmed;
    return homeDir.endsWith('/')
        ? `${homeDir}${trimmed}`
        : `${homeDir}/${trimmed}`;
}

/**
 * Resolve a path to the sync *file* it denotes: a directory path gains
 * SYNC_FILE_NAME, anything else is unchanged. Whether the path is a
 * directory is the caller's to determine (storage.js queries Gio; the
 * Preferences UI and tests pass it directly).
 */
export function resolveSyncPath(path, isDirectory, homeDir) {
    const expanded = expandHomePath(path, homeDir);
    if (!expanded)
        return '';
    if (!isDirectory)
        return expanded;
    return expanded.endsWith('/')
        ? `${expanded}${SYNC_FILE_NAME}`
        : `${expanded}/${SYNC_FILE_NAME}`;
}

/**
 * Parse + validate sync-file contents. Accepts both the sync form
 * ({version, settings, favorites, history}) and the legacy built-in
 * form ({version, favorites, history}, no settings section), so an
 * existing clipboard.json copied into a sync folder can be restored.
 * Entries are normalized exactly like the built-in store.
 * @returns {{ok:true, state:object, settings:object} | {ok:false, error:string}}
 */
export function parseSyncFile(text) {
    if (typeof text !== 'string')
        return {ok: false, error: 'expected text contents'};
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (e) {
        return {ok: false, error: `${e}`};
    }
    if (!isPlainObject(parsed))
        return {ok: false, error: 'expected a JSON object'};
    if (parsed.version !== undefined && parsed.version !== STORE_VERSION)
        return {ok: false, error: `unsupported version: ${parsed.version}`};
    if (parsed.favorites !== undefined && !Array.isArray(parsed.favorites))
        return {ok: false, error: 'favorites is not an array'};
    if (parsed.history !== undefined && !Array.isArray(parsed.history))
        return {ok: false, error: 'history is not an array'};
    if (parsed.settings !== undefined && !isPlainObject(parsed.settings))
        return {ok: false, error: 'settings is not an object'};
    return {
        ok: true,
        state: normalizeState(parsed),
        settings: sanitizeSettingsSnapshot(parsed.settings ?? {}),
    };
}

export function findEntryByText(entries, text) {
    const normalized = normalizeText(text);
    return (entries ?? []).find(entry => entry.text === normalized) ?? null;
}

export function isFavorite(state, text) {
    return !!findEntryByText(state?.favorites, text);
}

export function enforceHistoryCap(state, historyLimit) {
    const limit = clampHistoryLimit(historyLimit);
    const favoriteTexts = new Set(state.favorites.map(entry => entry.text));
    while (state.history.length > limit) {
        // Evict the oldest entry whose text is not also a favorite.
        let index = -1;
        for (let i = state.history.length - 1; i >= 0; i--) {
            if (!favoriteTexts.has(state.history[i].text)) {
                index = i;
                break;
            }
        }
        if (index < 0)
            break; // everything left is favorited; allow exceeding the cap
        state.history.splice(index, 1);
    }
}

/**
 * Record a text in history. An existing identical entry is moved to the
 * top instead of duplicated.
 * @returns {{added: boolean, reason: string|null, entry: object|null}}
 */
export function addToHistory(state, text, options = {}) {
    const check = shouldRecord(text, {
        historyEnabled: options.historyEnabled,
        locked: options.locked,
        sensitive: options.sensitive,
        selfCopy: options.selfCopy,
        maxBytes: options.maxBytes,
    });
    if (!check.ok)
        return {added: false, reason: check.reason, entry: null};

    const now = resolveNow(options);
    const existingIndex = state.history.findIndex(
        entry => entry.text === check.text);
    let entry;
    if (existingIndex >= 0) {
        [entry] = state.history.splice(existingIndex, 1);
        entry.createdAt = now;
    } else {
        entry = {
            id: resolveId(options, now),
            text: check.text,
            label: typeof options.label === 'string' ? options.label : '',
            createdAt: now,
            pinnedAt: null,
        };
    }
    state.history.unshift(entry);
    enforceHistoryCap(state, options.historyLimit);
    return {added: true, reason: null, entry};
}

/** Pin a text as a favorite (front of list). Existing favorites keep their label unless one is given. */
export function pinByText(state, text, options = {}) {
    const normalized = normalizeText(text);
    if (normalized.trim() === '')
        return {pinned: false, entry: null};
    if (textByteLength(normalized) > (options.maxBytes ?? MAX_ITEM_BYTES))
        return {pinned: false, entry: null};

    const now = resolveNow(options);
    const existingIndex = state.favorites.findIndex(
        entry => entry.text === normalized);
    let entry;
    if (existingIndex >= 0) {
        [entry] = state.favorites.splice(existingIndex, 1);
        entry.pinnedAt = now;
        if (typeof options.label === 'string')
            entry.label = options.label;
    } else {
        entry = {
            id: resolveId(options, now),
            text: normalized,
            label: typeof options.label === 'string' ? options.label : '',
            createdAt: now,
            pinnedAt: now,
        };
    }
    state.favorites.unshift(entry);
    return {pinned: true, entry};
}

export function pinHistoryEntry(state, entryId, options = {}) {
    const source = state.history.find(entry => entry.id === entryId) ?? null;
    if (!source)
        return {pinned: false, entry: null};
    return pinByText(state, source.text, {
        ...options,
        label: options.label ?? source.label ?? '',
    });
}

export function unpinByText(state, text) {
    const normalized = normalizeText(text);
    const index = state.favorites.findIndex(entry => entry.text === normalized);
    if (index < 0)
        return false;
    state.favorites.splice(index, 1);
    return true;
}

export function togglePinByText(state, text, options = {}) {
    if (isFavorite(state, text)) {
        unpinByText(state, text);
        return {pinned: false};
    }
    const {entry} = pinByText(state, text, options);
    return {pinned: !!entry, entry};
}

/** Remove one entry from the 'favorites' or 'history' list by id. */
export function removeEntry(state, tab, entryId) {
    const list = tab === 'favorites' ? state.favorites : state.history;
    const index = list.findIndex(entry => entry.id === entryId);
    if (index < 0)
        return false;
    list.splice(index, 1);
    return true;
}

/** Move a favorite up (-1) or down (+1) within the favorites list. */
export function moveFavorite(state, entryId, direction) {
    const index = state.favorites.findIndex(entry => entry.id === entryId);
    if (index < 0)
        return false;
    const target = index + direction;
    if (target < 0 || target >= state.favorites.length)
        return false;
    [state.favorites[index], state.favorites[target]] =
        [state.favorites[target], state.favorites[index]];
    return true;
}

/**
 * Edit a favorite's text and/or label.
 * @returns {boolean} false when the entry is missing or the new text is invalid/duplicates another favorite
 */
export function updateFavorite(state, entryId, changes = {}) {
    const entry = state.favorites.find(item => item.id === entryId) ?? null;
    if (!entry)
        return false;

    // Validate everything before mutating, so a rejected edit leaves the
    // entry completely unchanged (including its label).
    let normalizedText = null;
    if (typeof changes.text === 'string') {
        normalizedText = normalizeText(changes.text);
        if (normalizedText.trim() === '' ||
            textByteLength(normalizedText) > MAX_ITEM_BYTES)
            return false;
        const clash = state.favorites.some(item =>
            item.id !== entry.id && item.text === normalizedText);
        if (clash)
            return false;
    }

    if (typeof changes.label === 'string')
        entry.label = changes.label;
    if (normalizedText !== null)
        entry.text = normalizedText;
    return true;
}

export function wipeHistory(state) {
    state.history = [];
    return state;
}

/**
 * Number of history entries that are older than `maxAgeHours` (0 = disabled,
 * so the count is always 0). Entries with an unknown age (`createdAt` 0,
 * e.g. normalized legacy/corrupt entries) count as expired once a limit is
 * set: their true age is unknown and certainly not recent.
 */
export function countExpiredHistory(state, options = {}) {
    const maxAgeHours = clampHistoryMaxAgeHours(options.maxAgeHours);
    if (maxAgeHours === HISTORY_MAX_AGE_DISABLED_HOURS)
        return 0;
    const cutoff = resolveNow(options) - maxAgeHours * MS_PER_HOUR;
    return (state?.history ?? []).filter(entry => entry.createdAt < cutoff).length;
}

/**
 * Delete history entries older than `maxAgeHours`.
 * Favorites are never touched: expiring a history copy whose text is also
 * a favorite still leaves the favorite itself in place.
 * @returns {number} how many history entries were removed
 */
export function pruneExpiredHistory(state, options = {}) {
    const maxAgeHours = clampHistoryMaxAgeHours(options.maxAgeHours);
    if (maxAgeHours === HISTORY_MAX_AGE_DISABLED_HOURS ||
        !Array.isArray(state?.history))
        return 0;
    const cutoff = resolveNow(options) - maxAgeHours * MS_PER_HOUR;
    const before = state.history.length;
    state.history = state.history.filter(entry => entry.createdAt >= cutoff);
    return before - state.history.length;
}

/**
 * Apply the configured automatic cleanup in one step: clearing all history
 * (e.g. on startup) wins over age-based pruning.
 * @returns {{removed: number, clearedAll: boolean}}
 */
export function applyHistoryCleanup(state, options = {}) {
    if (options.clearOnStartup) {
        const removed = state?.history?.length ?? 0;
        wipeHistory(state);
        return {removed, clearedAll: true};
    }
    return {removed: pruneExpiredHistory(state, options), clearedAll: false};
}

export function wipeFavorites(state) {
    state.favorites = [];
    return state;
}

/**
 * Stable partition: entries whose text is also a favorite come first
 * (in their original relative order), followed by the remaining entries
 * in their original order. Used to surface favorites on top of History.
 */
export function favoritesFirst(entries, favorites) {
    const favoriteTexts = new Set(
        (favorites ?? []).map(entry => entry.text));
    const pinned = [];
    const rest = [];
    for (const entry of entries ?? []) {
        if (favoriteTexts.has(entry.text))
            pinned.push(entry);
        else
            rest.push(entry);
    }
    return [...pinned, ...rest];
}

/**
 * Position for the picker panel next to the cursor: prefer below-right of
 * the pointer by `offset`, flip to the other side when that would overflow
 * the monitor's inset bounds, then clamp so the panel stays fully visible
 * on the monitor. Pure geometry; all coordinates are stage coordinates.
 */
function clampedPanelBounds(monitor, panelWidth, panelHeight, edge) {
    const minX = monitor.x + edge;
    const minY = monitor.y + edge;
    return {
        minX,
        minY,
        maxX: Math.max(minX, monitor.x + monitor.width - panelWidth - edge),
        maxY: Math.max(minY, monitor.y + monitor.height - panelHeight - edge),
    };
}

function clampToBounds(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function computeCursorPanelPosition({
    pointer,
    monitor,
    panelWidth,
    panelHeight,
    offset = 16,
    edge = 12,
}) {
    const {minX, minY, maxX, maxY} =
        clampedPanelBounds(monitor, panelWidth, panelHeight, edge);

    let x = pointer.x + offset;
    if (x > maxX)
        x = pointer.x - panelWidth - offset;
    let y = pointer.y + offset;
    if (y > maxY)
        y = pointer.y - panelHeight - offset;

    return {
        x: clampToBounds(x, minX, maxX),
        y: clampToBounds(y, minY, maxY),
    };
}

/**
 * Position for the picker panel anchored under a point (e.g. the panel
 * icon): horizontally centered on `anchorCenterX`, placed `offset` below
 * `anchorBottomY`, flipping above the anchor when there is no room below,
 * then clamped so the panel stays fully visible on the monitor.
 */
export function computeAnchoredPanelPosition({
    anchorCenterX,
    anchorBottomY,
    monitor,
    panelWidth,
    panelHeight,
    offset = 8,
    edge = 12,
}) {
    const {minX, minY, maxX, maxY} =
        clampedPanelBounds(monitor, panelWidth, panelHeight, edge);

    let y = anchorBottomY + offset;
    if (y > maxY)
        y = anchorBottomY - panelHeight - offset;

    return {
        x: clampToBounds(anchorCenterX - panelWidth / 2, minX, maxX),
        y: clampToBounds(y, minY, maxY),
    };
}

/** Case-insensitive substring search over label + text. Empty query returns a copy of all entries. */
export function searchEntries(entries, query) {
    const list = Array.isArray(entries) ? entries : [];
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (needle === '')
        return [...list];
    return list.filter(entry =>
        entry.label.toLowerCase().includes(needle) ||
        entry.text.toLowerCase().includes(needle));
}

/** One-or-two-line preview of an entry's text for list rows. */
export function entrySnippet(text, options = {}) {
    const maxLines = options.maxLines ?? 2;
    const maxChars = options.maxChars ?? 180;
    const normalized = normalizeText(text);
    const lines = normalized.split('\n').slice(0, maxLines);
    let snippet = lines.join(' ').replaceAll(/\s+/g, ' ').trim();
    if (snippet.length > maxChars)
        snippet = `${snippet.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
    return snippet;
}

export function entryTitle(entry) {
    if (entry?.label?.trim())
        return entry.label.trim();
    const snippet = entrySnippet(entry?.text ?? '', {maxLines: 1, maxChars: 80});
    return snippet === '' ? '(empty)' : snippet;
}
