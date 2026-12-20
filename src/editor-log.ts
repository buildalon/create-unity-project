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
const MAX_TAIL_LENGTH = 256 * 1024;
const CHUNK_SIZE = 64 * 1024;
/** Longer than any phrase that names an exhausted license, so one that crosses two chunks is still found. */
const CHUNK_OVERLAP = 64;

/**
 * List the temp folders the Unity CLI keeps editor logs of project creation in.
 * Taken before a command, it tells the folder of that command from those of earlier ones.
 */
export function GetEditorLogFolders(): Set<string> {
    try {
        return new Set(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('unity-hub-cli-create-')));
    } catch {
        return new Set();
    }
}

/**
 * Print the end of the editor log a failed Unity CLI command names, which is a temp file that is gone after the job.
 * @param output The output of the Unity CLI command.
 * @param earlierFolders The log folders that existed before the command started.
 * @returns Whether the log names an exhausted license seat.
 */
export function PrintEditorLog(output: string, earlierFolders: Set<string>): boolean {
    // only the folder name comes from the output, so it can't lead to another file on the runner
    const folder = output.match(/See log: [^\r\n]*[\\/](unity-hub-cli-create-[\w-]+)[\\/]Editor\.log/)?.[1];

    if (!folder || earlierFolders.has(folder)) {
        return false;
    }

    const logPath = path.join(os.tmpdir(), folder, 'Editor.log');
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
        tailLength += line.length;

        while (tail.length > MAX_LINES || tailLength > MAX_TAIL_LENGTH) {
            tailLength -= tail.shift()!.length;
        }
    };

    const file = fs.openSync(logPath, 'r');

    try {
        const decoder = new StringDecoder('utf8');
        const chunk = Buffer.alloc(CHUNK_SIZE);
        let overlap = '';
        let pending = '';
        let count: number;

        while ((count = fs.readSync(file, chunk, 0, CHUNK_SIZE, null)) > 0) {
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
