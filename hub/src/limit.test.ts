import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { continueAt, failedTurn, MAX_CONTINUES } from './limit.js';

// The entries Claude Code 2.1.319 wrote on 2026-11-09 for a turn that ran into the 5-hour limit, and Claude Code 2.1.283 on 2026-10-15 for the weekly limit, with the message's usage left out and other IDs in place of theirs.
const fiveHour = {
	parentUuid: '0a4f4d0e-5b7c-4d0a-9f55-0e2b7c1a9d21',
	isSidechain: false,
	type: 'assistant',
	uuid: 'c3d0a2b1-7e44-4f6a-8b1d-2f5e9a7c4b30',
	timestamp: '2026-11-09T20:18:50.454Z',
	message: { id: '7b9e2c1d-4a6f-4e8b-9c3a-1d2e3f4a5b6c', model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', type: 'message', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 1am (Europe/Berlin)" }] },
	error: 'rate_limit',
	isApiErrorMessage: true,
	apiError: 'usage_limit_reached',
	apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1794268800, rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false } },
	quotaLimits: { status: 'rejected', resetsAt: 1794268800, unifiedRateLimitFallbackAvailable: false, rateLimitType: 'five_hour', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', upgradePaths: ['upgrade_plan', 'overage'], isUsingOverage: false },
	version: '2.1.319',
};
const weekly = {
	isSidechain: false,
	type: 'assistant',
	uuid: '5f0c7a4e-3c62-4f0e-9d0f-6f1d5b0c2a11',
	timestamp: '2026-10-15T10:56:34.529Z',
	message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your weekly limit · resets 1pm (Europe/Berlin)" }] },
	error: 'rate_limit',
	isApiErrorMessage: true,
	quotaLimits: { status: 'rejected', resetsAt: 1792062000, unifiedRateLimitFallbackAvailable: true, rateLimitType: 'seven_day', overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', upgradePaths: ['upgrade_plan', 'overage'], isUsingOverage: false },
	version: '2.1.283',
};
const reply = { isSidechain: false, type: 'assistant', uuid: 'b6a1d5f0-0c1e-4d57-8a43-0e3f6a6f2d10', timestamp: '2026-11-09T20:10:00.000Z', message: { model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } };
const prompt = { isSidechain: false, type: 'user', uuid: '0a4f4d0e-5b7c-4d0a-9f55-0e2b7c1a9d21', timestamp: '2026-11-09T20:09:00.000Z', message: { role: 'user', content: 'Go on' } };
const turnDuration = { type: 'system', subtype: 'turn_duration', durationMs: 1200, timestamp: '2026-11-09T20:18:50.471Z' };

// The entries Claude Code 2.1.334 wrote on 2026-12-02 for a message Opus 5.5 refused, and Claude Code 2.1.337 on 2026-12-07 for one Opus 4.8 refused, with the usage, the working folder and the request and message IDs left out or replaced.
const opusRefused = {
	parentUuid: '2b8f1c3e-6d4a-4f7b-9e0c-5a1d2c3b4e5f',
	isSidechain: false,
	type: 'assistant',
	uuid: '9c1e2d3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
	timestamp: '2026-12-02T17:22:03.798Z',
	message: { id: 'msg_01Refused', model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'refusal', stop_sequence: null, type: 'message', content: [{ type: 'thinking', thinking: '', signature: 'c2lnbmF0dXJl' }], stop_details: { type: 'refusal', category: 'general_harms', explanation: null, fallback_has_prefill_claim: true } },
	version: '2.1.334',
};
const noFallback = (model: string, version: string) => ({ parentUuid: '9c1e2d3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f', isSidechain: false, type: 'system', subtype: 'model_refusal_no_fallback', content: '', level: 'warning', originalModel: model, apiRefusalCategory: 'general_harms', apiRefusalExplanation: null, refusedUserMessageUuid: '0a4f4d0e-5b7c-4d0a-9f55-0e2b7c1a9d21', isMeta: false, uuid: '4d5e6f70-8192-4a3b-9c4d-5e6f708192a3', version });
const opusSynthetic = {
	parentUuid: '9c1e2d3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f',
	isSidechain: false,
	type: 'assistant',
	uuid: '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b',
	timestamp: '2026-12-02T17:22:03.865Z',
	message: {
		id: '1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9',
		container: null,
		model: '<synthetic>',
		role: 'assistant',
		stop_reason: 'refusal',
		stop_sequence: '',
		type: 'message',
		content: [{ type: 'text', text: "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations. Claude Code can't respond to this message with Opus 5.5.\n\nDouble press esc to edit your last message, or try a different model with /model." }],
		context_management: null,
		stop_details: { type: 'refusal', category: 'general_harms', explanation: null, fallback_has_prefill_claim: true },
		diagnostics: null,
	},
	error: 'invalid_request',
	isApiErrorMessage: true,
	refusingModel: 'claude-opus-5-5',
	refusedMessageId: 'msg_01Refused',
	requestId: 'req_01Refused',
	version: '2.1.334',
};
const olderSynthetic = {
	...opusSynthetic,
	timestamp: '2026-12-07T08:59:41.397Z',
	message: { ...opusSynthetic.message, content: [{ type: 'text', text: "API Error: Opus 4.8 can't help with this. Start a new session to continue.\n\nSend feedback with /feedback or learn more: https://www.anthropic.com/legal/aup\n\nDetails: `[general_harms]`" }], stop_details: { type: 'refusal', category: 'general_harms', explanation: null } },
	refusingModel: 'claude-opus-4-8',
	version: '2.1.337',
};
// Claude Code writes these after a turn's last entry, outside the conversation.
const lastPrompt = { type: 'last-prompt', lastPrompt: 'Go on', sessionId: '00893aaf-19fa-41d2-8238-13269b9b3ca0' };

let path: string;

function write(...entries: object[]): void {
	writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
}

beforeEach(() => {
	path = join(mkdtempSync(join(tmpdir(), 'orfoni-limit-')), 'transcript.jsonl');
});

describe('failedTurn', () => {
	test('reads when the limit resets from the entry Claude Code wrote for the failed turn, with the entries it writes after it', async () => {
		write(prompt, reply, prompt, fiveHour, turnDuration);
		expect(await failedTurn(path)).toEqual({ kind: 'limit', resetsAt: Date.parse('2026-11-10T00:00:00.000Z') });
	});

	test('reads it from an entry of a Claude Code that wrote only quotaLimits', async () => {
		write(prompt, weekly);
		expect(await failedTurn(path)).toEqual({ kind: 'limit', resetsAt: Date.parse('2026-10-15T11:00:00.000Z') });
	});

	// The entries Claude Code 2.1.354 wrote on 2026-12-23 for a message sent after the login had expired, and Claude Code 2.1.341 for a connection lost mid-response. Both carry details of their own where a limit has its reset time.
	test('a turn that failed on an expired login or a lost connection failed, whatever details its entry carries', async () => {
		const failed = (error: string, apiErrorParams: object, text: string) => ({ ...fiveHour, error, apiError: undefined, apiErrorParams, quotaLimits: undefined, message: { ...fiveHour.message, content: [{ type: 'text', text }] } });
		write(reply, prompt, failed('authentication_failed', { login_expired: true }, 'Login expired · Sign in again to continue'));
		expect(await failedTurn(path)).toEqual({ kind: 'other' });
		write(reply, prompt, failed('server_error', { connection: 'network', stream_cut_line: 'API Error: Connection lost mid-response.' }, 'API Error: Connection lost mid-response.'));
		expect(await failedTurn(path)).toEqual({ kind: 'other' });
	});

	test('a rate limit that names no reset is a limit without a reset time', async () => {
		write(prompt, { ...fiveHour, apiErrorParams: undefined, quotaLimits: undefined });
		expect(await failedTurn(path)).toEqual({ kind: 'limit', resetsAt: null });
		write(prompt, { ...fiveHour, apiErrorParams: undefined, quotaLimits: { status: 'rejected' } });
		expect(await failedTurn(path)).toEqual({ kind: 'limit', resetsAt: null });
	});

	test('names the model that refused the message, as Claude Code 2.1.334 wrote it for Opus 5.5 and 2.1.337 for Opus 4.8', async () => {
		write(prompt, opusRefused, noFallback('claude-opus-5-5', '2.1.334'), opusSynthetic, lastPrompt);
		expect(await failedTurn(path)).toEqual({ kind: 'refusal', model: 'claude-opus-5-5' });
		write(prompt, noFallback('claude-opus-4-8', '2.1.337'), olderSynthetic, lastPrompt);
		expect(await failedTurn(path)).toEqual({ kind: 'refusal', model: 'claude-opus-4-8' });
	});

	test('a turn that failed on another error is no limit and no refusal, also when it failed on invalid_request or names no refusing model', async () => {
		write(prompt, fiveHour, prompt, { ...reply, error: 'server_error', isApiErrorMessage: true });
		expect(await failedTurn(path)).toEqual({ kind: 'other' });
		write(prompt, { ...reply, message: { ...reply.message, model: '<synthetic>', stop_reason: 'stop_sequence' }, error: 'invalid_request', isApiErrorMessage: true });
		expect(await failedTurn(path)).toEqual({ kind: 'other' });
		write(prompt, { ...opusSynthetic, refusingModel: undefined });
		expect(await failedTurn(path)).toEqual({ kind: 'other' });
	});

	test('a transcript that does not end on a failed turn tells nothing yet, even when an earlier turn failed', async () => {
		write(prompt, fiveHour, prompt, reply);
		expect(await failedTurn(path)).toBeNull();
		write(prompt, opusSynthetic, prompt, reply);
		expect(await failedTurn(path)).toBeNull();
		write(prompt);
		expect(await failedTurn(path)).toBeNull();
	});

	test('a message after the failed turn starts another one, and one to a subagent does not', async () => {
		write(prompt, fiveHour, turnDuration, prompt);
		expect(await failedTurn(path)).toBeNull();
		write(prompt, fiveHour, { ...prompt, isSidechain: true });
		expect(await failedTurn(path)).toMatchObject({ kind: 'limit' });
	});

	test('a connection lost after a whole tool call, which the turn goes on from, is no failed turn', async () => {
		write(prompt, { ...reply, message: { ...reply.message, model: '<synthetic>', stop_reason: 'tool_use', content: [{ type: 'text', text: 'API Error: Connection lost mid-response. The response above may be incomplete.' }] }, error: 'server_error', isApiErrorMessage: true });
		expect(await failedTurn(path)).toBeNull();
	});

	test('a transcript that cannot be read tells nothing at all', async () => {
		expect(await failedTurn(join(path, 'missing.jsonl'))).toBeUndefined();
	});

	test('a refusal whose own entry Claude Code has not written yet tells nothing yet', async () => {
		write(prompt, opusRefused);
		expect(await failedTurn(path)).toBeNull();
		write(prompt, opusRefused, noFallback('claude-opus-5-5', '2.1.334'));
		expect(await failedTurn(path)).toBeNull();
	});

	test("a subagent's entries in the transcript do not count as the turn's", async () => {
		write(prompt, reply, { ...fiveHour, isSidechain: true });
		expect(await failedTurn(path)).toBeNull();
		write(prompt, reply, { ...opusSynthetic, isSidechain: true });
		expect(await failedTurn(path)).toBeNull();
	});

	test('finds the entry at the end of a transcript far larger than the part it reads, and skips a line Claude Code is still writing', async () => {
		const long = { ...reply, message: { ...reply.message, content: [{ type: 'text', text: 'x'.repeat(100_000) }] } };
		write(...Array.from({ length: 8 }, () => long), prompt, fiveHour, turnDuration);
		appendFileSync(path, '{"type":"assistant","message":{"content":[{"type":"te');
		expect(await failedTurn(path)).toEqual({ kind: 'limit', resetsAt: Date.parse('2026-11-10T00:00:00.000Z') });
	});
});

describe('continueAt', () => {
	const resetsAt = Date.parse('2026-11-10T00:00:00.000Z');
	const hit = Date.parse('2026-11-09T20:18:50.000Z');

	test('a minute after the limit resets', () => {
		expect(continueAt({ enabled: true, resetsAt, continues: 0, now: hit })).toBe(resetsAt + 60_000);
	});

	test('at once when the limit has reset already', () => {
		const now = resetsAt + 3_600_000;
		expect(continueAt({ enabled: true, resetsAt, continues: 0, now })).toBeLessThan(now);
	});

	test('never when the setting is off or the reset time is unknown', () => {
		expect(continueAt({ enabled: false, resetsAt, continues: 0, now: hit })).toBeNull();
		expect(continueAt({ enabled: true, resetsAt: null, continues: 0, now: hit })).toBeNull();
	});

	test('a continue the limit refused again is tried again after five minutes at the earliest, and no more once three in a row got nowhere', () => {
		const now = resetsAt + 62_000;
		expect(continueAt({ enabled: true, resetsAt, continues: 1, now })).toBe(now + 5 * 60_000);
		const later = Date.parse('2026-11-12T11:00:00.000Z');
		expect(continueAt({ enabled: true, resetsAt: later, continues: 1, now })).toBe(later + 60_000);
		expect(continueAt({ enabled: true, resetsAt, continues: MAX_CONTINUES, now })).toBeNull();
	});
});
