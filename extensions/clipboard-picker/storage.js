import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {
    SNAPSHOT_BOOL_KEYS,
    SNAPSHOT_INT_KEYS,
    SNAPSHOT_STRV_KEYS,
    deserialize,
    expandHomePath,
    parseSyncFile,
    resolveSyncPath,
    sanitizeSettingsSnapshot,
    serialize,
} from './lib/clipboard-store.js';

// Shared on-disk store for the Shell extension and the preferences
// process. By default: ~/.local/share/clipboard-picker/clipboard.json
// (dir 0700, file 0600). When a sync file is configured
// (`sync-file-path` GSettings key — the bootstrap pointer), that single
// JSON file additionally carries a `settings` snapshot section and is
// used instead; selecting a folder resolves to `clipboard.json` inside
// it. Writes are atomic via a temp file in the same directory followed
// by a rename, so a crash mid-write cannot corrupt the store.
//
// Both processes use reload-modify-write (`updateStoreFile`) instead of
// keeping a long-lived in-memory copy as the source of truth, which
// keeps Shell-side recording and Preferences-side edits from clobbering
// each other. Copies are user-paced and the file is small, so the
// synchronous IO here is acceptable.
//
// Fallbacks: while a switch to an existing
// sync file awaits an extension restart (`sync-file-switch-pending`),
// or when the configured sync file exists but is unreadable
// ("blocked"), reads/writes go to the built-in store and the sync file
// is never overwritten — it stays available for recovery. The host
// process registers its Gio.Settings via configureStoreSettings() so
// resolution/snapshots always see current values.

export const STORE_DIR_NAME = 'clipboard-picker';
export const STORE_FILE_NAME = 'clipboard.json';

const SYNC_PATH_KEY = 'sync-file-path';
const SWITCH_PENDING_KEY = 'sync-file-switch-pending';

let configuredSettings = null;
let blockedSyncPath = null;

export function configureStoreSettings(settings) {
    configuredSettings = settings ?? null;
    blockedSyncPath = null;
}

function getConfiguredString(key) {
    try {
        return configuredSettings?.get_string(key) ?? '';
    } catch {
        return '';
    }
}

function getConfiguredBoolean(key) {
    try {
        return !!configuredSettings?.get_boolean(key);
    } catch {
        return false;
    }
}

/** Current settings snapshot (sanitized), {} when no settings are configured. */
export function collectStoreSettingsSnapshot(settings = null) {
    const source = settings ?? configuredSettings;
    if (!source)
        return {};
    const raw = {};
    for (const key of SNAPSHOT_BOOL_KEYS) {
        try {
            raw[key] = source.get_boolean(key);
        } catch {
            // Key unavailable in this schema; skip it.
        }
    }
    for (const key of SNAPSHOT_INT_KEYS) {
        try {
            raw[key] = source.get_int(key);
        } catch {
            // See above.
        }
    }
    for (const key of SNAPSHOT_STRV_KEYS) {
        try {
            raw[key] = source.get_strv(key);
        } catch {
            // See above.
        }
    }
    return sanitizeSettingsSnapshot(raw);
}

/**
 * Expand + folder-resolve a user-supplied sync path ('' stays '').
 * A folder (existing directory, or a path ending in '/') resolves to
 * clipboard.json inside it.
 */
export function resolveSyncFilePath(rawPath) {
    const expanded = expandHomePath(rawPath, GLib.get_home_dir());
    if (!expanded)
        return '';
    let isDirectory = expanded.endsWith('/');
    if (!isDirectory) {
        try {
            isDirectory = Gio.File.new_for_path(expanded)
                .query_file_type(Gio.FileQueryInfoFlags.NONE, null) ===
                Gio.FileType.DIRECTORY;
        } catch {
            isDirectory = false;
        }
    }
    return resolveSyncPath(expanded, isDirectory);
}

/** The configured sync file (expanded/resolved), or '' for built-in storage. */
export function getConfiguredSyncPath() {
    return resolveSyncFilePath(getConfiguredString(SYNC_PATH_KEY));
}

/** True while a switch to an existing sync file awaits an extension restart. */
export function isSyncSwitchPending() {
    return getConfiguredBoolean(SWITCH_PENDING_KEY);
}

/**
 * Inspect a candidate sync file (folder paths resolve first) without
 * modifying anything. Legacy built-in-format files count as valid.
 */
export function probeSyncFile(path) {
    const resolved = resolveSyncFilePath(path);
    const empty = {exists: false, valid: false, favoriteCount: 0, historyCount: 0, error: ''};
    if (!resolved)
        return {...empty, resolvedPath: ''};
    const filePath = resolved;
    if (!GLib.file_test(filePath, GLib.FileTest.IS_REGULAR))
        return {...empty, resolvedPath: filePath};
    try {
        const [ok, loaded] = Gio.File.new_for_path(filePath).load_contents(null);
        if (!ok)
            return {...empty, exists: true, resolvedPath: filePath, error: 'could not read file'};
        const parsed = parseSyncFile(new TextDecoder().decode(loaded));
        if (!parsed.ok)
            return {...empty, exists: true, resolvedPath: filePath, error: parsed.error};
        return {
            exists: true,
            valid: true,
            favoriteCount: parsed.state.favorites.length,
            historyCount: parsed.state.history.length,
            error: '',
            resolvedPath: filePath,
        };
    } catch (e) {
        return {...empty, exists: true, resolvedPath: filePath, error: `${e}`};
    }
}

/**
 * Resolve the file reads/writes should use right now: the sync file
 * when configured, valid, and no switch is pending; otherwise the
 * built-in store (blocked sync files are never overwritten).
 */
function resolveActiveTarget() {
    const syncPath = getConfiguredSyncPath();
    if (!syncPath || isSyncSwitchPending()) {
        blockedSyncPath = null;
        return {path: getStorePath(), isSync: false, blocked: false};
    }
    if (GLib.file_test(syncPath, GLib.FileTest.IS_REGULAR)) {
        const probe = probeSyncFile(syncPath);
        if (!probe.valid) {
            blockedSyncPath = syncPath;
            return {path: getStorePath(), isSync: false, blocked: true};
        }
    }
    blockedSyncPath = null;
    return {path: syncPath, isSync: true, blocked: false};
}

/** True when writes/reads currently go to the configured sync file. */
export function isSyncFileMode() {
    return resolveActiveTarget().isSync;
}

/** True when a configured sync file exists but is unreadable (fallback active). */
export function isSyncFileBlocked() {
    return resolveActiveTarget().blocked;
}

/** The file load/save currently target (sync file or built-in store). */
export function getActiveStorePath() {
    return resolveActiveTarget().path;
}

/**
 * The settings snapshot stored in the configured sync file, or null
 * when no sync file is configured/applicable (missing, pending switch,
 * or unreadable — the last also blocks sync mode for this session).
 * The extension applies this at startup, before connecting its
 * settings-change handlers, so restoring `enable-history: false` from
 * a snapshot does not trigger the history-wipe handler.
 */
export function loadSyncFileSettingsSnapshot() {
    const syncPath = getConfiguredSyncPath();
    if (!syncPath || isSyncSwitchPending())
        return null;
    if (!GLib.file_test(syncPath, GLib.FileTest.IS_REGULAR))
        return null;
    try {
        const [ok, loaded] = Gio.File.new_for_path(syncPath).load_contents(null);
        if (!ok)
            return null;
        const parsed = parseSyncFile(new TextDecoder().decode(loaded));
        if (!parsed.ok) {
            blockedSyncPath = syncPath;
            return null;
        }
        blockedSyncPath = null;
        return parsed.settings;
    } catch {
        blockedSyncPath = syncPath;
        return null;
    }
}

export function getStoreDirPath() {
    return GLib.build_filenamev([
        GLib.get_user_data_dir(),
        STORE_DIR_NAME,
    ]);
}

export function getStorePath() {
    return GLib.build_filenamev([
        getStoreDirPath(),
        STORE_FILE_NAME,
    ]);
}

export function getStoreFile() {
    return Gio.File.new_for_path(getStorePath());
}

function backupCorruptStoreFileAt(path) {
    // Best-effort copy of an unreadable/corrupt built-in store next to
    // the original, so the next save does not silently destroy the
    // only copy of the data. (Sync files are never backed up over or
    // overwritten while blocked; they are shared/restored sources.)
    try {
        const [ok, contents] = Gio.File.new_for_path(path).load_contents(null);
        if (!ok)
            return;
        const backupFile = Gio.File.new_for_path(`${path}.bak`);
        backupFile.replace_contents(
            contents, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        GLib.chmod(`${path}.bak`, 0o600);
    } catch {
        // Backup is best-effort; starting empty is the fallback.
    }
}

function loadStoreFileAt(path, {backupCorrupt = false} = {}) {
    const file = Gio.File.new_for_path(path);
    const exists = GLib.file_test(path, GLib.FileTest.IS_REGULAR);
    let contents;
    try {
        const [ok, loaded] = file.load_contents(null);
        if (!ok) {
            if (exists && backupCorrupt)
                backupCorruptStoreFileAt(path);
            return deserialize('');
        }
        contents = new TextDecoder().decode(loaded);
    } catch {
        if (exists && backupCorrupt)
            backupCorruptStoreFileAt(path);
        return deserialize('');
    }

    if (contents.trim() === '')
        return deserialize('');

    try {
        JSON.parse(contents);
    } catch {
        if (backupCorrupt)
            backupCorruptStoreFileAt(path);
        return deserialize('');
    }
    return deserialize(contents);
}

/** Load the built-in store regardless of any configured sync file. */
export function loadBuiltInStoreFile() {
    return loadStoreFileAt(getStorePath(), {backupCorrupt: true});
}

export function loadStoreFile() {
    const target = resolveActiveTarget();
    // Corrupt-backup is only for the built-in store we own; a sync file
    // that turned unreadable is left untouched (blocked fallback).
    return loadStoreFileAt(target.path, {backupCorrupt: !target.isSync});
}

export function saveStoreFileAt(path, state, settingsSnapshot = null) {
    const file = Gio.File.new_for_path(path);
    const parent = file.get_parent()?.get_path() ?? null;
    if (parent) {
        GLib.mkdir_with_parents(parent, 0o700);
        // Only tighten permissions on the directory we own (the
        // built-in store dir). A sync folder is the user's (possibly
        // synced/shared) directory; never chmod it.
        if (path === getStorePath()) {
            try {
                GLib.chmod(parent, 0o700);
            } catch {
                // Best-effort.
            }
        }
    }

    // Unique temp name per write: the Shell and Preferences processes
    // can save concurrently, and a shared `.tmp` path would let one
    // process's rename steal the other's temp file.
    const tmpPath = `${path}.tmp-${GLib.random_int_range(0, 1 << 30)}`;
    const tmpFile = Gio.File.new_for_path(tmpPath);
    try {
        const bytes = new TextEncoder().encode(serialize(state, settingsSnapshot));
        tmpFile.replace_contents(
            bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        try {
            GLib.chmod(tmpPath, 0o600);
        } catch {
            // Best-effort (e.g. filesystem without POSIX modes).
        }
        tmpFile.move(file, Gio.FileCopyFlags.OVERWRITE, null, null);
    } catch (e) {
        try {
            GLib.unlink(tmpPath);
        } catch {
            // Temp file may not exist if replace_contents itself failed.
        }
        throw e;
    }
    try {
        GLib.chmod(path, 0o600);
    } catch {
        // Best-effort (see above).
    }
}

export function saveStoreFile(state) {
    const target = resolveActiveTarget();
    const snapshot = target.isSync ? collectStoreSettingsSnapshot() : null;
    saveStoreFileAt(target.path, state, snapshot);
}

/**
 * Reload-modify-write cycle used by both processes. `mutator(state)`
 * may return a value, which is passed through; returning false skips
 * the write. Targets the active store (sync file when configured and
 * usable, built-in otherwise) and, in sync mode, refreshes the
 * settings snapshot section from current GSettings.
 * @returns {{state: object, result: *}}
 */
export function updateStoreFile(mutator) {
    const state = loadStoreFile();
    const result = mutator(state);
    if (result !== false)
        saveStoreFile(state);
    return {state, result};
}
