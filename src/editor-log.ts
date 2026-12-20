import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as core from '@actions/core';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import { SanitizeLogText } from '@rage-against-the-pixel/unity-cli';
import { FindLicenseExhaustedLine } from '@rage-against-the-pixel/unity-cli/dist/failure-markers';

const MAX_LINES = 200;
const MAX_LINE_LENGTH = 4096;
const MAX_TAIL_LENGTH = 256 * 1024;
const CHUNK_SIZE = 64 * 1024;

/**
 * Print the end of the editor log a failed Unity CLI command names, which is a temp file that is gone after the job.
 * @param output The output of the Unity CLI command.
 * @param startedAt When the command was started, in milliseconds since the epoch.
 * @returns The log line that names an exhausted license seat, so the failure can be classified from it.
 */
export function PrintEditorLog(output: string, startedAt: number): string | undefined {
    const logPath = output.match(/See log: ([^\r\n]+\.log)/)?.[1];

    if (!logPath) {
        return undefined;
    }

    let log: { tail: string[]; total: number; licenseLine: string | undefined };

    try {
        log = readLog(logPath, startedAt);
    } catch (error) {
        core.warning(`Could not read the Unity editor log at ${logPath}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }

    // a log line must never run as a workflow command
    const token = randomUUID();
    core.startGroup(`Unity editor log, last ${log.tail.length} of ${log.total} lines: ${logPath}`);
    core.info(`::stop-commands::${token}`);
    core.info(log.tail.join('\n'));
    core.info(`::${token}::`);
    core.endGroup();
    return log.licenseLine;
}

/**
 * Read a log in chunks, keeping only its sanitized tail and the first line that names an exhausted license seat.
 * @param logPath The path of the log, which must be a file in the temp directory that was written since the command started.
 * @param startedAt When the command was started, in milliseconds since the epoch.
 */
function readLog(logPath: string, startedAt: number) {
    // the path comes from command output, so it must not lead to any other file on the runner
    const realPath = fs.realpathSync.native(logPath);
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), realPath);

    if (relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)) {
        throw new Error('it is not in the temp directory');
    }

    const file = fs.openSync(realPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));

    try {
        const stats = fs.fstatSync(file);

        // some file systems only keep whole seconds
        if (!stats.isFile() || stats.mtimeMs < Math.floor(startedAt / 1000) * 1000) {
            throw new Error('it is not a log this command wrote');
        }

        const tail: string[] = [];
        let tailLength = 0;
        let total = 0;
        let licenseLine: string | undefined = undefined;

        const addLine = (text: string) => {
            // cut at a space, so no part of a token is left that is too short to be redacted
            const line = SanitizeLogText(text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH).replace(/\S+$/, '')}[line cut]` : text);
            total++;
            licenseLine ??= FindLicenseExhaustedLine([line]);
            tail.push(line);
            tailLength += line.length;

            while (tail.length > MAX_LINES || tailLength > MAX_TAIL_LENGTH) {
                tailLength -= tail.shift()!.length;
            }
        };

        const decoder = new StringDecoder('utf8');
        const chunk = Buffer.alloc(CHUNK_SIZE);
        let pending = '';
        let count: number;

        while ((count = fs.readSync(file, chunk, 0, CHUNK_SIZE, null)) > 0) {
            const lines = (pending + decoder.write(chunk.subarray(0, count))).split('\n');
            // the rest of a line that is already too long is not kept
            pending = lines.pop()!.slice(0, MAX_LINE_LENGTH + 1);
            lines.forEach(line => addLine(line.replace(/\r$/, '')));
        }

        pending += decoder.end();

        if (pending) {
            addLine(pending);
        }

        return { tail, total, licenseLine };
    } finally {
        fs.closeSync(file);
    }
}
