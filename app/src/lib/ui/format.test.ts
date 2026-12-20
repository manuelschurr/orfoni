import type { ChatItem } from '@orfoni/protocol';
import { expect, test } from 'vitest';
import { scheduledMessage, summary } from '../testing';
import { apiErrorNote, atTime, continuesAt, conversationPrompt, conversationTitle, limitNote, minutesOfDay, modelSwitchNote, scheduledChip, scheduledFiles, scheduledNote, sessionState, sessionTitle, shellName, shortTime, tabLabel, timeOfDay, windowStartNote } from './format';

const user = (text: string): ChatItem => ({ kind: 'user', id: text, text, at: 1000 });

test('a session without a title is named after its first message that is not a command', () => {
	expect(sessionTitle(summary('a1'), [user('/clear'), user('!ls -la'), user('Fix the login page\nand the logout')])).toBe('Fix the login page');
});

test('a session without a title is named by the first message the hub sends with it, before its chat is open', () => {
	expect(sessionTitle(summary('a1', 'idle', { firstPrompt: 'Fix the login page' }))).toBe('Fix the login page');
	expect(sessionTitle(summary('a1', 'idle', { title: 'Login', firstPrompt: 'Fix the login page' }))).toBe('Login');
	expect(sessionTitle(summary('a1'))).toBe('Untitled session');
});

test('a session whose messages are all commands stays untitled', () => {
	expect(sessionTitle(summary('a1'), [user('/clear')])).toBe('Untitled session');
});

const upload = '@/root/.local/state/orfoni/uploads/0b6c2e1a-1111-4222-8333-944455556666/Q3_report.pdf';

test('a session or an earlier conversation that starts with a PDF is named after the PDF, not where the hub saved it', () => {
	expect(sessionTitle(summary('a1'), [user(`${upload} Summarize it`)])).toBe('Q3_report.pdf Summarize it');
	const conversation = { claudeSessionId: '0b6c2e1a-1111-4222-8333-944455556666', title: `${upload} Summarize it`, firstPrompt: `${upload} Summarize it`, lastModified: 1 } as never;
	expect(conversationTitle(conversation)).toBe('Q3_report.pdf Summarize it');
	expect(conversationPrompt({ ...(conversation as object), title: 'Quarterly numbers' } as never)).toBe('Q3_report.pdf Summarize it');
});

// Times of day on 2026-11-09 and the days after, in the time zone the tests run in, as the app shows them.
const at = (hour: number, minute = 0, day = 9) => new Date(2026, 10, day, hour, minute).getTime();

test('a time within a day shows by its clock, one further off with its weekday, and one past six days with its date too', () => {
	expect(shortTime(at(1, 0, 10), at(21, 12))).toBe('01:00');
	expect(atTime(at(1, 0, 10), at(21, 12))).toBe('at 01:00');
	expect(shortTime(at(12, 0, 12), at(21, 12))).toMatch(/^\S+ 12:00$/);
	expect(atTime(at(12, 0, 12), at(21, 12))).toBe(shortTime(at(12, 0, 12), at(21, 12)));
	expect(shortTime(at(21, 0, 15), at(21, 12))).not.toMatch(/15/);
	// The weekday alone would read as today.
	expect(shortTime(at(21, 0, 16), at(21, 12))).toMatch(/16.*21:00$/);
	expect(atTime(at(21, 0, 16), at(21, 12))).toBe(shortTime(at(21, 0, 16), at(21, 12)));
});

test('a scheduled message says when it goes, that it is on its way, that it waits for your answer, or why it was not sent', () => {
	const now = at(21, 12);
	const message = scheduledMessage({ sendAt: at(22) });
	expect(scheduledNote(message, 'working', now)).toBe('Sends at 22:00');
	expect(scheduledNote({ ...message, sendAt: at(22, 0, 11) }, 'idle', now)).toMatch(/^Sends \S+ 22:00$/);
	expect(scheduledNote(message, 'needs_approval', now)).toBe('Sends at 22:00');
	expect(scheduledNote(message, 'working', at(22))).toBe('Sending');
	expect(scheduledNote(message, 'needs_approval', at(22))).toBe('Waits for your answer to the request above');
	expect(scheduledNote(message, 'needs_answer', at(22))).toBe('Waits for your answer to the request above');
	expect(scheduledNote({ ...message, problem: 'Claude Code did not start within 60 s' }, 'offline', at(22))).toBe('Not sent: Claude Code did not start within 60 s');
});

test('a scheduled message names the files it carries and counts its images', () => {
	expect(scheduledFiles(scheduledMessage({ images: 1 }))).toBe('1 image');
	expect(scheduledFiles(scheduledMessage({ images: 2, documents: ['notes.md', 'report.pdf'] }))).toBe('2 images, notes.md, report.pdf');
	expect(scheduledFiles(scheduledMessage())).toBeNull();
});

test('the list says when the next scheduled message goes, or that one was not sent', () => {
	const now = at(21, 12);
	const next = scheduledMessage({ sendAt: at(22) });
	const failed = scheduledMessage({ sendAt: at(23), problem: 'Claude Code did not start within 60 s' });
	expect(scheduledChip(summary('s1'), now)).toBeNull();
	expect(scheduledChip(summary('s1', 'idle', { scheduled: [next] }), now)).toBe('sends 22:00');
	expect(scheduledChip(summary('s1', 'idle', { scheduled: [next, failed] }), now)).toBe('not sent');
});

test('a session that ran into a plan limit says when the limit resets and when orfoni sends continue', () => {
	const now = at(21, 12);
	expect(limitNote({ resetsAt: at(1, 0, 10), continuesAt: at(1, 1, 10) }, now)).toBe('The limit resets at 01:00. orfoni sends continue at 01:01.');
	expect(limitNote({ resetsAt: at(1, 0, 10), continuesAt: null }, now)).toBe('The limit resets at 01:00.');
	expect(limitNote({ resetsAt: at(1, 0, 10), continuesAt: at(1, 7, 10) }, at(1, 2, 10))).toBe('The limit reset at 01:00. orfoni sends continue at 01:07.');
	expect(limitNote({ resetsAt: null, continuesAt: null }, now)).toBeNull();
});

test('a session whose turn ended on an API error says when orfoni sends continue, and nothing once it sends no more', () => {
	expect(apiErrorNote({ continuesAt: at(21, 13) }, at(21, 12))).toBe('orfoni sends continue at 21:13.');
	expect(apiErrorNote({ continuesAt: null }, at(21, 12))).toBeNull();
});

test('a session orfoni moved to another model after a refusal says which models refused and which one it runs on, and one it never moved says nothing', () => {
	expect(modelSwitchNote({ refusedBy: ['claude-opus-5-5'], to: 'claude-opus-4-8' })).toBe('Opus 5.5 refused a message, so this session runs on Opus 4.8.');
	expect(modelSwitchNote({ refusedBy: ['claude-opus-5-5', 'claude-opus-4-8'], to: 'claude-fable-5-2' })).toBe('Opus 5.5 and Opus 4.8 refused a message, so this session runs on Fable 5.2.');
	expect(modelSwitchNote(null)).toBeNull();
});

test('orfoni sends continue at the time a limit or an API error names, and at none otherwise', () => {
	expect(continuesAt(summary('s1', 'failed', { limit: { resetsAt: 100, continuesAt: 160 } }))).toBe(160);
	expect(continuesAt(summary('s1', 'failed', { apiError: { continuesAt: 30 } }))).toBe(30);
	expect(continuesAt(summary('s1', 'failed', { apiError: { continuesAt: null } }))).toBeNull();
	expect(continuesAt(summary('s1', 'failed'))).toBeNull();
});

test('a failed session reads as failed, and as having reached a limit or hit an API error when that is what failed the turn', () => {
	expect(sessionState(summary('s1', 'failed'))).toBe('Failed');
	expect(sessionState(summary('s1', 'failed', { limit: { resetsAt: null, continuesAt: null } }))).toBe('Limit reached');
	expect(sessionState(summary('s1', 'failed', { apiError: { continuesAt: null } }))).toBe('API error');
	expect(sessionState(summary('s1', 'working'))).toBe('Working');
});

test('a time of day goes into a time field and comes back out of it in minutes after midnight', () => {
	expect(timeOfDay(330)).toBe('05:30');
	expect(timeOfDay(0)).toBe('00:00');
	expect(timeOfDay(1439)).toBe('23:59');
	expect(minutesOfDay('05:30')).toBe(330);
	expect(minutesOfDay('23:59:30')).toBe(1439);
	for (const time of ['', '24:00', '05:60', 'half past five']) expect(minutesOfDay(time)).toBeNull();
});

test("the hub's last start of a window says whether it started one, found one running, or failed", () => {
	const stamp = (time: number) => `<${new Date(time).getHours()}:${String(new Date(time).getMinutes()).padStart(2, '0')}>`;
	expect(windowStartNote({ at: at(5, 30), started: true, resetsAt: at(10, 30), problem: null }, stamp)).toBe('<5:30>: started a window that resets <10:30>.');
	expect(windowStartNote({ at: at(5, 30), started: false, resetsAt: at(6), problem: null }, stamp)).toBe('<5:30>: a window was running until <6:00>.');
	expect(windowStartNote({ at: at(5, 30), started: false, resetsAt: at(6), problem: "You've hit your 5-hour limit" }, stamp)).toBe("<5:30>: a window was running until <6:00>. You've hit your 5-hour limit");
	expect(windowStartNote({ at: at(5, 30), started: false, resetsAt: null, problem: 'authentication_failed' }, stamp)).toBe('<5:30>: failed. authentication_failed');
});

test('a terminal tab shows at most 15 characters of its label, ending in an ellipsis where it cuts, without a space before it', () => {
	expect(tabLabel('Fix the bug')).toBe('Fix the bug');
	expect(tabLabel('Shell 12 in abc')).toBe('Shell 12 in abc');
	expect(tabLabel('Fix the login page')).toBe('Fix the login…');
	expect(tabLabel('Shell 1 in orfoni')).toBe('Shell 1 in orf…');
	expect(tabLabel('Räume 🧹 im Keller aufräumen')).toBe('Räume 🧹 im Kel…');
	expect([...tabLabel('x'.repeat(200))]).toHaveLength(15);
});

test('a shell is named by the number its target ends in', () => {
	expect(shellName('=orfoni-a1-sh3')).toBe('Shell 3');
});
