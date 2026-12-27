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

export function loadStoreFile() {
    try {
        const [ok, contents] = getStoreFile().load_contents(null);
        if (!ok)
            return deserialize('');
        return deserialize(new TextDecoder().decode(contents));
    } catch {
        // Missing file (first run) or unreadable contents: start empty.
        return deserialize('');
    }
}

export function saveStoreFile(state) {
    const dirPath = getStoreDirPath();
    GLib.mkdir_with_parents(dirPath, 0o700);

    const tmpPath = `${getStorePath()}.tmp`;
    const tmpFile = Gio.File.new_for_path(tmpPath);
    const bytes = new TextEncoder().encode(serialize(state));
    tmpFile.replace_contents(
        bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    GLib.chmod(tmpPath, 0o600);
    tmpFile.move(
        getStoreFile(), Gio.FileCopyFlags.OVERWRITE, null, null);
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
