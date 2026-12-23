import { open } from 'node:fs/promises';
import { z } from 'zod';

// What the hub types into a session to go on from a turn that failed.
export const CONTINUE_TEXT = 'continue';
// A message sent on the second a limit resets can still be refused, so the hub waits a minute past it.
const RESET_MARGIN_MS = 60_000;
// After a continue the limit refused, the hub tries again a few minutes later at the earliest, and stops once this many in a row got Claude nowhere.
const RETRY_MS = 5 * 60_000;
export const MAX_CONTINUES = 3;
// The failed turn's entry is the transcript's last assistant entry, with only a few short entries after it.
const TAIL_BYTES = 256 * 1024;

const Reset = z.object({ resetsAt: z.number() });

// Claude Code ends a turn that ran into a plan limit with an assistant entry of its own, which carries error "rate_limit" and the limit's reset time in seconds since the epoch: under quotaLimits from 2.1.265 on, and also under apiErrorParams from 2.1.319 on, where other errors keep details of their own. It ends a turn that a model refused the same way, with error "invalid_request", stop_reason "refusal" and the model's ID under refusingModel (seen from 2.1.325 to 2.1.337). The hooks and the Agent SDK's transcript reader leave all of these out.
const Entry = z.object({
	type: z.enum(['assistant', 'user']),
	isSidechain: z.boolean().optional(),
	message: z.object({ stop_reason: z.string().nullish() }).optional(),
	error: z.string().optional(),
	apiErrorParams: z.object({ rate_limit_info: z.unknown().optional() }).optional(),
	quotaLimits: z.unknown().optional(),
});
const Refusal = z.object({ message: z.object({ stop_reason: z.literal('refusal') }), refusingModel: z.string() });

// How the transcript's last turn failed: on a plan limit, with its reset time in milliseconds since the epoch when Claude Code named one, on a model that refused the message, or on another error.
export type FailedTurn = { kind: 'limit'; resetsAt: number | null } | { kind: 'refusal'; model: string } | { kind: 'other' };

export async function tail(path: string): Promise<string | null> {
	try {
		const file = await open(path, 'r');
		try {
			const { size } = await file.stat();
			const length = Math.min(size, TAIL_BYTES);
			const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length);
			return buffer.subarray(0, bytesRead).toString('utf8');
		} finally {
			await file.close();
		}
	} catch {
		return null;
	}
}

// null when the transcript does not end on a failed turn, as while Claude Code has not written the failure yet or when something other than a turn failed, and undefined when it cannot be read.
export async function failedTurn(transcriptPath: string): Promise<FailedTurn | null | undefined> {
	const text = await tail(transcriptPath);
	if (text === null) return undefined;
	for (const line of text.split('\n').reverse()) {
		let raw: unknown;
		try {
			raw = JSON.parse(line);
		} catch {
			// The tail starts in the middle of a line, and Claude Code may be writing the last one.
			continue;
		}
		const entry = Entry.safeParse(raw);
		if (!entry.success || entry.data.isSidechain) continue;
		const { error, message, apiErrorParams, quotaLimits } = entry.data;
		// A connection lost after a whole tool call leaves an error with stop_reason "tool_use", and the turn goes on with that call, as it did all 24 times in the transcripts on the VPS up to 2026-12-14.
		if (error === undefined || message?.stop_reason === 'tool_use') return null;
		if (error === 'rate_limit') {
			for (const info of [apiErrorParams?.rate_limit_info, quotaLimits]) {
				const reset = Reset.safeParse(info);
				if (reset.success) return { kind: 'limit', resetsAt: reset.data.resetsAt * 1000 };
			}
			return { kind: 'limit', resetsAt: null };
		}
		const refusal = Refusal.safeParse(raw);
		return refusal.success ? { kind: 'refusal', model: refusal.data.refusingModel } : { kind: 'other' };
	}
	return null;
}

// When the hub sends continue to a session that ran into a limit, or null when it does not: the setting is off, the reset time is unknown, or the continues before got Claude nowhere.
export function continueAt({ enabled, resetsAt, continues, now }: { enabled: boolean; resetsAt: number | null; continues: number; now: number }): number | null {
	if (!enabled || resetsAt === null || continues >= MAX_CONTINUES) return null;
	return Math.max(resetsAt + RESET_MARGIN_MS, continues > 0 ? now + RETRY_MS : 0);
}

// The errors Claude Code ends a turn on when the API failed and not the request, such as a connection lost mid-response, so the same request goes through a moment later. Claude Code has already retried a request the API refused, so the hub waits longer after each continue that failed again.
const PASSING_ERRORS = new Set(['server_error', 'overloaded']);
// One wait for each of the MAX_CONTINUES continues, and the first leaves you time to stop the session.
const ERROR_WAITS_MS: readonly number[] = [30_000, 2 * 60_000, 10 * 60_000];

export function passes(error: string): boolean {
	return PASSING_ERRORS.has(error);
}

// When the hub sends continue to a session whose turn ended on an API error that passes, or null once the continues before got Claude nowhere.
export function continueAfterError(continues: number, failedAt: number): number | null {
	const wait = ERROR_WAITS_MS[continues];
	return wait === undefined ? null : failedAt + wait;
}
