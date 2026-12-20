import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as core from '@actions/core';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import { SanitizeLogText } from '@rage-against-the-pixel/unity-cli';
import { ClassifyFailure, LICENSE_EXHAUSTED_MARKER } from '@rage-against-the-pixel/unity-cli/dist/failure-markers';

const MAX_LINES = 200;
const MAX_LINE_LENGTH = 4096;
/** In bytes, line breaks included. */
const MAX_TAIL_LENGTH = 256 * 1024;
const CHUNK_SIZE = 64 * 1024;
/** Longer than any phrase that names an exhausted license, so one that crosses two chunks is still found. */
const CHUNK_OVERLAP = 64;

/**
 * List the temp folders the Unity CLI keeps editor logs of project creation in.
 * Taken before a command, it tells the folder of that command from those of earlier ones.
 * @returns The folder names, or undefined when the temp directory can't be listed.
 */
export function GetEditorLogFolders(): Set<string> | undefined {
    try {
        return new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('unity-hub-cli-create-')));
    } catch {
        return undefined;
    }
}

/**
 * Print the end of the editor log a failed Unity CLI command names, which is a temp file that is gone after the job.
 * @param output The output of the Unity CLI command.
 * @param earlierFolders The log folders that existed before the command started. Without them, no log is read.
 * @returns Whether the log names an exhausted license seat.
 */
export function PrintEditorLog(output: string, earlierFolders: Set<string> | undefined): boolean {
    const logPath = output.match(/See log: ([^\r\n]+[\\/]unity-hub-cli-create-[\w-]+[\\/]Editor\.log)/)?.[1];

    if (!logPath || !earlierFolders || earlierFolders.has(path.basename(path.dirname(logPath))) || !isInTemp(logPath)) {
        return false;
    }

    let log: { tail: string[]; total: number; licenseExhausted: boolean };

    try {
        log = readLog(logPath);
    } catch (error) {
        core.warning(`Could not read the Unity editor log at ${logPath}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
    }

    // a log line must never run as a workflow command
    const token = randomUUID();
    core.startGroup(`Unity editor log, last ${log.tail.length} of ${log.total} lines: ${logPath}`);
    core.info(`::stop-commands::${token}`);
    core.info(log.tail.join('\n'));
    core.info(`::${token}::`);
    core.endGroup();
    return log.licenseExhausted;
}

/**
 * Read a log in chunks, keeping only its sanitized tail and whether it names an exhausted license seat.
 * @param logPath The path of the log.
 */
function readLog(logPath: string) {
    const tail: string[] = [];
    let tailLength = 0;
    let total = 0;
    let licenseExhausted = false;

    const addLine = (text: string) => {
        const line = SanitizeLogText(cutLine(text));
        total++;
        tail.push(line);
        tailLength += Buffer.byteLength(line) + 1;

        while (tail.length > MAX_LINES || tailLength > MAX_TAIL_LENGTH) {
            tailLength -= Buffer.byteLength(tail.shift()!) + 1;
        }
    };

    // a pipe in place of the log must not block the open
    const file = fs.openSync(logPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));

    try {
        // the size at the start, so an editor that still writes to the log can't keep this going
        let remaining = verifyLog(file, logPath);
        const decoder = new StringDecoder('utf8');
        const chunk = Buffer.alloc(CHUNK_SIZE);
        let overlap = '';
        let pending = '';
        let count: number;

        while ((count = fs.readSync(file, chunk, 0, Math.min(CHUNK_SIZE, remaining), null)) > 0) {
            remaining -= count;
            const text = decoder.write(chunk.subarray(0, count));
            licenseExhausted ||= ClassifyFailure(overlap + text) === LICENSE_EXHAUSTED_MARKER;
            overlap = (overlap + text).slice(-CHUNK_OVERLAP);
            const lines = (pending + text).split('\n');
            // the rest of a line that is already too long is not kept
            pending = lines.pop()!.slice(0, MAX_LINE_LENGTH + 1);
            lines.forEach(line => addLine(line.replace(/\r$/, '')));
        }

        if (pending) {
            addLine(pending);
        }
    } finally {
        fs.closeSync(file);
    }

    return { tail, total, licenseExhausted };
}

/**
 * Whether a path names a file in a folder directly in the temp directory, without touching the path.
 * @param logPath The path of the log.
 */
function isInTemp(logPath: string): boolean {
    const normalize = (dir: string) => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
    const parent = normalize(path.dirname(path.dirname(logPath)));
    // the Unity CLI can print the temp directory with its links resolved, as on macOS
    return parent === normalize(os.tmpdir()) || parent === normalize(fs.realpathSync.native(os.tmpdir()));
}

/**
 * Make sure an opened log is a regular file in a folder of this user, and that no link led to it: the path comes from
 * command output, and the log is printed to a workflow log anyone may read.
 * @param file The opened log.
 * @param logPath The path it was opened with.
 * @returns The size of the log.
 */
function verifyLog(file: number, logPath: string): number {
    const opened = fs.fstatSync(file, { bigint: true });
    const named = fs.lstatSync(logPath, { bigint: true });
    const folder = fs.lstatSync(path.dirname(logPath));

    if (!opened.isFile() || opened.nlink !== BigInt(1) || !named.isFile() || opened.ino !== named.ino || opened.dev !== named.dev) {
        throw new Error('it is not a regular file with a single name');
    }

    if (!folder.isDirectory() || (process.getuid && folder.uid !== process.getuid())) {
        throw new Error('its folder is not a directory of this user');
    }

    return Number(opened.size);
}
/**
 * Cut a line that is too long at a space, so no part of a token is left that is too short to be redacted.
 * @param line The line.
 */
function cutLine(line: string): string {
    if (line.length <= MAX_LINE_LENGTH) {
        return line;
    }

    const start = line.slice(0, MAX_LINE_LENGTH);
    return `${start.slice(0, Math.max(start.lastIndexOf(' '), start.lastIndexOf('\t')) + 1)}[line cut]`;
}
