import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    hasManagedBlock,
    parseGeneratedHeader,
} from './lib/hosts-status.js';

const SYSTEM_HOSTS_PATH = '/etc/hosts';
const HEADER_READ_BYTES = 8192;

// ── Paths ────────────────────────────────────────────────────────────────────

export function getGeneratedHostsPath() {
    return GLib.build_filenamev([
        GLib.get_user_cache_dir(), 'adaway-hosts', 'hosts',
    ]);
}

export function getAggregatorPath(extensionPath) {
    return GLib.build_filenamev([extensionPath, 'service', 'aggregator.py']);
}

export function getApplyScriptPath(extensionPath) {
    return GLib.build_filenamev([extensionPath, 'service', 'apply-hosts.sh']);
}

// ── Subprocess helpers ───────────────────────────────────────────────────────

// Subprocesses currently in flight, so disable() can stop a long update
// instead of leaving it running orphaned inside GNOME Shell.
const activeSubprocesses = new Set();

/** Terminate every subprocess started via runCommandAsync(), if any. */
export function terminateActiveSubprocesses() {
    for (const proc of [...activeSubprocesses]) {
        try {
            proc.force_exit();
        } catch {
            try {
                proc.send_signal(GLib.SIGKILL);
            } catch {
                // Already gone — nothing left to terminate.
            }
        }
    }
}

/**
 * Run a command with fixed argv (no shell) and captured output.
 * Resolves with {exitCode, stdout, stderr}.
 */
export function runCommandAsync(argv) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            reject(e);
            return;
        }

        activeSubprocesses.add(proc);
        proc.communicate_utf8_async(null, null, (_proc, res) => {
            activeSubprocesses.delete(_proc);
            try {
                const [, stdout, stderr] = _proc.communicate_utf8_finish(res);
                resolve({
                    exitCode: _proc.get_exit_status(),
                    stdout: stdout ?? '',
                    stderr: stderr ?? '',
                });
            } catch (e) {
                reject(e);
            }
        });
    });
}

function exitError(commandLabel, {exitCode, stderr}) {
    const detail = (stderr ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
    const suffix = detail ? `: ${detail}` : '';
    return new Error(`${commandLabel} failed (exit ${exitCode})${suffix}`);
}

/** Download and aggregate blocklists via the Python service. */
export async function runAggregator({extensionPath, level, ip, threads, outputPath}) {
    const result = await runCommandAsync([
        'python3',
        getAggregatorPath(extensionPath),
        '--level', level,
        '--ip', ip,
        '--threads', String(threads),
        '--output', outputPath,
    ]);

    if (result.exitCode !== 0)
        throw exitError('Blocklist update', result);

    return result;
}

/**
 * Apply ('apply') or remove ('remove') the managed block in the system
 * hosts file via pkexec. The generated file path is only used for apply.
 */
export async function runApplyScript({extensionPath, action, generatedPath = null}) {
    const argv = ['pkexec', getApplyScriptPath(extensionPath), action];
    if (generatedPath)
        argv.push(generatedPath);

    const result = await runCommandAsync(argv);

    if (result.exitCode !== 0) {
        // pkexec exits 126 when the authentication dialog is dismissed.
        if (result.exitCode === 126)
            throw new Error('Administrator authentication cancelled');

        throw exitError('Updating the system hosts file', result);
    }

    return result;
}

// ── File status helpers ──────────────────────────────────────────────────────

function readFilePrefixAsync(file, maxBytes) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch (e) {
                reject(e);
                return;
            }

            stream.read_bytes_async(maxBytes, GLib.PRIORITY_DEFAULT, null, (s, r) => {
                try {
                    const bytes = s.read_bytes_finish(r);
                    resolve(bytes.get_data() ?? new Uint8Array(0));
                } catch (e) {
                    reject(e);
                } finally {
                    try {
                        stream.close(null);
                    } catch {
                        // Stream already closed or broken — nothing to clean up.
                    }
                }
            });
        });
    });
}

function readWholeFileAsync(file) {
    return new Promise((resolve, reject) => {
        file.load_contents_async(null, (f, res) => {
            try {
                const [, contents] = f.load_contents_finish(res);
                resolve(new TextDecoder().decode(contents));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/**
 * Status of the generated blocklist file: existence plus parsed header
 * metadata. Resolves to {exists: false, ...} when no file exists yet.
 */
export async function getGeneratedStatus() {
    const path = getGeneratedHostsPath();
    const file = Gio.File.new_for_path(path);
    const empty = {
        exists: false,
        level: null,
        sources: null,
        uniqueHosts: null,
        generatedAt: null,
    };

    try {
        const bytes = await readFilePrefixAsync(file, HEADER_READ_BYTES);
        const header = parseGeneratedHeader(new TextDecoder().decode(bytes));
        return {exists: true, ...header};
    } catch {
        return empty;
    }
}

/** Whether the managed AdAway block is present in the system hosts file. */
export async function getSystemHostsApplied() {
    try {
        const text = await readWholeFileAsync(Gio.File.new_for_path(SYSTEM_HOSTS_PATH));
        return hasManagedBlock(text);
    } catch {
        return false;
    }
}
