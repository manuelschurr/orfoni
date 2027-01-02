import { ClaudeSessionId, RequestId, type ChatItem } from '@orfoni/protocol';
import { describe, expect, test } from 'vitest';
import type { Activity } from '../activity.js';
import type { HookEvent } from '../hooks/events.js';
import type { StatusLine } from '../status-line.js';
import { emptySession, reduce, unread, type SessionInput, type SessionModel } from './reduce.js';
import { taskProgress } from './tasks.js';

const first = ClaudeSessionId.parse('03e013df-1dd4-4168-8b32-2e3881a83f76');
const second = ClaudeSessionId.parse('7dc09cb7-52a0-432d-96d1-96f2f3904ec0');
const req1 = RequestId.parse('req-1');
const req2 = RequestId.parse('req-2');

type EventBody<T extends HookEvent['type']> = Omit<Extract<HookEvent, { type: T }>, 'type' | 'claudeSessionId'>;

function hook<T extends HookEvent['type']>(type: T, body: EventBody<T>, at: number, claudeSessionId = first): SessionInput {
	return { kind: 'hook', event: { type, claudeSessionId, ...body } as HookEvent, at };
}

function run(...inputs: SessionInput[]): SessionModel {
	return inputs.reduce(reduce, emptySession(0, first));
}

const started = hook('session_start', { source: 'startup' }, 1);
const prompted = hook('prompt', { text: 'hi' }, 2);

function approval(requestId: RequestId): ChatItem {
	return { kind: 'approval', requestId, toolName: 'Write', input: { file_path: 'a.txt' }, status: 'pending' };
}

describe('reduce', () => {
	test('emptySession starts idle with no conversation, no summary, no tasks, no reported model, and no activity', () => {
		const model = emptySession(7, first);
		expect(model).toMatchObject({ state: 'idle', stateSince: 7, claudeSessionId: first, chat: [], openRequests: [], viewing: false, chatStartedAt: null, summary: null, taskList: [], statusLine: null, activity: null });
		expect(taskProgress(model)).toBeNull();
	});

	// The hub saves its state whenever this is another object, and the context moves with every reply.
	test('what a session ran on stays the same object while only the context moves, and changes with the model or the effort', () => {
		const reports = (id: string, effort: string, context: number): SessionInput => ({ kind: 'status_line', statusLine: { model: { id, name: id }, effort, context, plan: null }, at: 3 });
		const reported = run(started, reports('claude-opus-5-5', 'high', 10));
		expect(reported.ranOn).toEqual({ model: 'claude-opus-5-5', effort: 'high' });
		const moved = reduce(reported, reports('claude-opus-5-5', 'high', 20));
		expect(moved.statusLine?.context).toBe(20);
		expect(moved.ranOn).toBe(reported.ranOn);
		expect(reduce(moved, { kind: 'pane_exited', at: 4 }).ranOn).toBe(reported.ranOn);
		expect(reduce(moved, reports('claude-opus-5-5', 'max', 20)).ranOn).toEqual({ model: 'claude-opus-5-5', effort: 'max' });
		expect(reduce(moved, reports('claude-opus-4-8', 'high', 20)).ranOn).toEqual({ model: 'claude-opus-4-8', effort: 'high' });
	});

	// Claude Code tells Claude about a finished background task or a monitor's event in a message of its own, which fires the prompt hook like one you typed.
	test('a task notification Claude Code sends Claude shows as a notice with its summary and event, not as a message from you', () => {
		const text = `<task-notification>\n<task-id>bcc2900fg</task-id>\n<summary>Monitor event: "SD probe on n1, n5 and n0"</summary>\n<event>n5 B t 1024 25: write 1164 KB/s</event>\nIf this event is something the user would act on now, send a PushNotification. Routine or benign output doesn't need one.\n</task-notification>`;
		const model = run(started, hook('prompt', { text }, 2));
		expect(model.chat).toEqual([{ kind: 'notice', id: expect.any(String), text: 'Monitor event: "SD probe on n1, n5 and n0": n5 B t 1024 25: write 1164 KB/s', at: 2 }]);
		expect(model.state).toBe('working');
	});

	// Claude Code hands Claude a subagent's report, or another session's message, in a message of its own, which fires the prompt hook like one you typed.
	test('a subagent report shows as a message from that subagent, not as one from you, and its turn counts as a task\'s', () => {
		const text = '<agent-message from="a26ea0c1f9122457e">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  pong\n</agent-message>';
		const model = run(started, hook('prompt', { text }, 2));
		expect(model.chat).toEqual([{ kind: 'peer', id: expect.any(String), from: { kind: 'subagent', agentId: 'a26ea0c1f9122457e' }, text: 'pong', at: 2 }]);
		expect(model).toMatchObject({ state: 'working', turnFrom: 'task' });
		expect(run(started, hook('prompt', { text }, 2), hook('stop', { lastAssistantMessage: 'It said pong.' }, 3))).toMatchObject({ state: 'idle', lastTurnEndedAt: null });
	});

	// Claude Code hands Claude a report that comes in while it works in the middle of the turn, so the answer to your message is still to come.
	test('a turn you started stays yours when a subagent or a background task reports in the middle of it', () => {
		const report = '<agent-message from="a02d9d2fbddd153bb">\n[Subagent hand-back] The report follows:\n  Two of the three pages were read.\n</agent-message>';
		const notice = '<task-notification>\n<task-id>b1</task-id>\n<summary>Build finished</summary>\n</task-notification>';
		for (const text of [report, notice]) {
			const reported = run(started, prompted, hook('prompt', { text }, 3));
			expect(reported).toMatchObject({ state: 'working', turnFrom: 'you' });
			expect(reduce(reported, hook('stop', { lastAssistantMessage: null }, 4))).toMatchObject({ state: 'answered', lastTurnEndedAt: 4 });
		}
	});

	// The list shows how long a session has been quiet, which a restart, opening it, an approval answered or Claude Code exiting says nothing about.
	test('the last activity moves with a message to Claude, a finished reply, a request, and the end of a turn, and with nothing else', () => {
		const approvalId = RequestId.parse('r-active');
		const chain: [SessionInput, number][] = [
			[started, 0],
			[prompted, 2],
			[hook('assistant_text', { messageId: 'm1', index: 0, delta: 'Wor', final: false }, 3), 2],
			[hook('assistant_text', { messageId: 'm1', index: 1, delta: 'king on it.', final: true }, 4), 4],
			[hook('tool_start', { toolUseId: 't1', name: 'Bash', input: { command: 'ls' } }, 5), 4],
			[{ kind: 'request_opened', requestId: approvalId, item: approval(approvalId), at: 6 }, 6],
			[{ kind: 'request_closed', requestId: approvalId, outcome: 'allowed', at: 7 }, 6],
			[hook('stop', { lastAssistantMessage: 'done' }, 8), 8],
			[{ kind: 'view_changed', viewing: true, at: 9 }, 8],
			[hook('notification', { kind: 'idle_prompt' }, 10), 8],
			[{ kind: 'pane_exited', at: 11 }, 8],
		];
		let model = emptySession(0, first);
		for (const [input, lastActiveAt] of chain) {
			model = reduce(model, input);
			expect({ input: input.kind === 'hook' ? input.event.type : input.kind, lastActiveAt: model.lastActiveAt }).toEqual({ input: input.kind === 'hook' ? input.event.type : input.kind, lastActiveAt });
		}
	});

	test('a turn that ends in an error counts as activity', () => {
		expect(run(started, prompted, hook('stop_failure', { error: 'rate_limit', lastAssistantMessage: null, transcriptPath: null }, 5)).lastActiveAt).toBe(5);
	});

	test('session_start with source clear takes the new Claude session ID, empties the chat, and goes idle', () => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3), hook('session_start', { source: 'clear' }, 4, second));
		expect(model.claudeSessionId).toBe(second);
		expect(model.chat).toEqual([]);
		expect(model.state).toBe('idle');
		expect(model.stateSince).toBe(4);
	});

	test('the first message you send that is not a command names the session, by its first line, and later messages keep that name', () => {
		const prompts = ['/model sonnet', '!ls', 'Fix the login page\nand the logout', 'Now the tests'].map((text, index) => hook('prompt', { text }, 2 + index));
		expect(run(started, ...prompts.slice(0, 2)).firstPrompt).toBeNull();
		expect(run(started, ...prompts).firstPrompt).toBe('Fix the login page');
	});

	test('a first prompt names an upload by its file name and is cut at 200 characters', () => {
		const upload = '@/root/.local/state/orfoni/uploads/0b6c2e1a-1111-4222-8333-944455556666/Q3_report.pdf';
		expect(run(started, hook('prompt', { text: `${upload} Summarize it` }, 2)).firstPrompt).toBe('Q3_report.pdf Summarize it');
		expect(run(started, hook('prompt', { text: '🙂'.repeat(300) }, 2)).firstPrompt).toBe('🙂'.repeat(200));
	});

	test('a task notice or a message from another session names nothing', () => {
		const notice = '<task-notification>\n<task-id>b1</task-id>\n<summary>Build finished</summary>\n</task-notification>';
		expect(run(started, hook('prompt', { text: notice }, 2)).firstPrompt).toBeNull();
	});

	test('a /clear starts a conversation that its own first message names', () => {
		const cleared = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3), hook('session_start', { source: 'clear' }, 4, second));
		expect(cleared.firstPrompt).toBeNull();
		expect(reduce(cleared, hook('prompt', { text: 'Write the README' }, 5, second)).firstPrompt).toBe('Write the README');
	});

	test('session_start with source compact keeps the chat and the state', () => {
		const model = run(started, prompted, hook('session_start', { source: 'compact' }, 3));
		expect(model.chat).toHaveLength(1);
		expect(model.state).toBe('working');
	});

	test('prompt appends a user item and starts working', () => {
		const model = run(started, prompted);
		expect(model.chat).toEqual([{ kind: 'user', id: expect.stringMatching(/^user-./), text: 'hi', at: 2 }]);
		expect(model.state).toBe('working');
		expect(model.stateSince).toBe(2);
	});

	test('two prompts give user items with different IDs', () => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: null }, 3), hook('prompt', { text: 'again' }, 4));
		const ids = model.chat.map((item) => (item.kind === 'user' ? item.id : null));
		expect(new Set(ids).size).toBe(2);
	});

	test('a message queued during a turn gets its own user item ID, although Claude Code repeats the prompt_id of the turn', () => {
		const model = run(started, prompted, hook('prompt', { text: 'queued' }, 3));
		const ids = model.chat.map((item) => (item.kind === 'user' ? item.id : null));
		expect(ids).toHaveLength(2);
		expect(new Set(ids).size).toBe(2);
	});

	test('a state that does not change keeps its stateSince', () => {
		const model = run(started, prompted, hook('prompt', { text: 'queued' }, 3));
		expect(model.state).toBe('working');
		expect(model.stateSince).toBe(2);
	});

	test('assistant_text creates the assistant item for a new message and sets done on final', () => {
		const model = run(started, prompted, hook('assistant_text', { messageId: 'm1', index: 0, final: true, delta: 'done' }, 3));
		expect(model.chat[1]).toEqual({ kind: 'assistant', id: 'm1', text: 'done', done: true });
	});

	test('stream of assistant_text deltas builds one assistant item with the joined text', () => {
		const model = run(
			started,
			prompted,
			hook('assistant_text', { messageId: 'm1', index: 0, final: false, delta: 'Hello\n' }, 3),
			hook('assistant_text', { messageId: 'm1', index: 1, final: false, delta: 'world\n' }, 4),
			hook('assistant_text', { messageId: 'm1', index: 2, final: true, delta: '' }, 5),
		);
		expect(model.chat).toEqual([
			{ kind: 'user', id: expect.any(String), text: 'hi', at: 2 },
			{ kind: 'assistant', id: 'm1', text: 'Hello\nworld\n', done: true },
		]);
	});

	const batch = (messageId: string, index: number, delta: string, at: number, final = false) => hook('assistant_text', { messageId, index, final, delta }, at);
	const replies = (model: SessionModel) => model.chat.flatMap((item) => (item.kind === 'assistant' ? [{ text: item.text, done: item.done }] : []));

	// Claude Code runs the hooks of a message's batches at the same time, so on a busy machine they reach the hub in any order (measured 2026-12-23).
	test('batches that arrive out of order still read in order, and the message is done once all of them are in', () => {
		const early = run(started, prompted, batch('m1', 1, 'two\n', 3), batch('m1', 2, 'three', 4, true));
		expect(replies(early)).toEqual([{ text: 'two\nthree', done: false }]);
		expect(replies(reduce(early, batch('m1', 0, 'one\n', 5)))).toEqual([{ text: 'one\ntwo\nthree', done: true }]);
	});

	// Claude Code cuts off a hook that takes too long, and its text then never comes, while Stop carries the whole reply.
	test('the end of the turn completes a reply that lost batches, and a batch that comes after it changes nothing', () => {
		const reply = "Yes. I'd copy the setlist setup.\n\n1. A public repo.\n2. Obtainium.";
		const cut = run(started, prompted, batch('m1', 0, "Yes. I'd copy the setlist setup.\n", 3), batch('m1', 2, '1. A public repo.\n', 4));
		const ended = reduce(cut, hook('stop', { lastAssistantMessage: reply }, 5));
		expect(replies(ended)).toEqual([{ text: reply, done: true }]);
		expect(ended.chat.at(-1)).toMatchObject({ id: 'm1' });
		expect(replies(run(started, prompted, batch('m1', 0, "Yes. I'd copy the setlist setup.\n", 3), hook('stop', { lastAssistantMessage: reply }, 4), batch('m1', 3, '2. Obtainium.', 5, true)))).toEqual([{ text: reply, done: true }]);
	});

	test('a reply none of whose batches came before the end of the turn shows once, also when they come after it', () => {
		const ended = run(started, prompted, batch('m1', 0, 'Looking.', 3, true), hook('stop', { lastAssistantMessage: 'Two files.\nBoth fine.' }, 4));
		expect(replies(ended)).toEqual([{ text: 'Looking.', done: true }, { text: 'Two files.\nBoth fine.', done: true }]);
		const late = [batch('m2', 1, 'Both fine.', 5, true), batch('m2', 0, 'Two files.\n', 6)].reduce(reduce, ended);
		expect(replies(late)).toEqual(replies(ended));
		// The next message is not taken for a late part of that reply.
		expect(replies([hook('prompt', { text: 'and now?' }, 7), batch('m3', 0, 'Now three.', 8, true)].reduce(reduce, late)).at(-1)).toEqual({ text: 'Now three.', done: true });
	});

	test('the end of the turn adds nothing to a reply that is there already, and nothing for a turn without one', () => {
		const whole = run(started, prompted, batch('m1', 0, 'Done.\n', 3), batch('m1', 1, '', 4, true));
		expect(reduce(whole, hook('stop', { lastAssistantMessage: 'Done.' }, 5)).chat).toEqual(whole.chat);
		expect(reduce(whole, hook('stop', { lastAssistantMessage: null }, 5)).chat).toEqual(whole.chat);
		// The same words as the turn before are a reply of their own.
		expect(replies([hook('stop', { lastAssistantMessage: 'Done.' }, 5), hook('prompt', { text: 'again' }, 6), hook('stop', { lastAssistantMessage: 'Done.' }, 7)].reduce(reduce, whole))).toHaveLength(2);
	});

	test('assistant_text for a second message starts a second assistant item', () => {
		const model = run(
			started,
			prompted,
			hook('assistant_text', { messageId: 'm1', index: 0, final: true, delta: 'one' }, 3),
			hook('assistant_text', { messageId: 'm2', index: 0, final: false, delta: 'two' }, 4),
		);
		expect(model.chat.slice(1)).toEqual([
			{ kind: 'assistant', id: 'm1', text: 'one', done: true },
			{ kind: 'assistant', id: 'm2', text: 'two', done: false },
		]);
	});

	test('tool_start adds a running tool item and tool_end updates the same item', () => {
		const running = run(started, prompted, hook('tool_start', { toolUseId: 't1', name: 'Bash', input: { command: 'ls' } }, 3));
		expect(running.chat[1]).toEqual({ kind: 'tool', toolUseId: 't1', name: 'Bash', input: { command: 'ls' }, status: 'running' });

		const done = reduce(running, hook('tool_end', { toolUseId: 't1', name: 'Bash', output: { stdout: 'a.txt' } }, 4));
		expect(done.chat).toHaveLength(2);
		expect(done.chat[1]).toEqual({
			kind: 'tool',
			toolUseId: 't1',
			name: 'Bash',
			input: { command: 'ls' },
			status: 'done',
			output: { stdout: 'a.txt' },
		});
	});

	test('tool_failed marks the tool item failed with the error as output', () => {
		const model = run(
			started,
			prompted,
			hook('tool_start', { toolUseId: 't1', name: 'Bash', input: { command: 'false' } }, 3),
			hook('tool_failed', { toolUseId: 't1', name: 'Bash', error: 'Exit code 1', interrupted: false }, 4),
		);
		expect(model.chat).toHaveLength(2);
		expect(model.chat[1]).toEqual({
			kind: 'tool',
			toolUseId: 't1',
			name: 'Bash',
			input: { command: 'false' },
			status: 'failed',
			output: 'Exit code 1',
		});
	});

	test('tool_end for a tool whose start was missed still adds a tool item, with the input the end carries', () => {
		const model = run(started, prompted, hook('tool_end', { toolUseId: 't9', name: 'Read', input: { file_path: '/w/a.txt' }, output: 'text' }, 3));
		expect(model.chat[1]).toEqual({ kind: 'tool', toolUseId: 't9', name: 'Read', input: { file_path: '/w/a.txt' }, status: 'done', output: 'text' });
	});

	test('request_opened with an approval appends it, records the request, and needs approval', () => {
		const model = run(started, prompted, { kind: 'request_opened', requestId: req1, item: approval(req1), at: 3 });
		expect(model.chat[1]).toEqual(approval(req1));
		expect(model.openRequests).toEqual([req1]);
		expect(model.state).toBe('needs_approval');
	});

	test('request_opened with a question or a plan needs an answer', () => {
		const question: ChatItem = { kind: 'question', requestId: req1, questions: [{ question: 'Color?', options: [{ label: 'Red' }] }], status: 'pending' };
		expect(run(started, prompted, { kind: 'request_opened', requestId: req1, item: question, at: 3 }).state).toBe('needs_answer');

		const plan: ChatItem = { kind: 'plan', requestId: req1, plan: '# Plan', status: 'pending' };
		expect(run(started, prompted, { kind: 'request_opened', requestId: req1, item: plan, at: 3 }).state).toBe('needs_answer');
	});

	test('request_closed sets the item status, drops the request, and goes back to working', () => {
		const model = run(
			started,
			prompted,
			{ kind: 'request_opened', requestId: req1, item: approval(req1), at: 3 },
			{ kind: 'request_closed', requestId: req1, outcome: 'allowed', at: 4 },
		);
		expect(model.chat[1]).toEqual({ ...approval(req1), status: 'allowed' });
		expect(model.openRequests).toEqual([]);
		expect(model.state).toBe('working');
		expect(model.stateSince).toBe(4);
	});

	test('request_closed keeps waiting while another request stays open', () => {
		const model = run(
			started,
			prompted,
			{ kind: 'request_opened', requestId: req1, item: approval(req1), at: 3 },
			{ kind: 'request_opened', requestId: req2, item: approval(req2), at: 4 },
			{ kind: 'request_closed', requestId: req1, outcome: 'withdrawn', at: 5 },
		);
		expect(model.chat[1]).toEqual({ ...approval(req1), status: 'withdrawn' });
		expect(model.chat[2]).toEqual(approval(req2));
		expect(model.openRequests).toEqual([req2]);
		expect(model.state).toBe('needs_approval');
	});

	test('request_kept_to_terminal marks the pending approval and keeps the session waiting', () => {
		const opened = { kind: 'request_opened', requestId: req1, item: approval(req1), at: 3 } as const;
		const model = run(started, prompted, opened, { kind: 'request_kept_to_terminal', requestId: req1, at: 4 });
		expect(model.chat[1]).toEqual({ ...approval(req1), terminalOnly: true });
		expect(model.state).toBe('needs_approval');
		expect(model.stateSince).toBe(3);

		const closed = run(started, prompted, opened, { kind: 'request_closed', requestId: req1, outcome: 'withdrawn', at: 4 }, { kind: 'request_kept_to_terminal', requestId: req1, at: 5 });
		expect(closed.chat[1]).toEqual({ ...approval(req1), status: 'withdrawn' });
	});

	test('request_closed after the turn already stopped keeps the stopped state', () => {
		const model = run(
			started,
			prompted,
			{ kind: 'request_opened', requestId: req1, item: approval(req1), at: 3 },
			hook('stop', { lastAssistantMessage: 'done' }, 4),
			{ kind: 'request_closed', requestId: req1, outcome: 'withdrawn', at: 5 },
		);
		expect(model.state).toBe('answered');
		expect(model.openRequests).toEqual([]);
	});

	test('stop leaves the turn answered', () => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3));
		expect(model.state).toBe('answered');
		expect(model.stateSince).toBe(3);
	});

	// Claude Code's own signal that you should hear about something is its PushNotification tool, so the end of a turn a background task started is not news by itself.
	test('a turn a task notification started ends without marking the session unread, and leaves an unread answer from before as it was', () => {
		const notified = (at: number) => hook('prompt', { text: '<task-notification>\n<summary>Monitor event: "flash"</summary>\n<event>node3 ok</event>\n</task-notification>' }, at);
		const quiet = run(started, notified(2), hook('stop', { lastAssistantMessage: 'Routine.' }, 3));
		expect(quiet).toMatchObject({ state: 'idle', lastTurnEndedAt: null, turnFrom: 'task' });
		const afterAnswer = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3), notified(4), hook('stop', { lastAssistantMessage: 'Routine.' }, 5));
		expect(afterAnswer).toMatchObject({ state: 'answered', lastTurnEndedAt: 3, turnFrom: 'task' });
		expect(run(started, notified(2), hook('stop', { lastAssistantMessage: 'x' }, 3), hook('prompt', { text: 'and now?' }, 4))).toMatchObject({ turnFrom: 'you' });
	});

	test('a PushNotification Claude calls becomes the session\'s latest push, from a subagent too', () => {
		const push = (message: string, at: number, agentId?: string) => hook('tool_start', { toolUseId: `t${at}`, name: 'PushNotification', input: { message, status: 'proactive' }, ...(agentId ? { agentId } : {}) }, at);
		expect(run(started, prompted).push).toBeNull();
		expect(run(started, prompted, push('Flashing done, node 5 failed.', 3)).push).toEqual({ message: 'Flashing done, node 5 failed.', at: 3 });
		expect(run(started, prompted, push('From the subagent.', 4, 'agent-1')).push).toEqual({ message: 'From the subagent.', at: 4 });
		expect(run(started, prompted, hook('tool_start', { toolUseId: 't5', name: 'PushNotification', input: { status: 'proactive' } }, 5)).push).toBeNull();
	});

	test('stop goes idle while a client views the session', () => {
		const model = run(started, prompted, { kind: 'view_changed', viewing: true, at: 3 }, hook('stop', { lastAssistantMessage: 'done' }, 4));
		expect(model.state).toBe('idle');
	});

	test('stop is answered once the last client stopped viewing', () => {
		const model = run(
			started,
			prompted,
			{ kind: 'view_changed', viewing: true, at: 3 },
			{ kind: 'view_changed', viewing: false, at: 4 },
			hook('stop', { lastAssistantMessage: 'done' }, 5),
		);
		expect(model.state).toBe('answered');
	});

	test('stop_failure appends a notice with the error text and fails', () => {
		const model = run(started, prompted, hook('stop_failure', { error: 'rate_limit', lastAssistantMessage: 'API Error: Rate limit reached', transcriptPath: null }, 3));
		expect(model.chat[1]).toEqual({ kind: 'notice', id: expect.any(String), text: 'API Error: Rate limit reached', at: 3 });
		expect(model.state).toBe('failed');
	});

	test('stop_failure without a rendered message uses the error type as the notice text', () => {
		const model = run(started, prompted, hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 3));
		expect(model.chat[1]).toEqual({ kind: 'notice', id: expect.any(String), text: 'overloaded', at: 3 });
	});

	describe('a plan limit', () => {
		const limited = hook('stop_failure', { error: 'rate_limit', lastAssistantMessage: "You've hit your 5-hour limit · resets 1am (Europe/Berlin)", transcriptPath: null }, 3);
		const planned: SessionInput = { kind: 'limit_planned', resetsAt: 100, continueAt: 160, at: 4 };
		const continuing: SessionInput = { kind: 'continuing', at: 160 };
		const notices = (model: SessionModel) => model.chat.flatMap((item) => (item.kind === 'notice' ? [item.text] : []));

		test('a turn that fails on a rate limit leaves a limit, which holds the reset time and the time of the continue once the hub has read them', () => {
			expect(run(started, prompted, limited)).toMatchObject({ state: 'failed', limit: { at: 3, resetsAt: null, continueAt: null } });
			const model = run(started, prompted, limited, planned);
			expect(model.limit).toEqual({ at: 3, resetsAt: 100, continueAt: 160 });
			expect(notices(model)).toEqual(["You've hit your 5-hour limit · resets 1am (Europe/Berlin)"]);
		});

		test('a turn that fails on another error leaves none, also after one that ran into a limit', () => {
			const overloaded = hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 5);
			expect(run(started, prompted, overloaded).limit).toBeNull();
			expect(run(started, prompted, limited, planned, overloaded).limit).toBeNull();
			expect(run(started, prompted, overloaded, planned).limit).toBeNull();
		});

		test('the limit goes when the session moves on: a message, an interrupt, a new conversation, or the end of Claude Code', () => {
			const moves: SessionInput[] = [hook('prompt', { text: 'go on' }, 5), { kind: 'interrupted', at: 5 }, hook('session_start', { source: 'clear' }, 5, second), { kind: 'pane_exited', at: 5 }, hook('session_end', { reason: 'prompt_input_exit' }, 5)];
			for (const move of moves) expect(run(started, prompted, limited, planned, move).limit).toBeNull();
			const viewed = run(started, prompted, limited, planned, { kind: 'view_changed', viewing: true, at: 5 }, { kind: 'memory_read', memory: null, at: 6 });
			expect(viewed.limit).toEqual({ at: 3, resetsAt: 100, continueAt: 160 });
		});

		test('the hub sending continue says so in the chat, counts it, and plans no second one', () => {
			const model = run(started, prompted, limited, planned, continuing);
			expect(model).toMatchObject({ state: 'failed', limit: { at: 3, resetsAt: 100, continueAt: null }, continues: 1, continuing: true });
			expect(notices(model).at(-1)).toBe('The limit has reset, so orfoni sends continue.');
			expect(run(started, prompted, continuing)).toMatchObject({ limit: null, continues: 0, continuing: false });
		});

		test('the continues count up while the limit refuses each, and start afresh once Claude got somewhere or you wrote', () => {
			const sent = hook('prompt', { text: 'continue' }, 161);
			const refused = [continuing, sent, hook('stop_failure', { error: 'rate_limit', lastAssistantMessage: null, transcriptPath: null }, 162), planned];
			const twice = [started, prompted, limited, planned, ...refused, ...refused];
			expect(run(...twice)).toMatchObject({ state: 'failed', continues: 2, continuing: false });
			const report = '<agent-message from="a26ea0c1f9122457e">\n[Subagent hand-back] The report follows:\n  pong\n</agent-message>';
			expect(run(...twice, hook('prompt', { text: report }, 200)).continues).toBe(2);
			expect(run(...twice, hook('prompt', { text: 'continue' }, 200)).continues).toBe(0);
			expect(run(...twice, continuing, sent, hook('tool_start', { toolUseId: 't1', name: 'Bash', input: {} }, 163)).continues).toBe(0);
			expect(run(...twice, continuing, sent, hook('tool_start', { toolUseId: 't1', name: 'Bash', input: {}, agentId: 'a1' }, 163)).continues).toBe(0);
			expect(run(...twice, continuing, sent, hook('stop', { lastAssistantMessage: 'Done.' }, 163)).continues).toBe(0);
			expect(run(...twice, hook('session_start', { source: 'clear' }, 200, second)).continues).toBe(0);
		});

		test('a continue the hub could not send says why in the chat, and the next message counts as yours', () => {
			const model = run(started, prompted, limited, planned, continuing, { kind: 'continue_dropped', note: 'orfoni could not send continue: Claude Code did not confirm the message within 5 s', at: 166 });
			expect(model).toMatchObject({ state: 'failed', limit: { continueAt: null }, continues: 1, continuing: false });
			expect(notices(model).at(-1)).toBe('orfoni could not send continue: Claude Code did not confirm the message within 5 s');
		});

		test('a plan can come with a note for the chat', () => {
			const model = run(started, prompted, limited, { ...planned, continueAt: null, note: 'The limit refused 3 continues in a row, so orfoni sends no more.' });
			expect(model.limit).toEqual({ at: 3, resetsAt: 100, continueAt: null });
			expect(notices(model).at(-1)).toBe('The limit refused 3 continues in a row, so orfoni sends no more.');
		});
	});

	describe('an API error', () => {
		const LOST = 'API Error: Connection lost mid-response. The response above may be incomplete.';
		const lost = (at: number) => hook('stop_failure', { error: 'server_error', lastAssistantMessage: LOST, transcriptPath: null }, at);
		const continuing = (at: number): SessionInput => ({ kind: 'continuing', at });
		const sent = (at: number) => hook('prompt', { text: 'continue' }, at);
		const notices = (model: SessionModel) => model.chat.flatMap((item) => (item.kind === 'notice' ? [item.text] : []));

		test('a turn that ends on an error a continue gets past plans a continue half a minute on, and one on any other error plans none', () => {
			expect(run(started, prompted, lost(3))).toMatchObject({ state: 'failed', limit: null, apiError: { at: 3, continueAt: 30_003 } });
			expect(run(started, prompted, hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 3)).apiError).toEqual({ at: 3, continueAt: 30_003 });
			for (const error of ['rate_limit', 'authentication_failed', 'billing_error', 'invalid_request', 'max_output_tokens', 'unknown']) {
				expect(run(started, prompted, hook('stop_failure', { error, lastAssistantMessage: null, transcriptPath: null }, 3)).apiError).toBeNull();
			}
			expect(notices(run(started, prompted, lost(3)))).toEqual([LOST]);
		});

		test('the API error goes when the session moves on, and a limit after it takes its place', () => {
			const moves: SessionInput[] = [hook('prompt', { text: 'go on' }, 5), { kind: 'interrupted', at: 5 }, hook('session_start', { source: 'clear' }, 5, second), { kind: 'pane_exited', at: 5 }];
			for (const move of moves) expect(run(started, prompted, lost(3), move).apiError).toBeNull();
			expect(run(started, prompted, lost(3), { kind: 'view_changed', viewing: true, at: 5 }).apiError).toEqual({ at: 3, continueAt: 30_003 });
			const limited = run(started, prompted, lost(3), continuing(30_003), sent(30_004), hook('stop_failure', { error: 'rate_limit', lastAssistantMessage: null, transcriptPath: null }, 30_005));
			expect(limited).toMatchObject({ apiError: null, limit: { at: 30_005 }, continues: 1 });
		});

		test('the hub sending continue says so in the chat, and each continue that fails again waits longer, until the third, after which the hub sends no more', () => {
			const first = run(started, prompted, lost(3), continuing(30_003));
			expect(first).toMatchObject({ state: 'failed', apiError: { at: 3, continueAt: null }, continues: 1, continuing: true });
			expect(notices(first).at(-1)).toBe('orfoni sends continue after the API error.');
			const second = run(started, prompted, lost(3), continuing(30_003), sent(30_004), lost(40_000));
			expect(second.apiError).toEqual({ at: 40_000, continueAt: 160_000 });
			const third = run(started, prompted, lost(3), continuing(30_003), sent(30_004), lost(40_000), continuing(160_000), sent(160_001), lost(170_000));
			expect(third.apiError).toEqual({ at: 170_000, continueAt: 770_000 });
			const gaveUp = run(started, prompted, lost(3), continuing(30_003), sent(30_004), lost(40_000), continuing(160_000), sent(160_001), lost(170_000), continuing(770_000), sent(770_001), lost(780_000));
			expect(gaveUp).toMatchObject({ state: 'failed', apiError: { at: 780_000, continueAt: null }, continues: 3 });
			expect(notices(gaveUp).at(-1)).toBe('The API failed on 3 continues in a row, so orfoni sends no more. A message from you starts it again.');
			expect(run(started, prompted, lost(3), continuing(30_003), sent(30_004), hook('tool_start', { toolUseId: 't1', name: 'Bash', input: {} }, 30_010), lost(40_000)).apiError).toEqual({ at: 40_000, continueAt: 70_000 });
		});
	});

	describe('a refusal', () => {
		const OPUS_5_6 = 'claude-opus-5-6';
		const OPUS_5_5 = 'claude-opus-5-5';
		const FABLE = 'claude-fable-5-2';
		const OPUS_4_8 = 'claude-opus-4-8';
		const refused = (at: number) => hook('stop_failure', { error: 'invalid_request', lastAssistantMessage: "API Error: Opus 5.6's safeguards flagged this message", transcriptPath: null }, at);
		const read = (model: string | null, at: number): SessionInput => ({ kind: 'refusal_read', model, at });
		const continuing = (at: number): SessionInput => ({ kind: 'continuing', at });
		const sent = (at: number) => hook('prompt', { text: 'continue' }, at);
		const notices = (model: SessionModel) => model.chat.flatMap((item) => (item.kind === 'notice' ? [item.text] : []));
		const switched = [started, prompted, refused(3), read(OPUS_5_6, 4), continuing(5), sent(6)];

		test('a turn that fails on invalid_request leaves a refusal for the hub to read the transcript for, and one on another error leaves none', () => {
			expect(run(started, prompted, refused(3))).toMatchObject({ state: 'failed', refusal: { step: 'reading', tried: [] } });
			for (const error of ['rate_limit', 'server_error', 'overloaded', 'unknown']) {
				expect(run(started, prompted, hook('stop_failure', { error, lastAssistantMessage: null, transcriptPath: null }, 3)).refusal).toBeNull();
			}
		});

		test('a model the transcript names as the refuser sends the message to the next model, and the chat says so', () => {
			const model = run(started, prompted, refused(3), read(OPUS_5_6, 4));
			expect(model).toMatchObject({ state: 'failed', refusal: { step: 'switching', tried: [OPUS_5_6], to: OPUS_5_5 } });
			expect(notices(model).at(-1)).toBe('Opus 5.6 refused this message, so orfoni sends it to Opus 5.5.');
			expect(run(started, prompted, refused(3), read('claude-sonnet-4-6', 4)).refusal).toEqual({ step: 'switching', tried: ['claude-sonnet-4-6'], to: OPUS_5_6 });
		});

		test('a read that finds no refusal ends it, and a read with nothing to read changes nothing', () => {
			expect(run(started, prompted, refused(3), read(null, 4)).refusal).toBeNull();
			const before = run(started, prompted, refused(3), read(OPUS_5_6, 4));
			expect(reduce(before, read(OPUS_5_5, 5))).toEqual(before);
			expect(run(started, prompted, read(OPUS_5_6, 4))).toMatchObject({ refusal: null, chat: [{ kind: 'user', text: 'hi' }] });
		});

		test('the continue after a switch counts toward no limit or API error and says nothing more, and the hub sending it is not a message from you', () => {
			const model = run(started, prompted, refused(3), read(OPUS_5_6, 4), continuing(5));
			expect(model).toMatchObject({ continues: 0, continuing: true, refusal: { step: 'sent', tried: [OPUS_5_6, OPUS_5_5] } });
			expect(notices(model)).toEqual(["API Error: Opus 5.6's safeguards flagged this message", 'Opus 5.6 refused this message, so orfoni sends it to Opus 5.5.']);
			expect(run(...switched)).toMatchObject({ state: 'working', continuing: false, refusal: { step: 'sent', tried: [OPUS_5_6, OPUS_5_5] } });
		});

		test('a further refusal moves on from the models the message has been on, and once all four refused it the chat says so and orfoni stops', () => {
			const twice = run(...switched, refused(7), read(OPUS_5_5, 8));
			expect(twice.refusal).toEqual({ step: 'switching', tried: [OPUS_5_6, OPUS_5_5], to: FABLE });
			expect(notices(twice).at(-1)).toBe('Opus 5.5 refused this message, so orfoni sends it to Fable 5.2.');
			const all = run(...switched, refused(7), read(OPUS_5_5, 8), continuing(9), sent(10), refused(11), read(FABLE, 12), continuing(13), sent(14), refused(15), read(OPUS_4_8, 16));
			expect(all).toMatchObject({ state: 'failed', refusal: null });
			expect(notices(all).at(-1)).toBe('Opus 5.6, Opus 5.5, Fable 5.2 and Opus 4.8 refused this message, so orfoni tries no other model.');
		});

		test('the refusal goes once the new model gets somewhere on the main thread, or you move on: a message, an interrupt, Stop, a new conversation, or a continue the hub could not send', () => {
			const gotSomewhere: SessionInput[] = [hook('tool_start', { toolUseId: 't1', name: 'Bash', input: {} }, 7), hook('stop', { lastAssistantMessage: 'Done.' }, 7)];
			for (const input of gotSomewhere) expect(run(...switched, input).refusal).toBeNull();
			const moves: SessionInput[] = [hook('prompt', { text: 'continue' }, 5), { kind: 'interrupted', at: 5 }, { kind: 'stopped', at: 5 }, hook('session_start', { source: 'clear' }, 5, second), { kind: 'continue_dropped', note: 'orfoni could not send this message to Opus 5.5: Claude Code did not start within 30 s', at: 5 }];
			for (const move of moves) {
				expect(run(started, prompted, refused(3), move).refusal).toBeNull();
				expect(run(started, prompted, refused(3), read(OPUS_5_6, 4), move).refusal).toBeNull();
				expect(run(...switched, move).refusal).toBeNull();
			}
		});

		test("a subagent's tool call, another error, and Claude Code ending and starting again on the conversation keep it, since the hub's own switch passes through them", () => {
			const subagent = hook('tool_start', { toolUseId: 't1', name: 'Bash', input: {}, agentId: 'a1' }, 5);
			expect(run(started, prompted, refused(3), subagent).refusal).toEqual({ step: 'reading', tried: [] });
			expect(run(started, prompted, refused(3), read(OPUS_5_6, 4), subagent).refusal).toMatchObject({ step: 'switching' });
			expect(run(...switched, subagent).refusal).toMatchObject({ step: 'sent' });
			const relaunched = run(started, prompted, refused(3), read(OPUS_5_6, 4), { kind: 'pane_exited', at: 5 }, hook('session_end', { reason: 'other' }, 5), hook('session_start', { source: 'resume' }, 6));
			expect(relaunched).toMatchObject({ state: 'idle', refusal: { step: 'switching', tried: [OPUS_5_6], to: OPUS_5_5 } });
			expect(run(...switched, hook('stop_failure', { error: 'server_error', lastAssistantMessage: null, transcriptPath: null }, 7)).refusal).toMatchObject({ step: 'sent' });
		});

		const onModel = (id: string, at: number): SessionInput => ({ kind: 'status_line', statusLine: { model: { id, name: id }, effort: 'high', context: null, plan: null }, at });

		test('the session says which models refused and where it went once the hub sends the continue on the new model, and not before', () => {
			expect(run(started, prompted, refused(3), read(OPUS_5_6, 4)).modelSwitch).toBeNull();
			expect(run(started, prompted, refused(3), read(OPUS_5_6, 4), continuing(5)).modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
			expect(run(...switched, refused(7), read(OPUS_5_5, 8), continuing(9)).modelSwitch).toEqual({ refusedBy: [OPUS_5_6, OPUS_5_5], to: FABLE });
		});

		test('the switch stands while the session runs on the model it went to: through Claude Code ending, a message from you, Stop, the end of the round, and status lines of that model', () => {
			const stays: SessionInput[] = [{ kind: 'pane_exited', at: 7 }, hook('prompt', { text: 'Now write the summary' }, 7), { kind: 'stopped', at: 7 }, hook('stop', { lastAssistantMessage: 'Done.' }, 7), onModel(OPUS_5_5, 7), onModel(`${OPUS_5_5}[1m]`, 7)];
			for (const input of stays) expect(run(...switched, input).modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		});

		test('the switch ends once the session runs on another model or starts a new conversation', () => {
			expect(run(...switched, onModel(OPUS_5_5, 7), onModel('claude-sonnet-4-6', 8)).modelSwitch).toBeNull();
			expect(run(...switched, onModel(OPUS_5_6, 7)).modelSwitch).toBeNull();
			expect(run(...switched, hook('session_start', { source: 'clear' }, 7, second)).modelSwitch).toBeNull();
			expect(run(...switched, hook('session_start', { source: 'resume' }, 7)).modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		});
	});

	test('a prompt after a failure starts working again', () => {
		const model = run(started, prompted, hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 3), hook('prompt', { text: 'retry' }, 4));
		expect(model.state).toBe('working');
	});

	test('session_end goes offline', () => {
		const model = run(started, prompted, hook('session_end', { reason: 'prompt_input_exit' }, 3));
		expect(model.state).toBe('offline');
		expect(model.stateSince).toBe(3);
	});

	test.each(['clear', 'resume'])('session_end for /%s keeps the state, because the process keeps running', (reason) => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3), hook('session_end', { reason }, 4));
		expect(model.state).toBe('answered');
		expect(model.stateSince).toBe(3);
	});

	test('pane_exited goes offline', () => {
		expect(run(started, prompted, { kind: 'pane_exited', at: 3 }).state).toBe('offline');
	});

	test('session_start after offline goes idle', () => {
		const model = run(started, { kind: 'pane_exited', at: 2 }, hook('session_start', { source: 'resume' }, 3));
		expect(model.state).toBe('idle');
	});

	test('view_changed to viewing turns answered into idle', () => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3), { kind: 'view_changed', viewing: true, at: 4 });
		expect(model.state).toBe('idle');
		expect(model.stateSince).toBe(4);
		expect(model.viewing).toBe(true);
	});

	test('marking an idle session unread makes it answered until a client views it again', () => {
		const marked = run(started, prompted, { kind: 'view_changed', viewing: true, at: 3 }, hook('stop', { lastAssistantMessage: 'done' }, 4), { kind: 'view_changed', viewing: false, at: 5 }, { kind: 'marked_unread', at: 6 });
		expect(marked.state).toBe('answered');
		expect(unread(marked)).toBe(true);
		expect(reduce(marked, { kind: 'view_changed', viewing: true, at: 7 }).state).toBe('idle');
	});

	test('a session marked unread while another client views it stays unread once that client leaves', () => {
		const viewed = run(started, prompted, { kind: 'view_changed', viewing: true, at: 3 }, hook('stop', { lastAssistantMessage: 'done' }, 4), { kind: 'marked_unread', at: 5 });
		const left = reduce(viewed, { kind: 'view_changed', viewing: false, at: 6 });
		expect(left.state).toBe('answered');
		expect(unread(left)).toBe(true);
	});

	test('a session with no finished turn yet can be marked unread too', () => {
		const marked = run(started, { kind: 'marked_unread', at: 2 });
		expect(marked.state).toBe('answered');
		expect(unread(marked)).toBe(true);
	});

	test('marking unread leaves a session that works or waits as it is', () => {
		expect(run(started, prompted, { kind: 'marked_unread', at: 3 }).state).toBe('working');
		expect(run(started, { kind: 'pane_exited', at: 2 }, { kind: 'marked_unread', at: 3 }).state).toBe('offline');
	});

	test('view_changed during a turn keeps working', () => {
		const model = run(started, prompted, { kind: 'view_changed', viewing: true, at: 3 });
		expect(model.state).toBe('working');
		expect(model.viewing).toBe(true);
	});

	test('view_changed to not viewing leaves the state alone', () => {
		const model = run(
			started,
			prompted,
			hook('stop', { lastAssistantMessage: 'done' }, 3),
			{ kind: 'view_changed', viewing: true, at: 4 },
			{ kind: 'view_changed', viewing: false, at: 5 },
		);
		expect(model.state).toBe('idle');
		expect(model.viewing).toBe(false);
	});

	test('a prompt keeps viewing, so the next stop goes idle again', () => {
		const model = run(
			started,
			prompted,
			{ kind: 'view_changed', viewing: true, at: 3 },
			hook('stop', { lastAssistantMessage: 'done' }, 4),
			hook('prompt', { text: 'more' }, 5),
			hook('stop', { lastAssistantMessage: 'done again' }, 6),
		);
		expect(model.viewing).toBe(true);
		expect(model.state).toBe('idle');
	});

	test('notices keep distinct IDs across /clear', () => {
		const failed = hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 3);
		const before = run(started, prompted, failed);
		const after = run(started, prompted, failed, hook('session_start', { source: 'clear' }, 4, second), hook('prompt', { text: 'x' }, 5), failed);
		const noticeIds = [...before.chat, ...after.chat].flatMap((item) => (item.kind === 'notice' ? [item.id] : []));
		expect(noticeIds).toHaveLength(2);
		expect(new Set(noticeIds).size).toBe(2);
	});

	test('tool events from a subagent stay out of the chat', () => {
		const model = run(
			started,
			prompted,
			hook('tool_start', { toolUseId: 'a1', name: 'Agent', input: { prompt: 'look around' } }, 3),
			hook('tool_start', { toolUseId: 's1', name: 'Bash', input: { command: 'ls' }, agentId: 'agent-7' }, 4),
			hook('tool_end', { toolUseId: 's1', name: 'Bash', output: 'a.txt', agentId: 'agent-7' }, 5),
			hook('tool_failed', { toolUseId: 's2', name: 'Read', error: 'missing', interrupted: false, agentId: 'agent-7' }, 6),
			hook('tool_end', { toolUseId: 'a1', name: 'Agent', output: 'found a.txt' }, 7),
		);
		expect(model.chat.slice(1)).toEqual([
			{ kind: 'tool', toolUseId: 'a1', name: 'Agent', input: { prompt: 'look around' }, status: 'done', output: 'found a.txt' },
		]);
	});

	test('chatStartedAt is when the conversation got its first chat item', () => {
		const model = run(started, prompted, hook('assistant_text', { messageId: 'm1', index: 0, final: true, delta: 'ok' }, 3));
		expect(run(started).chatStartedAt).toBeNull();
		expect(model.chatStartedAt).toBe(2);
	});

	test('chatStartedAt restarts with the conversation after /clear', () => {
		const cleared = run(started, prompted, hook('session_start', { source: 'clear' }, 3, second));
		expect(cleared.chatStartedAt).toBeNull();
		expect(reduce(cleared, hook('prompt', { text: 'new' }, 4, second)).chatStartedAt).toBe(4);
	});

	// The hooks Claude Code 2.1.312 sends for one TaskCreate call.
	function createTask(id: string, subject: string, activeForm?: string, agentId?: string): SessionInput[] {
		const toolUseId = `create-${id}`;
		const input = { subject, description: `${subject}, in detail`, ...(activeForm === undefined ? {} : { activeForm }) };
		return [
			hook('tool_start', { toolUseId, name: 'TaskCreate', input, agentId }, 3),
			hook('task_created', { taskId: id, subject }, 3),
			hook('tool_end', { toolUseId, name: 'TaskCreate', output: { task: { id, subject } }, agentId }, 3),
		];
	}

	let updates = 0;
	function updateTask(input: { taskId: string } & Record<string, unknown>, output: unknown = { success: true, taskId: input.taskId, updatedFields: Object.keys(input).filter((key) => key !== 'taskId') }, agentId?: string): SessionInput[] {
		const toolUseId = `update-${++updates}`;
		return [hook('tool_start', { toolUseId, name: 'TaskUpdate', input, agentId }, 4), hook('tool_end', { toolUseId, name: 'TaskUpdate', output, agentId }, 4)];
	}

	test('the task list is empty, and task progress null, until the conversation creates a task', () => {
		const model = run(started, prompted, hook('stop', { lastAssistantMessage: 'done' }, 3));
		expect(model.taskList).toEqual([]);
		expect(taskProgress(model)).toBeNull();
	});

	test('a created task is pending with the activeForm its TaskCreate gave, and takes each status a TaskUpdate gives it', () => {
		const created = run(started, prompted, ...createTask('1', 'Run the tests', 'Running the tests'));
		expect(created.taskList).toEqual([{ id: '1', subject: 'Run the tests', status: 'pending', activeForm: 'Running the tests' }]);
		const working = run(started, prompted, ...createTask('1', 'Run the tests', 'Running the tests'), ...updateTask({ taskId: '1', status: 'in_progress' }));
		expect(working.taskList).toEqual([{ id: '1', subject: 'Run the tests', status: 'in_progress', activeForm: 'Running the tests' }]);
		const done = updateTask({ taskId: '1', status: 'completed' }).reduce(reduce, working);
		expect(done.taskList).toEqual([{ id: '1', subject: 'Run the tests', status: 'completed', activeForm: 'Running the tests' }]);
	});

	test('tasks keep the order Claude Code created them in, and TaskCreate calls made at once each keep their own activeForm', () => {
		const model = run(
			started,
			prompted,
			hook('tool_start', { toolUseId: 'a', name: 'TaskCreate', input: { subject: 'Read', description: 'Read it', activeForm: 'Reading' } }, 3),
			hook('tool_start', { toolUseId: 'b', name: 'TaskCreate', input: { subject: 'Write', description: 'Write it', activeForm: 'Writing' } }, 3),
			hook('tool_start', { toolUseId: 'c', name: 'TaskCreate', input: { subject: 'Test', description: 'Test it' } }, 3),
			hook('task_created', { taskId: '1', subject: 'Read' }, 4),
			hook('task_created', { taskId: '2', subject: 'Write' }, 4),
			hook('task_created', { taskId: '3', subject: 'Test' }, 4),
			hook('tool_end', { toolUseId: 'a', name: 'TaskCreate', output: { task: { id: '1', subject: 'Read' } } }, 5),
			hook('tool_end', { toolUseId: 'b', name: 'TaskCreate', output: { task: { id: '2', subject: 'Write' } } }, 5),
			hook('tool_end', { toolUseId: 'c', name: 'TaskCreate', output: { task: { id: '3', subject: 'Test' } } }, 5),
		);
		expect(model.taskList).toEqual([
			{ id: '1', subject: 'Read', status: 'pending', activeForm: 'Reading' },
			{ id: '2', subject: 'Write', status: 'pending', activeForm: 'Writing' },
			{ id: '3', subject: 'Test', status: 'pending', activeForm: null },
		]);
		expect(taskProgress(reduce(model, hook('task_completed', { taskId: '2', subject: 'Write' }, 6)))).toEqual({ done: 1, total: 3 });
	});

	test('a TaskUpdate can rename a task and change its activeForm', () => {
		const model = run(started, prompted, ...createTask('1', 'Run the tests', 'Running the tests'), ...updateTask({ taskId: '1', subject: 'Run every test', activeForm: 'Running every test' }));
		expect(model.taskList).toEqual([{ id: '1', subject: 'Run every test', status: 'pending', activeForm: 'Running every test' }]);
	});

	test('a deleted task leaves the list and the count', () => {
		const model = run(started, prompted, ...createTask('1', 'Read'), ...createTask('2', 'Write'), ...updateTask({ taskId: '1', status: 'completed' }), ...updateTask({ taskId: '1', status: 'deleted' }));
		expect(model.taskList).toEqual([{ id: '2', subject: 'Write', status: 'pending', activeForm: null }]);
		expect(taskProgress(model)).toEqual({ done: 0, total: 1 });
		expect(taskProgress(run(started, prompted, ...createTask('1', 'Read'), ...updateTask({ taskId: '1', status: 'deleted' })))).toBeNull();
	});

	test('a TaskUpdate that Claude Code refused, or that failed, changes nothing', () => {
		const before = run(started, prompted, ...createTask('1', 'Read', 'Reading'));
		const refused = [...updateTask({ taskId: '1', status: 'completed' }, { success: false, taskId: '1', updatedFields: [], error: 'Blocked by a hook' }), ...updateTask({ taskId: '9', status: 'in_progress' }, { success: false, taskId: '9', updatedFields: [], error: 'Task not found' })];
		expect(refused.reduce(reduce, before).taskList).toEqual(before.taskList);
		const failed = [
			hook('tool_start', { toolUseId: 'f', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }, 4),
			hook('tool_failed', { toolUseId: 'f', name: 'TaskUpdate', error: 'InputValidationError', interrupted: false }, 4),
		];
		expect(failed.reduce(reduce, before).taskList).toEqual(before.taskList);
	});

	test('a TaskUpdate for a task the hub never saw created adds it under its number until a hook names it', () => {
		const model = run(started, prompted, ...updateTask({ taskId: '4', status: 'in_progress', activeForm: 'Shipping' }));
		expect(model.taskList).toEqual([{ id: '4', subject: 'Task #4', status: 'in_progress', activeForm: 'Shipping' }]);
		expect(reduce(model, hook('task_completed', { taskId: '4', subject: 'Ship it' }, 5)).taskList).toEqual([{ id: '4', subject: 'Ship it', status: 'completed', activeForm: 'Shipping' }]);
	});

	test('a TaskCompleted that arrives before its TaskCreated leaves the task completed', () => {
		const model = run(started, hook('task_completed', { taskId: '4', subject: 'Ship' }, 2), hook('task_created', { taskId: '4', subject: 'Ship' }, 3));
		expect(model.taskList).toEqual([{ id: '4', subject: 'Ship', status: 'completed', activeForm: null }]);
		expect(taskProgress(model)).toEqual({ done: 1, total: 1 });
	});

	test('a hook that repeats a task counts it once', () => {
		const model = run(
			started,
			hook('task_created', { taskId: '1', subject: 'Read' }, 2),
			hook('task_completed', { taskId: '1', subject: 'Read' }, 3),
			hook('task_created', { taskId: '1', subject: 'Read' }, 4),
			hook('task_completed', { taskId: '1', subject: 'Read' }, 5),
		);
		expect(taskProgress(model)).toEqual({ done: 1, total: 1 });
	});

	test('the task tools of a subagent change the task list, though they stay out of the chat', () => {
		const model = run(started, prompted, ...createTask('1', 'Read', 'Reading', 'agent-7'), ...updateTask({ taskId: '1', status: 'in_progress' }, undefined, 'agent-7'));
		expect(model.taskList).toEqual([{ id: '1', subject: 'Read', status: 'in_progress', activeForm: 'Reading' }]);
		expect(model.chat.map((item) => item.kind)).toEqual(['user']);
	});

	test('a new conversation after /clear starts the task list again at null, and compaction keeps it', () => {
		const tasks = createTask('1', 'Read');
		expect(taskProgress(run(started, prompted, ...tasks, hook('session_start', { source: 'compact' }, 4)))).toEqual({ done: 0, total: 1 });
		const cleared = run(started, prompted, ...tasks, hook('session_start', { source: 'clear' }, 4, second));
		expect(cleared.taskList).toEqual([]);
		expect(taskProgress(cleared)).toBeNull();
	});

	test("Claude Code's task files replace the task list, names and all, but a read of the files of a conversation /clear ended changes nothing", () => {
		const read = (claudeSessionId: ClaudeSessionId, at: number): SessionInput => ({ kind: 'task_files', claudeSessionId, taskList: [{ id: '3', subject: 'Ship it', status: 'in_progress', activeForm: 'Shipping' }], at });
		const model = run(started, prompted, ...updateTask({ taskId: '3', status: 'in_progress' }), read(first, 4));
		expect(model.taskList).toEqual([{ id: '3', subject: 'Ship it', status: 'in_progress', activeForm: 'Shipping' }]);
		expect(reduce(model, read(first, 5))).toBe(model);
		const cleared = run(started, prompted, ...updateTask({ taskId: '3', status: 'in_progress' }), hook('session_start', { source: 'clear' }, 4, second));
		expect(reduce(cleared, read(first, 5))).toBe(cleared);
	});

	const MB = 1024 * 1024;
	const reading = (megabytes: number, oomKills = 0) => ({ currentBytes: megabytes * MB, maxBytes: 8192 * MB, oomKills });
	const memoryRead = (megabytes: number | null, oomKills = 0, at = 10): SessionInput => ({ kind: 'memory_read', memory: megabytes === null ? null : reading(megabytes, oomKills), at });

	test('a memory reading replaces the kept one only when it moved by more than 10 percent or 50 MB from it', () => {
		const kept: (number | undefined)[] = [];
		let model = run(started);
		for (const megabytes of [1000, 1040, 1049, 1051, 100, 109, 111, 60]) {
			model = reduce(model, memoryRead(megabytes));
			kept.push(model.memory && model.memory.currentBytes / MB);
		}
		expect(kept).toEqual([1000, 1000, 1000, 1051, 100, 100, 111, 60]);
	});

	test('a memory reading with a new limit or kill count, or a pane that is gone, always replaces the kept one', () => {
		const model = run(started, memoryRead(1000));
		expect(reduce(model, { kind: 'memory_read', memory: { ...reading(1000), maxBytes: null }, at: 11 }).memory?.maxBytes).toBeNull();
		expect(reduce(model, memoryRead(1000, 1)).memory?.oomKills).toBe(1);
		expect(reduce(model, memoryRead(null)).memory).toBeNull();
		expect(reduce(model, memoryRead(1001))).toBe(model);
	});

	test('a growing oom_kill count adds a notice to the chat', () => {
		const one = run(started, memoryRead(1000, 0), memoryRead(1000, 1, 11));
		expect(one.chat).toEqual([{ kind: 'notice', id: expect.any(String), text: 'A process in this session ran out of memory and was killed.', at: 11 }]);
		const two = run(started, memoryRead(1000, 1), memoryRead(1000, 3, 11));
		expect(two.chat).toEqual([{ kind: 'notice', id: expect.any(String), text: '2 processes in this session ran out of memory and were killed.', at: 11 }]);
	});

	test('kills counted before the first reading, or by a new pane after a restart of claude, add no notice', () => {
		expect(run(started, memoryRead(1000, 4)).chat).toEqual([]);
		expect(run(started, memoryRead(1000, 4), memoryRead(null), memoryRead(1000, 5)).chat).toEqual([]);
		expect(run(started, memoryRead(1000, 4), memoryRead(1000, 0)).chat).toEqual([]);
	});

	const haikuLow: StatusLine = { model: { id: 'claude-haiku-5-5', name: 'Haiku 5.5' }, effort: 'low' };
	const report = (statusLine: StatusLine, at = 10): SessionInput => ({ kind: 'status_line', statusLine, at });

	test('a status line report sets the model and effort, and one that repeats them leaves the model as it was', () => {
		const model = run(started, report(haikuLow));
		expect(model.statusLine).toEqual(haikuLow);
		expect(reduce(model, report({ model: { id: 'claude-haiku-5-5', name: 'Haiku 5.5' }, effort: 'low' }, 11))).toBe(model);
		expect(reduce(model, report({ ...haikuLow, effort: 'high' })).statusLine).toEqual({ ...haikuLow, effort: 'high' });
		expect(reduce(model, report({ ...haikuLow, effort: null })).statusLine).toEqual({ ...haikuLow, effort: null });
		expect(reduce(model, report({ ...haikuLow, model: { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' } })).statusLine?.model).toEqual({ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' });
		expect(reduce(model, report({ ...haikuLow, model: { id: 'claude-haiku-5-5', name: 'Haiku 5.5 (1M context)' } })).statusLine?.model.name).toBe('Haiku 5.5 (1M context)');
	});

	test('going offline drops the reported model and effort, since no Claude Code runs to report them, while /clear keeps them', () => {
		expect(run(started, report(haikuLow), { kind: 'pane_exited', at: 11 }).statusLine).toBeNull();
		expect(run(started, report(haikuLow), hook('session_end', { reason: 'prompt_input_exit' }, 11)).statusLine).toBeNull();
		expect(run(started, report(haikuLow), hook('session_end', { reason: 'clear' }, 11), hook('session_start', { source: 'clear' }, 12, second)).statusLine).toEqual(haikuLow);
	});

	const brewing: Activity = { text: 'Brewing…', details: ['thinking with high effort'] };
	const shown = (activity: Activity | null, at = 10): SessionInput => ({ kind: 'activity', activity, at });
	const viewed: SessionInput = { kind: 'view_changed', viewing: true, at: 1 };

	test('what Claude Code says it is doing shows while the session works with a client viewing it, and a reading that repeats it leaves the model as it was', () => {
		const model = run(started, viewed, prompted, shown(brewing));
		expect(model.activity).toEqual(brewing);
		expect(reduce(model, shown({ text: 'Brewing…', details: ['thinking with high effort'] }, 11))).toBe(model);
		expect(reduce(model, shown({ text: 'Brewing…', details: ['↓ 965 tokens', 'thinking with high effort'] })).activity).toEqual({ text: 'Brewing…', details: ['↓ 965 tokens', 'thinking with high effort'] });
		expect(reduce(model, shown(null)).activity).toBeNull();
	});

	test.each<[string, SessionInput]>([
		['the turn ends', hook('stop', { lastAssistantMessage: 'done' }, 11)],
		['the turn fails', hook('stop_failure', { error: 'overloaded', lastAssistantMessage: null, transcriptPath: null }, 11)],
		['the session waits for an approval', { kind: 'request_opened', requestId: req1, item: approval(req1), at: 11 }],
		['the turn is interrupted', { kind: 'interrupted', at: 11 }],
		['the pane exits', { kind: 'pane_exited', at: 11 }],
		['the last client stops viewing the session', { kind: 'view_changed', viewing: false, at: 11 }],
	])('the activity goes away when %s', (_, input) => {
		expect(reduce(run(started, viewed, prompted, shown(brewing)), input).activity).toBeNull();
	});

	test('a reading for a session that is not working, or that no client views, shows nothing', () => {
		expect(run(started, viewed, shown(brewing)).activity).toBeNull();
		expect(run(started, prompted, shown(brewing)).activity).toBeNull();
	});

	test('reduce returns a new model and leaves its input untouched', () => {
		const before = run(started, prompted);
		const snapshot = structuredClone(before);
		const after = reduce(before, hook('assistant_text', { messageId: 'm1', index: 0, final: false, delta: 'x' }, 3));
		expect(after).not.toBe(before);
		expect(before).toEqual(snapshot);
	});
});
