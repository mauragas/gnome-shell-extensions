import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {
    SNAPSHOT_BOOL_KEYS,
    SNAPSHOT_INT_KEYS,
    SNAPSHOT_STRV_KEYS,
    decideSyncTarget,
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
// is never overwritten — it stays available for recovery. Blocked is
// sticky per process: once a sync path is observed unreadable, this
// process keeps using the built-in store for that path until the file
// monitor confirms it parses again (retryBlockedSyncFile) or the
// process restarts. The host process registers its Gio.Settings via
// configureStoreSettings() so resolution/snapshots always see current
// values.
//
// Concurrency: Shell and Preferences are separate processes. Each
// reload-modify-write cycle (`updateStoreFile`) runs under a lock
// directory next to the target file and resolves the active target
// exactly once, so a load and its save can never hit different files
// and the two processes' snapshot writers cannot clobber each other.

export const STORE_DIR_NAME = 'clipboard-picker';
export const STORE_FILE_NAME = 'clipboard.json';

const SYNC_PATH_KEY = 'sync-file-path';
const SWITCH_PENDING_KEY = 'sync-file-switch-pending';

let configuredSettings = null;
// Sticky blocked state: the sync path observed unreadable in this
// process (see resolveActiveTarget). Actually read on every resolve.
let blockedSyncPath = null;
// Last resolveActiveTarget() result, keyed by a cheap fingerprint of
// (pending flag, sync path, file size+mtime) so repeated status
// queries do not re-read and re-parse the whole sync file.
let cachedTarget = null;

function invalidateTargetCache() {
    cachedTarget = null;
}

export function configureStoreSettings(settings) {
    configuredSettings = settings ?? null;
    blockedSyncPath = null;
    invalidateTargetCache();
    if (configuredSettings) {
        // Best-effort sweep of temp files orphaned by a crashed write
        // (older than 60s, so a concurrent live writer is untouched).
        try {
            sweepStaleStoreTempFiles();
        } catch {
            // Sweep is best-effort.
        }
    }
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
    if (!GLib.file_test(filePath, GLib.FileTest.IS_REGULAR)) {
        // Distinguish "missing" from "exists but not a regular file"
        // (directory/FIFO at the file path): the latter exists and is
        // invalid, so callers must not treat it as creatable state.
        if (GLib.file_test(filePath, GLib.FileTest.EXISTS))
            return {...empty, exists: true, resolvedPath: filePath, error: 'not a regular file'};
        return {...empty, resolvedPath: filePath};
    }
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

// Modification time via the typed FileInfo API (the stringly-typed
// time::* attribute getters assert on type in some GJS versions).
function fileModifiedUsec(info) {
    try {
        return info.get_modification_date_time()?.to_unix_usec() ?? 0;
    } catch {
        return 0;
    }
}

function syncFileFingerprint(syncPath) {
    if (!syncPath)
        return 'none';
    try {
        const info = Gio.File.new_for_path(syncPath).query_info(
            'standard::size',
            Gio.FileQueryInfoFlags.NONE, null);
        return `${syncPath}:${info.get_size()}:${fileModifiedUsec(info)}`;
    } catch {
        return `${syncPath}:missing`;
    }
}

/**
 * Resolve the file reads/writes should use right now: the sync file
 * when configured, valid, and no switch is pending; otherwise the
 * built-in store (blocked sync files are never overwritten). Once a
 * sync path is observed unreadable it stays blocked in this process
 * (blockedSyncPath, actually consulted here) until the file parses
 * again and retryBlockedSyncFile() clears it — no load/save pair can
 * flip targets mid-operation.
 */
function resolveActiveTarget() {
    const syncPath = getConfiguredSyncPath();
    const pending = isSyncSwitchPending();
    const fingerprint =
        `${pending ? 'pending' : 'active'}:${syncFileFingerprint(syncPath)}`;
    if (cachedTarget?.fingerprint === fingerprint)
        return {...cachedTarget.target};

    let target;
    if (syncPath && !pending && blockedSyncPath === syncPath) {
        target = {path: getStorePath(), isSync: false, blocked: true};
    } else {
        const exists = syncPath !== '' &&
            GLib.file_test(syncPath, GLib.FileTest.EXISTS);
        const isRegular = syncPath !== '' &&
            GLib.file_test(syncPath, GLib.FileTest.IS_REGULAR);
        const valid = exists && isRegular
            ? probeSyncFile(syncPath).valid
            : false;
        const decision = decideSyncTarget(
            {syncPath, pending, exists, isRegular, valid});
        if (decision.blocked)
            blockedSyncPath = syncPath;
        target = {
            path: decision.kind === 'sync' ? syncPath : getStorePath(),
            isSync: decision.kind === 'sync',
            blocked: decision.blocked,
        };
    }
    cachedTarget = {fingerprint, target};
    return {...target};
}

/**
 * Re-check a blocked sync file (called when a file monitor sees it
 * change). Clears the sticky blocked state only when the configured
 * path parses again; returns whether it unblocked.
 */
export function retryBlockedSyncFile() {
    if (!blockedSyncPath)
        return false;
    const syncPath = getConfiguredSyncPath();
    if (!syncPath || syncPath !== blockedSyncPath || isSyncSwitchPending())
        return false;
    if (!probeSyncFile(syncPath).valid)
        return false;
    blockedSyncPath = null;
    invalidateTargetCache();
    return true;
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
    if (blockedSyncPath === syncPath)
        return null;
    if (!GLib.file_test(syncPath, GLib.FileTest.IS_REGULAR)) {
        if (GLib.file_test(syncPath, GLib.FileTest.EXISTS)) {
            blockedSyncPath = syncPath;
            invalidateTargetCache();
        }
        return null;
    }
    try {
        const [ok, loaded] = Gio.File.new_for_path(syncPath).load_contents(null);
        if (!ok)
            return null;
        const parsed = parseSyncFile(new TextDecoder().decode(loaded));
        if (!parsed.ok) {
            blockedSyncPath = syncPath;
            invalidateTargetCache();
            return null;
        }
        if (blockedSyncPath === syncPath)
            blockedSyncPath = null;
        return parsed.settings;
    } catch {
        blockedSyncPath = syncPath;
        invalidateTargetCache();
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

/**
 * Follow symlinks to the real destination file. A sync file is often
 * a symlink into a synced folder; renaming a temp file over the link
 * itself would destroy the link and strand the real target. The temp
 * file is written next to (and renamed onto) the canonical target.
 */
function canonicalizeStorePath(path) {
    let current = path;
    const seen = new Set();
    for (let i = 0; i < 40; i++) {
        if (seen.has(current))
            break;
        seen.add(current);
        let linkTarget = null;
        try {
            const info = Gio.File.new_for_path(current).query_info(
                'standard::symlink-target',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            // Attribute is absent (not empty) for non-links; calling
            // get_symlink_target() then logs a GLib critical.
            linkTarget = info.has_attribute('standard::symlink-target')
                ? info.get_symlink_target()
                : null;
        } catch {
            break;
        }
        if (!linkTarget)
            break;
        const parent = Gio.File.new_for_path(current).get_parent();
        current = parent
            ? parent.resolve_relative_path(linkTarget).get_path()
            : linkTarget;
        if (!current)
            break;
    }
    return current;
}

/** Load the store file at an explicit path (e.g. a previous sync target). */
export function loadStoreFileAtPath(path) {
    return loadStoreFileAt(path, {backupCorrupt: path === getStorePath()});
}

function loadStoreFileFromTarget(target) {
    // Corrupt-backup is only for the built-in store we own; a sync file
    // that turned unreadable is left untouched (blocked fallback).
    return loadStoreFileAt(target.path, {backupCorrupt: !target.isSync});
}

export function loadStoreFile() {
    return loadStoreFileFromTarget(resolveActiveTarget());
}

// ── Cross-process lock ────────────────────────────────────────────────────
// The Shell and Preferences processes both run reload-modify-write
// cycles against the same file. A lock directory next to the target
// (mkdir is atomic) serializes those cycles. Acquisition is
// best-effort: bounded wait, stale-lock breaking, then proceeding
// unlocked rather than failing a clipboard write outright.

const LOCK_DIR_SUFFIX = '.lockdir';
const LOCK_RETRY_COUNT = 50;
const LOCK_RETRY_US = 10_000; // 10ms -> up to ~500ms wait
const LOCK_STALE_MS = 10_000;

function lockDirModifiedMs(lockPath) {
    try {
        const info = Gio.File.new_for_path(lockPath).query_info(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        return fileModifiedUsec(info) / 1000;
    } catch {
        return 0;
    }
}

function acquireStoreLock(targetPath) {
    const lockPath = `${canonicalizeStorePath(targetPath)}${LOCK_DIR_SUFFIX}`;
    try {
        const parent = Gio.File.new_for_path(targetPath).get_parent()?.get_path();
        if (parent)
            GLib.mkdir_with_parents(parent,
                targetPath === getStorePath() ? 0o700 : 0o777);
    } catch {
        // Parent creation happens again at save time; lock is best-effort.
    }
    for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt++) {
        try {
            GLib.mkdir(lockPath, 0o700);
            return lockPath;
        } catch {
            // Held by the other process (or stale).
        }
        const modifiedMs = lockDirModifiedMs(lockPath);
        const nowMs = GLib.get_real_time() / 1000;
        if (modifiedMs && nowMs - modifiedMs > LOCK_STALE_MS) {
            try {
                Gio.File.new_for_path(lockPath).delete(null);
            } catch {
                // Another process may be breaking it too; keep waiting.
            }
            continue;
        }
        GLib.usleep(LOCK_RETRY_US);
    }
    return null;
}

function releaseStoreLock(lockPath) {
    if (!lockPath)
        return;
    try {
        GLib.rmdir(lockPath);
    } catch {
        try {
            Gio.File.new_for_path(lockPath).delete(null);
        } catch {
            // Lock dir already gone.
        }
    }
}

function withStoreLock(targetPath, fn) {
    const lockPath = acquireStoreLock(targetPath);
    try {
        return fn();
    } finally {
        releaseStoreLock(lockPath);
    }
}

function saveStoreFileAtUnlocked(path, state, settingsSnapshot = null,
                                 {ownedDirectory = false} = {}) {
    const canonicalPath = canonicalizeStorePath(path);
    const file = Gio.File.new_for_path(canonicalPath);
    const parent = file.get_parent()?.get_path() ?? null;
    if (parent) {
        // Built-in store dir is ours (0700, enforced below). A sync
        // folder is the user's (possibly synced/shared) directory:
        // create missing parents umask-respecting (0777) and never
        // chmod an existing user folder.
        GLib.mkdir_with_parents(parent, ownedDirectory ? 0o700 : 0o777);
        if (ownedDirectory) {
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
    const tmpPath = `${canonicalPath}.tmp-${GLib.random_int_range(0, 1 << 30)}`;
    const tmpFile = Gio.File.new_for_path(tmpPath);
    try {
        const bytes = new TextEncoder().encode(serialize(state, settingsSnapshot));
        // PRIVATE creates the temp file 0600 from the start (no
        // chmod window where history is world-readable via umask).
        tmpFile.replace_contents(
            bytes, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION |
                Gio.FileCreateFlags.PRIVATE, null);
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
        GLib.chmod(canonicalPath, 0o600);
    } catch {
        // Best-effort (see above).
    }
    invalidateTargetCache();
}

export function saveStoreFileAt(path, state, settingsSnapshot = null) {
    withStoreLock(path, () =>
        saveStoreFileAtUnlocked(path, state, settingsSnapshot,
            {ownedDirectory: path === getStorePath()}));
}

function saveStoreFileToTarget(target, state) {
    const snapshot = target.isSync ? collectStoreSettingsSnapshot() : null;
    saveStoreFileAtUnlocked(target.path, state, snapshot,
        {ownedDirectory: !target.isSync});
}

export function saveStoreFile(state) {
    saveStoreFileToTarget(resolveActiveTarget(), state);
}

/**
 * Reload-modify-write cycle used by both processes. `mutator(state)`
 * may return a value, which is passed through; returning false skips
 * the write. The active target is resolved once (under the lock) and
 * the same target is used for both load and save. Targets the sync
 * file when configured and usable, built-in otherwise, and in sync
 * mode refreshes the settings snapshot section from current GSettings.
 * @returns {{state: object, result: *}}
 */
export function updateStoreFile(mutator) {
    return withStoreLock(resolveActiveTarget().path, () => {
        const target = resolveActiveTarget();
        const state = loadStoreFileFromTarget(target);
        const result = mutator(state);
        if (result !== false)
            saveStoreFileToTarget(target, state);
        return {state, result};
    });
}

/**
 * Write only the settings snapshot section into an existing, valid
 * sync file (the debounced snapshot writers use this instead of a
 * bare reload-modify-write). No-ops when no usable sync file exists,
 * so a settings toggle can never resurrect a deleted sync file as an
 * empty store or create one that was never seeded.
 */
export function writeSettingsSnapshotToSyncFile() {
    const initial = resolveActiveTarget();
    if (!initial.isSync ||
        !GLib.file_test(initial.path, GLib.FileTest.IS_REGULAR))
        return false;
    return withStoreLock(initial.path, () => {
        const target = resolveActiveTarget();
        if (!target.isSync ||
            !GLib.file_test(target.path, GLib.FileTest.IS_REGULAR))
            return false;
        const state = loadStoreFileFromTarget(target);
        saveStoreFileToTarget(target, state);
        return true;
    });
}

// ── Stale temp sweep ──────────────────────────────────────────────────────

function sweepStaleTempFilesIn(dirPath, baseName) {
    if (!dirPath || !baseName)
        return;
    let enumerator = null;
    try {
        enumerator = Gio.File.new_for_path(dirPath).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return;
    }
    const nowSec = GLib.get_real_time() / 1_000_000;
    try {
        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.startsWith(`${baseName}.tmp-`))
                continue;
            const modified = fileModifiedUsec(info) / 1_000_000;
            if (modified && nowSec - modified > 60) {
                try {
                    Gio.File.new_for_path(`${dirPath}/${name}`).delete(null);
                } catch {
                    // Best-effort.
                }
            }
        }
    } catch {
        // Best-effort.
    } finally {
        try {
            enumerator.close(null);
        } catch {
            // Already closed.
        }
    }
}

/** Delete orphaned `*.tmp-*` write leftovers older than 60 seconds. */
export function sweepStaleStoreTempFiles() {
    sweepStaleTempFilesIn(getStoreDirPath(), STORE_FILE_NAME);
    const syncPath = getConfiguredSyncPath();
    if (syncPath) {
        const canonical = canonicalizeStorePath(syncPath);
        const file = Gio.File.new_for_path(canonical);
        sweepStaleTempFilesIn(file.get_parent()?.get_path() ?? null,
            file.get_basename());
    }
}
