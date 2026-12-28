import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {
    deserialize,
    serialize,
} from './lib/clipboard-store.js';

// Shared on-disk store for the Shell extension and the preferences
// process: ~/.local/share/clipboard-picker/clipboard.json (dir 0700,
// file 0600). Writes are atomic via a temp file in the same directory
// followed by a rename, so a crash mid-write cannot corrupt the store.
//
// Both processes use reload-modify-write (`updateStoreFile`) instead of
// keeping a long-lived in-memory copy as the source of truth, which
// keeps Shell-side recording and Preferences-side edits from clobbering
// each other. Copies are user-paced and the file is small, so the
// synchronous IO here is acceptable.

export const STORE_DIR_NAME = 'clipboard-picker';
export const STORE_FILE_NAME = 'clipboard.json';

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

function backupCorruptStoreFile() {
    // Best-effort copy of an unreadable/corrupt store next to the original,
    // so the next save does not silently destroy the only copy of the data.
    try {
        const [ok, contents] = getStoreFile().load_contents(null);
        if (!ok)
            return;
        const backupFile = Gio.File.new_for_path(`${getStorePath()}.bak`);
        backupFile.replace_contents(
            contents, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        GLib.chmod(`${getStorePath()}.bak`, 0o600);
    } catch {
        // Backup is best-effort; starting empty is the fallback.
    }
}

export function loadStoreFile() {
    const exists = GLib.file_test(getStorePath(), GLib.FileTest.IS_REGULAR);
    let contents;
    try {
        const [ok, loaded] = getStoreFile().load_contents(null);
        if (!ok) {
            if (exists)
                backupCorruptStoreFile();
            return deserialize('');
        }
        contents = new TextDecoder().decode(loaded);
    } catch {
        if (exists)
            backupCorruptStoreFile();
        return deserialize('');
    }

    if (contents.trim() === '')
        return deserialize('');

    try {
        JSON.parse(contents);
    } catch {
        backupCorruptStoreFile();
        return deserialize('');
    }
    return deserialize(contents);
}

export function saveStoreFile(state) {
    const dirPath = getStoreDirPath();
    GLib.mkdir_with_parents(dirPath, 0o700);
    GLib.chmod(dirPath, 0o700);

    // Unique temp name per write: the Shell and Preferences processes can
    // save concurrently, and a shared `.tmp` path would let one process's
    // rename steal the other's temp file.
    const tmpPath = `${getStorePath()}.tmp-${GLib.random_int_range(0, 1 << 30)}`;
    const tmpFile = Gio.File.new_for_path(tmpPath);
    try {
        const bytes = new TextEncoder().encode(serialize(state));
        tmpFile.replace_contents(
            bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        GLib.chmod(tmpPath, 0o600);
        tmpFile.move(
            getStoreFile(), Gio.FileCopyFlags.OVERWRITE, null, null);
    } catch (e) {
        try {
            GLib.unlink(tmpPath);
        } catch {
            // Temp file may not exist if replace_contents itself failed.
        }
        throw e;
    }
    GLib.chmod(getStorePath(), 0o600);
}

/**
 * Reload-modify-write cycle used by both processes.
 * `mutator(state)` may return a value, which is passed through.
 * @returns {{state: object, result: *}}
 */
export function updateStoreFile(mutator) {
    const state = loadStoreFile();
    const result = mutator(state);
    if (result !== false)
        saveStoreFile(state);
    return {state, result};
}
