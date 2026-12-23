import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

// In seconds. The hub answers at once, so only starting curl takes time, and on a busy machine that took over 5 s (measured 2026-12-23). What a hook that is cut off carries never reaches the hub. Claude Code shows no text before its MessageDisplay hook has returned, so that one gets Claude Code's own default for it.
const HOOK_TIMEOUTS = {
	SessionStart: 30,
	SessionEnd: 30,
	UserPromptSubmit: 30,
	MessageDisplay: 10,
	PreToolUse: 30,
	PostToolUse: 30,
	PostToolUseFailure: 30,
	PermissionRequest: 3600,
	TaskCreated: 30,
	TaskCompleted: 30,
	Stop: 30,
	StopFailure: 30,
	Notification: 30,
} as const;

function shellQuote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

export interface OriginalStatusLine {
	command: string;
	padding?: number;
	hideVimModeIndicator?: boolean;
	refreshInterval?: number;
}

const REFRESH_SECONDS = 10;

// Claude Code writes the JSON and a newline to the command. The copy goes to the hub in the background, so a hub that does not answer never holds up the line, and eval runs the original command as whatever shell script it is, with the same input on its stdin.
function statusLine(socket: string, original: OriginalStatusLine | null): object {
	const copy = `input=$(cat); printf '%s\\n' "$input" | curl -sS -m 1 --unix-socket ${shellQuote(socket)} -H 'Content-Type: application/json' -H "X-Orfoni-Session: $ORFONI_SESSION" --data-binary @- http://localhost/status >/dev/null 2>&1 &`;
	if (original === null) return { type: 'command', command: copy, refreshInterval: REFRESH_SECONDS };
	const { command, refreshInterval, ...display } = original;
	// Claude Code reruns it by itself on /model and /effort; the interval brings both back within 10 s of a hub restart.
	return { type: 'command', command: `${copy} printf '%s\\n' "$input" | eval ${shellQuote(command)}`, ...display, refreshInterval: Math.min(refreshInterval ?? REFRESH_SECONDS, REFRESH_SECONDS) };
}

// Claude Code reads a file that a message mentions with its Read tool, which asks first for a file outside the session's folder, where the hub saves what you send.
function uploadReads(uploads: string): object {
	return { allow: [`Read(/${uploads}/**)`] };
}

export function hookSettings(socket: string, originalStatusLine: OriginalStatusLine | null, uploads: string): object {
	const hooks = Object.fromEntries(
		Object.entries(HOOK_TIMEOUTS).map(([hook, timeout]) => [
			hook,
			[
				{
					hooks: [
						{
							type: 'command',
							command: `curl -sS -m ${timeout} --unix-socket ${shellQuote(socket)} --data-binary @- -H 'Content-Type: application/json' -H "X-Orfoni-Session: $ORFONI_SESSION" http://localhost/hook 2>/dev/null || true`,
							timeout,
						},
					],
				},
			],
		]),
	);
	return { hooks, statusLine: statusLine(socket, originalStatusLine), permissions: uploadReads(uploads) };
}

const StatusLineSettings = z.object({
	statusLine: z.object({ command: z.string(), padding: z.number().optional(), hideVimModeIndicator: z.boolean().optional(), refreshInterval: z.number().optional() }),
});

// Without orfoni, Claude Code would run the status line of the first of these settings files that has one.
export async function originalStatusLine(projectDir: string, home: string): Promise<OriginalStatusLine | null> {
	for (const path of [join(projectDir, '.claude/settings.local.json'), join(projectDir, '.claude/settings.json'), join(home, '.claude/settings.json')]) {
		try {
			const settings = StatusLineSettings.safeParse(JSON.parse(await readFile(path, 'utf8')));
			if (settings.success) return settings.data.statusLine;
		} catch {
			// A settings file that is missing or does not parse has no status line to wrap.
		}
	}
	return null;
}
