import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    ManagedBlockScanner,
    parseGeneratedHeader,
} from './lib/hosts-status.js';

const SYSTEM_HOSTS_PATH = '/etc/hosts';
const HEADER_READ_BYTES = 8192;

// ── Paths ────────────────────────────────────────────────────────────────────

export function getGeneratedHostsPath() {
    return GLib.build_filenamev([
        GLib.get_user_cache_dir(), 'hosts-ads-blocker', 'hosts',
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
// instead of leaving it running orphaned inside GNOME Shell. pkexec
// processes are tracked separately and deliberately not force-killed:
// once authentication succeeds pkexec has exec'd apply-hosts.sh as root,
// and killing the unprivileged pkexec wrapper from here would neither
// stop that root child nor be able to signal it — it would only risk
// orphaning it mid-write. pkexec operations are short and auth-bound
// (cancel at the prompt, or they finish within moments), so they are
// left to complete/cancel on their own; direct children such as the
// aggregator are force-killed.
const activeSubprocesses = new Set();
const pkexecSubprocesses = new Set();

/** Terminate in-flight non-pkexec subprocesses, if any (see above). */
export function terminateActiveSubprocesses() {
    // force_exit() completions are delivered asynchronously, so nothing
    // mutates the set synchronously while iterating it.
    for (const proc of activeSubprocesses) {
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

        (argv[0] === 'pkexec' ? pkexecSubprocesses : activeSubprocesses).add(proc);
        proc.communicate_utf8_async(null, null, (_proc, res) => {
            activeSubprocesses.delete(_proc);
            pkexecSubprocesses.delete(_proc);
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
    const detail = (stderr ?? '').trim().split('\n').findLast(Boolean) ?? '';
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

function openFileAsync(file) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, null, (f, res) => {
            try {
                resolve(f.read_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function readChunkAsync(stream, maxBytes) {
    return new Promise((resolve, reject) => {
        stream.read_bytes_async(maxBytes, GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                resolve(s.read_bytes_finish(res));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// The applied block can make /etc/hosts tens of MB; scan it in chunks
// (stopping at the END marker) instead of loading the whole file.
const HOSTS_SCAN_CHUNK_BYTES = 64 * 1024;

async function fileHasManagedBlockAsync(path) {
    const stream = await openFileAsync(Gio.File.new_for_path(path));
    const scanner = new ManagedBlockScanner();
    const decoder = new TextDecoder();
    try {
        while (!scanner.found) {
            const bytes = await readChunkAsync(stream, HOSTS_SCAN_CHUNK_BYTES);
            if (bytes.get_size() === 0)
                break;
            scanner.push(decoder.decode(bytes.get_data(), {stream: true}));
        }
        if (!scanner.found) {
            scanner.push(decoder.decode());
            scanner.finish();
        }
        return scanner.found;
    } finally {
        try {
            stream.close(null);
        } catch {
            // Stream already closed or broken — nothing to clean up.
        }
    }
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
        failedSources: null,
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

/** Whether the managed Hosts Ads Blocker block is present in the system hosts file. */
export async function getSystemHostsApplied() {
    try {
        return await fileHasManagedBlockAsync(SYSTEM_HOSTS_PATH);
    } catch {
        return false;
    }
}
