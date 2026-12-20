import * as fs from 'fs';
import * as core from '@actions/core';
import { randomUUID } from 'crypto';
import { SanitizeLogText } from '@rage-against-the-pixel/unity-cli';
import { FindLicenseExhaustedLine } from '@rage-against-the-pixel/unity-cli/dist/failure-markers';

const MAX_LINES = 200;

/**
 * Print the end of the editor log a failed Unity CLI command names, which is a temp file that is gone after the job.
 * @param output The output of the Unity CLI command.
 * @returns The log line that names an exhausted license seat, so the failure can be classified from it.
 */
export function PrintEditorLog(output: string): string | undefined {
    const logPath = output.match(/See log: ([^\r\n]+\.log)/)?.[1];

    if (!logPath) {
        return undefined;
    }

    let lines: string[];

    try {
        lines = SanitizeLogText(fs.readFileSync(logPath, 'utf8')).trimEnd().split(/\r?\n/);
    } catch (error) {
        core.warning(`Could not read the Unity editor log at ${logPath}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
    }

    // a log line must never run as a workflow command
    const token = randomUUID();
    core.startGroup(`Unity editor log, last ${Math.min(lines.length, MAX_LINES)} of ${lines.length} lines: ${logPath}`);
    core.info(`::stop-commands::${token}`);
    core.info(lines.slice(-MAX_LINES).join('\n'));
    core.info(`::${token}::`);
    core.endGroup();
    return FindLicenseExhaustedLine(lines);
}