import type { ChatItem, ClaudeSessionId } from '@orfoni/protocol';
import { describe, expect, test } from 'vitest';
import { withPlanReview } from './plan-review.js';

const CLAUDE = '13d32dd0-f3a4-40e7-ae67-d16326626f89' as ClaudeSessionId;
const FILE = `/root/.claude/plans/${CLAUDE}-drafts/plan-for-review.md`;

const user = (text: string): ChatItem => ({ kind: 'user', id: `user-${text}`, text, at: 1 });
const reply = (text: string): ChatItem => ({ kind: 'assistant', id: `assistant-${text}`, text, done: true });
const tool = (toolUseId: string, name: string, input: unknown, status: 'done' | 'failed' | 'running' = 'done', output?: unknown): ChatItem => ({ kind: 'tool', toolUseId, name, input, status, output });
const draft = (id: string, content: string) => tool(id, 'Write', { file_path: FILE, content });
const edit = (id: string, old_string: string, new_string: string, output?: unknown) => tool(id, 'Edit', { file_path: FILE, old_string, new_string, replace_all: false }, 'done', output);
const card = (id: string, plan: string, status: string) => ({ kind: 'plan', requestId: `plan-${CLAUDE}-${id}`, plan, status, review: true });
const cards = (...chat: ChatItem[]) => withPlanReview(chat, CLAUDE).chat.filter((item) => item.kind === 'plan');

describe('a plan Claude puts up for your comments', () => {
	test('shows as a pending card right after the call that wrote it', () => {
		const chat = [user('plan it'), draft('w1', '# Plan\n1. Go'), reply('The plan is ready.')];
		expect(withPlanReview(chat, CLAUDE)).toEqual({ chat: [chat[0], chat[1], card('w1', '# Plan\n1. Go', 'pending'), chat[2]], review: { card: card('w1', '# Plan\n1. Go', 'pending'), answered: false } });
	});

	test('changes in the turn that wrote it stay on its card', () => {
		expect(cards(user('plan it'), draft('w1', 'Cost: 5'), edit('e1', '5', "$& and $'"))).toEqual([card('w1', "Cost: $& and $'", 'pending')]);
	});

	test('a change after your comment is a new card, and the one before is withdrawn', () => {
		expect(cards(user('plan it'), draft('w1', 'one two one'), user('On the plan: shorter'), edit('e1', 'two', '2'), edit('e2', '2', 'II'))).toEqual([card('w1', 'one two one', 'withdrawn'), card('e1', 'one II one', 'pending')]);
	});

	test('a change to a plan the chat does not hold is read from the file as it was before the change', () => {
		expect(cards(user('On the plan: shorter'), edit('e1', 'two', '2', { originalFile: 'one two' }))).toEqual([card('e1', 'one 2', 'pending')]);
		expect(cards(user('On the plan: shorter'), edit('e1', 'two', '2'))).toEqual([]);
	});

	test.each(['Start the plan', 'On the plan: Start the plan'])('%s starts it', (text) => {
		expect(cards(user('plan it'), draft('w1', 'Go'), user(text))).toEqual([card('w1', 'Go', 'approved')]);
	});

	// Claude Code keeps Start in its card after a message about something else, and drops it once Claude has gone on to work, however you told it to (seen on 2.1.357).
	test('stays open while you talk about it or something else, and has started once Claude changes another file', () => {
		const talk = [user('plan it'), draft('w1', 'Go'), user('What is 2+2?'), reply('4'), tool('b1', 'Bash', { command: 'ls' })];
		expect(cards(...talk)).toEqual([card('w1', 'Go', 'pending')]);
		expect(cards(...talk, user('ok go ahead'), tool('w2', 'Write', { file_path: '/w/NOTES.md', content: 'x' }))).toEqual([card('w1', 'Go', 'approved')]);
	});

	test('another file changed in the turn that wrote the plan does not start it', () => {
		expect(cards(user('plan it'), draft('w1', 'Go'), tool('w2', 'Write', { file_path: '/root/.claude/memory/a.md', content: 'x' }))).toEqual([card('w1', 'Go', 'pending')]);
	});

	test('only a finished write to the plan file makes a card', () => {
		expect(cards(user('plan it'), tool('w1', 'Write', { file_path: FILE, content: 'Go' }, 'failed'), tool('w2', 'Write', { file_path: FILE, content: 'Go' }, 'running'), tool('w3', 'Write', { file_path: '/w/plan-for-review.md', content: 'Go' }), tool('w4', 'Write', { file_path: FILE }))).toEqual([]);
	});

	test('reading a chat that has the cards already gives the same cards', () => {
		const chat = [user('plan it'), draft('w1', 'one two'), user('On the plan: shorter'), edit('e1', 'two', '2')];
		const once = withPlanReview(chat, CLAUDE);
		expect(withPlanReview(once.chat, CLAUDE)).toEqual(once);
	});
});
