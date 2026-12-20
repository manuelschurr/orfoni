import type { SessionSummary, TaskItem } from '@orfoni/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { expect, test, vi } from 'vitest';
import { claudeModels, connectedClient, spoken, stubDialogs, summary } from '../testing';
import SessionHeader from './SessionHeader.svelte';

stubDialogs();

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const opus = { id: 'claude-opus-5-5', name: 'Opus 5.5' };
const taskList: TaskItem[] = [
	{ id: '1', subject: 'Get the laptop tunnel up', status: 'completed', activeForm: null },
	{ id: '2', subject: 'Test 1: two pairs ranging at once', status: 'in_progress', activeForm: 'Running the two-pair test' },
	{ id: '3', subject: 'Test 2: four pairs ranging at once', status: 'pending', activeForm: null },
];

async function header(changes: Parameters<typeof summary>[2], props: { narrow?: boolean; touch?: boolean; onback?: () => void; ontasks?: () => void; onterminal?: () => void; onfiles?: () => void; onshell?: (target: string) => void; shellsWithoutTab?: string[] } = {}) {
	const session = summary('s1', 'working', { title: 'Fix the login page', ...changes });
	const { client, transport } = await connectedClient([session]);
	const forked = vi.fn();
	const rendered = render(SessionHeader, { client, session, onterminal: () => {}, onshell: () => {}, onforked: forked, ...props });
	// What the hub broadcasts when Claude Code reports, and the header the app then shows.
	const report = (reported: Partial<SessionSummary>) => {
		const next = { ...session, ...reported };
		transport.push({ type: 'sessionUpdated', session: next });
		rendered.rerender({ session: next });
	};
	return { ...rendered, client, transport, session, report, forked };
}

function select(name: string): HTMLSelectElement {
	return screen.getByRole('combobox', { name }) as HTMLSelectElement;
}

function chosen(name: string): string {
	return select(name).selectedOptions[0]?.textContent ?? '';
}

function options(name: string): (string | null)[] {
	return [...select(name).options].map((option) => option.textContent);
}

function grouped(name: string, label: string): (string | null)[] {
	return [...select(name).querySelectorAll(`optgroup[label="${label}"] option`)].map((option) => option.textContent);
}

async function pick(name: string, value: string): Promise<void> {
	await fireEvent.change(select(name), { target: { value } });
}

function note(): string | null {
	return screen.queryByRole('status')?.textContent ?? null;
}

test('the header shows where the session stands, how many tasks are done, and its memory against the limit', async () => {
	await header({
		summary: { about: 'Moves the login form to the new design system.', status: 'Tests pass, waiting on review.', at: 900 },
		tasks: { done: 3, total: 7 },
		memory: { currentBytes: 2 * GB, maxBytes: 8 * GB, oomKills: 0 },
	});
	expect(screen.getByText('Tests pass, waiting on review.')).toBeTruthy();
	expect(screen.queryByText('Moves the login form to the new design system.')).toBeNull();

	const tasks = screen.getByRole('progressbar', { name: 'Tasks' });
	expect([tasks.getAttribute('aria-valuenow'), tasks.getAttribute('aria-valuemax')]).toEqual(['3', '7']);
	expect(tasks.getAttribute('aria-valuetext')).toBe('3 of 7 tasks done');
	expect(screen.getByText('3/7')).toBeTruthy();

	const memory = screen.getByRole('meter', { name: 'Memory' });
	expect(memory.getAttribute('aria-valuetext')).toBe('2.0 GB of 8.0 GB');
	expect(screen.getByText('2.0 GB of 8.0 GB')).toBeTruthy();
	expect(screen.queryByText(/near the limit/)).toBeNull();
});

test.each(['idle', 'working'] as const)('while the session is %s, the header shows the task progress and leaves the list to the sidebar beside the conversation', async (state) => {
	await header({ state, tasks: { done: 1, total: 3 }, taskList });
	expect(screen.getByRole('progressbar', { name: 'Tasks' }).getAttribute('aria-valuetext')).toBe('1 of 3 tasks done');
	expect(screen.queryByRole('button', { name: 'Task list' })).toBeNull();
	expect(screen.queryByRole('list', { name: 'Tasks' })).toBeNull();
});

test('a session that ran into a plan limit says so, with when the limit resets and when orfoni sends continue, until it works again', async () => {
	const resetsAt = Date.now() + 3 * 3600_000;
	const clock = (time: number) => new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(time);
	const { report } = await header({ state: 'failed', limit: { resetsAt: null, continuesAt: null } });
	expect(screen.getByText('Limit reached')).toBeTruthy();
	expect(screen.queryByRole('status')).toBeNull();
	report({ limit: { resetsAt, continuesAt: resetsAt + 60_000 } });
	await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(`The limit resets at ${clock(resetsAt)}. orfoni sends continue at ${clock(resetsAt + 60_000)}.`));
	report({ limit: { resetsAt, continuesAt: null } });
	await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(`The limit resets at ${clock(resetsAt)}.`));
	report({ state: 'working', limit: null });
	await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull());
	expect(screen.getByText('Working')).toBeTruthy();
});

test('a session whose turn ended on an API error says so, with when orfoni sends continue, until it works again', async () => {
	const continuesAt = Date.now() + 30_000;
	const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(continuesAt);
	const { report } = await header({ state: 'failed', apiError: { continuesAt } });
	expect(screen.getByText('API error')).toBeTruthy();
	expect(screen.getByRole('status').textContent).toBe(`orfoni sends continue at ${clock}.`);
	report({ apiError: { continuesAt: null } });
	await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull());
	report({ state: 'working', apiError: null });
	await vi.waitFor(() => expect(screen.getByText('Working')).toBeTruthy());
});

test('a session that never created a task, has no summary, and reports no memory, model, or effort shows none of them', async () => {
	await header({});
	expect(screen.queryByRole('progressbar')).toBeNull();
	expect(screen.queryByRole('meter')).toBeNull();
	expect(screen.queryByText(/GB|MB/)).toBeNull();
	expect(screen.queryByRole('combobox')).toBeNull();
});

test('the header shows the model and effort Claude Code reports, among the models and levels it can switch to', async () => {
	await header({ state: 'idle', model: opus, effort: 'xhigh' });
	expect(chosen('Model')).toBe('Opus 5.5');
	expect(chosen('Effort')).toBe('Extra high');
	expect(options('Model')).toEqual(['Opus 5.5', 'Fable', 'Sonnet', 'Haiku']);
	expect(options('Effort')).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max']);
	expect(select('Model').disabled).toBe(false);
	expect(select('Effort').disabled).toBe(false);
});

// /model and /effort typed into Claude Code also become the defaults of every new session, so the header restarts this one session on the flags instead.
test('a new effort restarts the session on it, and shows as the effort only once Claude Code reports it', async () => {
	const { transport, report, session } = await header({ state: 'idle', model: opus, effort: 'xhigh' });
	await pick('Effort', 'high');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', effort: 'high' }]);
	expect(transport.requests('send')).toEqual([]);
	expect(chosen('Effort')).toBe('Extra high');
	expect(note()).toBe('Restarting on High');
	expect(select('Effort').disabled).toBe(true);

	report({ state: 'offline', model: null, effort: null });
	expect(note()).toBe('Restarting on High');
	transport.respond('relaunchSession', { session: { ...session, state: 'offline', model: null, effort: null } });
	report({ state: 'idle', model: opus, effort: 'high' });
	expect(chosen('Effort')).toBe('High');
	expect(note()).toBeNull();
	expect(select('Effort').disabled).toBe(false);
});

test('a new model restarts the session on its alias, and shows under the name Claude Code reports', async () => {
	const { transport, report, session } = await header({ state: 'answered', model: opus, effort: 'xhigh' });
	await pick('Model', 'sonnet');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'sonnet' }]);
	expect(chosen('Model')).toBe('Opus 5.5');
	expect(note()).toBe('Restarting on Sonnet');
	transport.respond('relaunchSession', { session });

	report({ model: { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' } });
	expect(chosen('Model')).toBe('Sonnet 5.5');
	expect(options('Model')).toEqual(['Opus', 'Fable', 'Sonnet 5.5', 'Haiku']);
	expect(note()).toBeNull();
});

// Claude Code's own picker folds the older models behind More models.
test('once the hub lists the models Claude Code offers, the header offers them in its order, the older ones under More models, and shows the one the session runs on as itself', async () => {
	const { transport } = await header({ state: 'idle', model: { id: 'claude-opus-4-8', name: 'Opus 4.8' }, effort: 'xhigh' });
	expect(options('Model')).toEqual(['Opus 4.8', 'Fable', 'Sonnet', 'Haiku']);
	transport.respond('listModels', { models: claudeModels });
	await waitFor(() => expect(options('Model')).toEqual(['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.1', 'Opus 4.8', 'Opus 4.7']));
	expect(grouped('Model', 'More models')).toEqual(['Fable 5.1', 'Opus 4.8', 'Opus 4.7']);
	expect(chosen('Model')).toBe('Opus 4.8');
	expect(select('Model').value).toBe('claude-opus-4-8');
	await pick('Model', 'opus');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'opus' }]);
	expect(note()).toBe('Restarting on Opus 5.5');
});

test('a model from More models restarts the session on its full ID, and a context window of a million tokens still finds its row', async () => {
	const { transport, report, session } = await header({ state: 'idle', model: { id: 'claude-opus-5-5[1m]', name: 'Opus 5.5 (1M context)' }, effort: 'xhigh' });
	transport.respond('listModels', { models: claudeModels });
	await waitFor(() => expect(chosen('Model')).toBe('Opus 5.5 (1M context)'));
	expect(select('Model').value).toBe('opus');
	await pick('Model', 'claude-opus-4-7');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'claude-opus-4-7' }]);
	expect(note()).toBe('Restarting on Opus 4.7');
	transport.respond('relaunchSession', { session });
	report({ model: { id: 'claude-opus-4-7', name: 'Opus 4.7' } });
	expect(chosen('Model')).toBe('Opus 4.7');
	expect(note()).toBeNull();
});

test.each(['working', 'needs_approval', 'needs_answer'] as const)('while the session is %s, its model and effort show but wait until it is idle', async (state) => {
	await header({ state, model: opus, effort: 'xhigh' });
	expect(chosen('Model')).toBe('Opus 5.5');
	expect(select('Model').disabled).toBe(true);
	expect(select('Model').title).toBe('You can change the model while the session is idle.');
	expect(select('Effort').disabled).toBe(true);
	expect(select('Effort').title).toBe('You can change the effort while the session is idle.');
});

// Another model is the usual way out of an API error, and an offline session starts on the model picked.
test.each(['failed', 'offline'] as const)('a session that is %s can change its model and effort', async (state) => {
	const { transport } = await header({ state, model: opus, effort: 'xhigh' });
	expect(select('Model').disabled).toBe(false);
	await pick('Model', 'sonnet');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'sonnet' }]);
});

// A session started before orfoni read the status line reports nothing until it restarts, and a pick restarts it.
test('a session whose model and effort are unknown shows them as unknown, and a pick restarts it on the choice', async () => {
	const { transport } = await header({ state: 'idle', model: null, effort: null });
	expect(chosen('Model')).toBe('Unknown');
	expect(chosen('Effort')).toBe('Unknown');
	await pick('Model', 'opus');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'opus' }]);
});

test('a change the hub refuses says so and leaves the model Claude Code reports', async () => {
	const { transport } = await header({ state: 'idle', model: opus, effort: 'xhigh' });
	await pick('Model', 'haiku');
	transport.fail('relaunchSession', 'not_ready', 'session s1 is working');
	await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Changing the model failed: session s1 is working'));
	expect(note()).toBeNull();
	expect(chosen('Model')).toBe('Opus 5.5');
});

test('a change Claude Code has not reported 20 seconds after the restart says so, and the note can be dismissed', async () => {
	const { transport, session } = await header({ state: 'idle', model: opus, effort: 'xhigh' });
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	try {
		await pick('Model', 'fable');
		transport.respond('relaunchSession', { session });
		await vi.advanceTimersByTimeAsync(19_000);
		expect(note()).toBe('Restarting on Fable');
		await vi.advanceTimersByTimeAsync(1_000);
		expect(note()).toBe('Claude Code has not reported Fable yet. Check the terminal.');
		expect(chosen('Model')).toBe('Opus 5.5');
		expect(select('Model').disabled).toBe(false);
		await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
		expect(note()).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

test('a change still waiting for Claude Code shows again after switching to another session and back', async () => {
	const { client, transport, session, unmount } = await header({ state: 'idle', model: opus, effort: 'xhigh' });
	await pick('Effort', 'max');
	transport.respond('relaunchSession', { session });
	await vi.waitFor(() => expect(transport.requests('relaunchSession')).toHaveLength(1));
	unmount();
	render(SessionHeader, { client, session, onterminal: () => {}, onshell: () => {}, onforked: () => {} });
	expect(note()).toBe('Restarting on Max');
});

test('a model that reports no effort level shows no effort to change', async () => {
	await header({ state: 'idle', model: { id: 'claude-haiku-4-5', name: 'Haiku 4.5' }, effort: null });
	expect(chosen('Model')).toBe('Haiku 4.5');
	expect(screen.queryByRole('combobox', { name: 'Effort' })).toBeNull();
	expect(screen.queryByText('Effort')).toBeNull();
});

test('a model and an effort level outside the known ones still show as Claude Code reports them, and the known ones switch away from them', async () => {
	const { transport, report } = await header({ state: 'idle', model: { id: 'claude-mythos-1', name: 'Mythos 1' }, effort: 'ultra' });
	expect(chosen('Model')).toBe('Mythos 1');
	expect(options('Model')).toEqual(['Mythos 1', 'Opus', 'Fable', 'Sonnet', 'Haiku']);
	expect(chosen('Effort')).toBe('ultra');
	expect(options('Effort')).toEqual(['ultra', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
	await pick('Model', 'opus');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', model: 'opus' }]);
	expect(chosen('Model')).toBe('Mythos 1');

	report({ model: opus, effort: 'high' });
	expect(chosen('Model')).toBe('Opus 5.5');
	expect(options('Model')).toEqual(['Opus 5.5', 'Fable', 'Sonnet', 'Haiku']);
	expect(chosen('Effort')).toBe('High');
	expect(options('Effort')).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max']);
});

test('memory above 80 percent of the limit is called out in words, not only in colour', async () => {
	await header({ memory: { currentBytes: 6.6 * GB, maxBytes: 8 * GB, oomKills: 0 } });
	const memory = screen.getByRole('meter', { name: 'Memory' });
	expect(memory.getAttribute('aria-valuetext')).toBe('6.6 GB of 8.0 GB, near the limit');
	expect(screen.getByText('near the limit')).toBeTruthy();
});

test('memory with no limit shows the amount without a meter, and an out-of-memory kill is named', async () => {
	await header({ memory: { currentBytes: 300 * MB, maxBytes: null, oomKills: 1 } });
	expect(screen.queryByRole('meter')).toBeNull();
	expect(screen.getByText('300 MB')).toBeTruthy();
	expect(screen.getByText('killed for using too much memory once')).toBeTruthy();
});

test('Stop says that it ends Claude in this session, on claude.ai too, and how to start it again', async () => {
	await header({});
	expect(screen.getByRole('button', { name: 'Stop' }).title).toBe('Ends Claude in this session, which also ends it on claude.ai. Send a message to start it again.');
});

test('Mark unread shows for a session that is done, asks the hub, and leaves the session', async () => {
	const { client, transport, session } = await header({ state: 'idle' });
	client.selected = session.id;
	await fireEvent.click(screen.getByRole('button', { name: 'Mark unread' }));
	expect(transport.requests('markUnread')).toEqual([expect.objectContaining({ sessionId: 's1' })]);
	transport.respond('markUnread', {});
	await waitFor(() => expect(client.selected).toBeNull());
});

test('a session that works or is offline offers no Mark unread', async () => {
	const { report } = await header({ state: 'working' });
	expect(screen.queryByRole('button', { name: 'Mark unread' })).toBeNull();
	report({ state: 'offline' });
	await waitFor(() => expect(screen.queryByRole('button', { name: 'Interrupt' })).toBeNull());
	expect(screen.queryByRole('button', { name: 'Mark unread' })).toBeNull();
});

async function openFork() {
	await fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
	return screen.getByRole('dialog', { name: 'Fork "Fix the login page"' });
}

async function forkWith(text: string, ...more: string[]) {
	const dialog = await openFork();
	await fireEvent.input(within(dialog).getByRole('textbox', { name: 'First message of the fork' }), { target: { value: text } });
	for (const [at, message] of more.entries()) {
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Add another fork' }));
		await fireEvent.input(within(dialog).getByRole('textbox', { name: `First message of fork ${at + 2}` }), { target: { value: message } });
	}
	return dialog;
}

function messages(dialog: HTMLElement): string[] {
	return within(dialog).getAllByRole<HTMLTextAreaElement>('textbox').map((field) => field.value);
}

function forkOf(id: string, prompt: string) {
	return { session: summary(id, 'working', { title: `${prompt} ⑂` }), needsTrust: false };
}

test('Fork asks for the first message of the fork, starts the fork on it, titled after it with the fork mark, and hands it on to be opened', async () => {
	const { transport, session, forked } = await header({ state: 'answered' });
	const dialog = await forkWith('Try a passkey login instead');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Fork' }));
	expect(transport.requests('forkSession')).toMatchObject([{ sessionId: session.id, prompt: 'Try a passkey login instead', title: 'Try a passkey login instead ⑂' }]);
	const started = forkOf('s2', 'Try a passkey login instead');
	transport.respond('forkSession', started);
	await vi.waitFor(() => expect(forked.mock.calls).toEqual([[[started]]]));
	expect(screen.queryByRole('dialog')).toBeNull();
});

test('Fork starts one fork for each message, one after another and each titled after its own, and hands them on together', async () => {
	const { transport, session, forked } = await header({ state: 'answered' });
	const dialog = await forkWith('Build the parser', 'Build the store', 'Build the view');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 3 forks' }));
	const started = [forkOf('s2', 'Build the parser'), forkOf('s3', 'Build the store'), forkOf('s4', 'Build the view')];
	for (const [at, fork] of started.entries()) {
		await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(at + 1));
		expect(forked).not.toHaveBeenCalled();
		expect((within(dialog).getByRole('button', { name: 'Forking' }) as HTMLButtonElement).disabled).toBe(true);
		expect((within(dialog).getByRole('button', { name: 'Add another fork' }) as HTMLButtonElement).disabled).toBe(true);
		for (const field of within(dialog).getAllByRole<HTMLTextAreaElement>('textbox')) expect(field.disabled).toBe(true);
		transport.respond('forkSession', fork);
	}
	await vi.waitFor(() => expect(forked.mock.calls).toEqual([[started]]));
	expect(transport.requests('forkSession')).toMatchObject([
		{ sessionId: session.id, prompt: 'Build the parser', title: 'Build the parser ⑂' },
		{ sessionId: session.id, prompt: 'Build the store', title: 'Build the store ⑂' },
		{ sessionId: session.id, prompt: 'Build the view', title: 'Build the view ⑂' },
	]);
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(messages(await openFork())).toEqual(['']);
});

test('Add another fork adds an empty message and puts the cursor in it, and the fork button counts the messages that are filled and skips the rest', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await openFork();
	const button = (name: string) => within(dialog).getByRole('button', { name }) as HTMLButtonElement;
	const type = (name: string, value: string) => fireEvent.input(within(dialog).getByRole('textbox', { name }), { target: { value } });
	expect(button('Fork').disabled).toBe(true);
	await fireEvent.click(button('Add another fork'));
	await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole('textbox', { name: 'First message of fork 2' })));
	expect(button('Fork').disabled).toBe(true);
	await type('First message of fork 2', 'Build the store');
	expect(button('Fork').disabled).toBe(false);
	await fireEvent.click(button('Add another fork'));
	await type('First message of fork 3', '   ');
	expect(button('Fork').disabled).toBe(false);
	await fireEvent.click(button('Add another fork'));
	await type('First message of fork 4', 'Build the view');
	await fireEvent.click(button('Start 2 forks'));
	transport.respond('forkSession', forkOf('s2', 'Build the store'));
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(2));
	transport.respond('forkSession', forkOf('s3', 'Build the view'));
	await vi.waitFor(() => expect(forked).toHaveBeenCalledOnce());
	expect(transport.requests('forkSession').map(({ prompt }) => prompt)).toEqual(['Build the store', 'Build the view']);
});

test('when a fork fails after others started, the dialog says how many did and keeps only the messages that did not, and another try sends only those', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await forkWith('Build the parser', 'Build the store', 'Build the view');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 3 forks' }));
	const [parser, store, view] = [forkOf('s2', 'Build the parser'), forkOf('s3', 'Build the store'), forkOf('s4', 'Build the view')];
	transport.respond('forkSession', parser);
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(2));
	transport.fail('forkSession', 'internal', 'tmux did not start');
	expect((await within(dialog).findByRole('alert')).textContent).toBe('1 fork started. Forking the next one failed: tmux did not start');
	expect(messages(dialog)).toEqual(['Build the store', 'Build the view']);
	expect(forked).not.toHaveBeenCalled();

	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 2 forks' }));
	expect(within(dialog).queryByRole('alert')).toBeNull();
	transport.respond('forkSession', store);
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(4));
	transport.fail('forkSession', 'internal', 'tmux did not start');
	expect((await within(dialog).findByRole('alert')).textContent).toBe('2 forks started. Forking the next one failed: tmux did not start');
	expect(messages(dialog)).toEqual(['Build the view']);

	await fireEvent.click(within(dialog).getByRole('button', { name: 'Fork' }));
	transport.respond('forkSession', view);
	await vi.waitFor(() => expect(forked.mock.calls).toEqual([[[parser, store, view]]]));
	expect(transport.requests('forkSession').map(({ prompt }) => prompt)).toEqual(['Build the parser', 'Build the store', 'Build the store', 'Build the view', 'Build the view']);
	expect(screen.queryByRole('dialog')).toBeNull();
});

test('Cancel after a fork failed hands on the ones that started, once', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await forkWith('Build the parser', 'Build the store');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 2 forks' }));
	const parser = forkOf('s2', 'Build the parser');
	transport.respond('forkSession', parser);
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(2));
	transport.fail('forkSession', 'internal', 'tmux did not start');
	await within(dialog).findByRole('alert');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(forked.mock.calls).toEqual([[[parser]]]);
	expect(messages(await openFork())).toEqual(['Build the store']);
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(forked).toHaveBeenCalledOnce();
});

test('closing the dialog while forks are starting lets the rest start and hands all of them on at the end', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await forkWith('Build the parser', 'Build the store');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 2 forks' }));
	const [parser, store] = [forkOf('s2', 'Build the parser'), forkOf('s3', 'Build the store')];
	transport.respond('forkSession', parser);
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(2));
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(forked).not.toHaveBeenCalled();
	transport.respond('forkSession', store);
	await vi.waitFor(() => expect(forked.mock.calls).toEqual([[[parser, store]]]));
});

test('a fork that fails after the dialog was closed brings the dialog back with the reason and the messages that did not start', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await forkWith('Build the parser', 'Build the store');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Start 2 forks' }));
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	const parser = forkOf('s2', 'Build the parser');
	transport.respond('forkSession', parser);
	await vi.waitFor(() => expect(transport.requests('forkSession')).toHaveLength(2));
	expect(screen.queryByRole('dialog')).toBeNull();
	transport.fail('forkSession', 'internal', 'tmux did not start');
	expect((await screen.findByRole('alert')).textContent).toBe('1 fork started. Forking the next one failed: tmux did not start');
	expect(messages(dialog)).toEqual(['Build the store']);
	expect(forked).not.toHaveBeenCalled();
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(forked.mock.calls).toEqual([[[parser]]]);
});

test('Cancel keeps the messages that are filled for the next time, and leaves no blank ones behind', async () => {
	await header({ state: 'idle' });
	await fireEvent.click(within(await forkWith('Build the parser', '', 'Build the view', ' ')).getByRole('button', { name: 'Cancel' }));
	const dialog = await openFork();
	expect(messages(dialog)).toEqual(['Build the parser', 'Build the view']);
	for (const field of within(dialog).getAllByRole('textbox')) await fireEvent.input(field, { target: { value: '' } });
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(messages(await openFork())).toEqual(['']);
});

test('Enter in the message forks, as it sends in the message box, and Cancel forks nothing', async () => {
	const { transport } = await header({ state: 'idle' });
	const dialog = await forkWith('Try a passkey login instead');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(transport.requests('forkSession')).toEqual([]);
	await fireEvent.keyDown(within(await forkWith('Try a passkey login instead')).getByRole('textbox'), { key: 'Enter' });
	expect(transport.requests('forkSession')).toMatchObject([{ prompt: 'Try a passkey login instead' }]);
});

test('on a touch screen, Enter in the message adds a line, as it does in the message box, and the Fork button forks', async () => {
	const { transport } = await header({ state: 'idle' }, { touch: true });
	const dialog = await forkWith('Try a passkey login instead');
	// An Enter the dialog leaves alone is one the browser turns into a new line.
	expect(await fireEvent.keyDown(within(dialog).getByRole('textbox'), { key: 'Enter' })).toBe(true);
	expect(transport.requests('forkSession')).toEqual([]);
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Fork' }));
	expect(transport.requests('forkSession')).toMatchObject([{ prompt: 'Try a passkey login instead' }]);
});

test('Fork says what it does, and a session that is working or waits on you forks once Claude has finished', async () => {
	const { report } = await header({ state: 'idle' });
	const fork = () => screen.getByRole('button', { name: 'Fork' }) as HTMLButtonElement;
	expect([fork().disabled, fork().title]).toEqual([false, 'Starts one or more sessions that go on from this point, each with a first message of its own, so the conversation can take several directions at once.']);
	report({ state: 'working' });
	expect([fork().disabled, fork().title]).toEqual([true, 'You can fork as soon as Claude has finished the turn, as often as you like.']);
	report({ state: 'needs_approval' });
	expect(fork().disabled).toBe(true);
});

test('a fork the hub refuses says why in the dialog and keeps the message, with the cursor in it for another try', async () => {
	const { transport, forked } = await header({ state: 'idle' });
	const dialog = await forkWith('Try a passkey login instead');
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Fork' }));
	transport.fail('forkSession', 'not_ready', 'session s1 has nothing to fork yet');
	expect((await within(dialog).findByRole('alert')).textContent).toBe('Forking failed: session s1 has nothing to fork yet');
	expect(messages(dialog)).toEqual(['Try a passkey login instead']);
	await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole('textbox')));
	expect(forked).not.toHaveBeenCalled();
});

function nameField(): HTMLInputElement {
	return screen.getByRole('textbox', { name: 'Session name' }) as HTMLInputElement;
}

test('Rename turns the title into a field with the name, and Enter gives the session the new name, which the header shows once the hub tells', async () => {
	const { transport, session, report } = await header({ state: 'idle' });
	await fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
	expect(nameField().value).toBe('Fix the login page');
	await fireEvent.input(nameField(), { target: { value: '  Login redesign  ' } });
	await fireEvent.keyDown(nameField(), { key: 'Enter' });
	expect(transport.requests('renameSession')).toMatchObject([{ sessionId: session.id, title: 'Login redesign' }]);
	expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull();
	transport.respond('renameSession', { session: { ...session, title: 'Login redesign' } });
	report({ title: 'Login redesign' });
	expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Login redesign');
});

test('a double click on the title renames too, and leaving the field keeps the new name as Enter does', async () => {
	const { transport } = await header({ state: 'working' });
	await fireEvent.dblClick(screen.getByRole('heading', { level: 1 }));
	await fireEvent.input(nameField(), { target: { value: 'Login redesign' } });
	await fireEvent.blur(nameField());
	expect(transport.requests('renameSession')).toMatchObject([{ title: 'Login redesign' }]);
});

test('Escape leaves the name as it was, and a name left empty or unchanged sends nothing', async () => {
	const { transport } = await header({ state: 'idle' });
	for (const [value, key] of [['Login redesign', 'Escape'], ['   ', 'Enter'], ['Fix the login page', 'Enter']] as const) {
		await fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
		await fireEvent.input(nameField(), { target: { value } });
		await fireEvent.keyDown(nameField(), { key });
		expect(screen.queryByRole('textbox', { name: 'Session name' })).toBeNull();
	}
	expect(transport.requests('renameSession')).toEqual([]);
	expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Fix the login page');
});

test('a rename the hub refuses says why', async () => {
	const { transport } = await header({ state: 'idle' });
	await fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
	await fireEvent.input(nameField(), { target: { value: 'Login redesign' } });
	await fireEvent.keyDown(nameField(), { key: 'Enter' });
	transport.fail('renameSession', 'not_found', 'no session s1');
	expect((await screen.findByRole('alert')).textContent).toBe('Renaming failed: no session s1');
});

test('the header shows the permission mode Claude Code reports, and a new one restarts the session in it, shown only once Claude Code reports it', async () => {
	const { transport, report, session } = await header({ state: 'idle', model: opus, effort: 'xhigh', permissionMode: 'auto' });
	expect(chosen('Permissions')).toBe('Auto');
	expect(options('Permissions')).toEqual(['Auto', 'Manual', 'Accept edits', 'Plan']);
	await pick('Permissions', 'plan');
	expect(transport.requests('relaunchSession')).toMatchObject([{ sessionId: 's1', permissionMode: 'plan' }]);
	expect(chosen('Permissions')).toBe('Auto');
	expect(note()).toBe('Restarting on Plan');
	transport.respond('relaunchSession', { session: { ...session, state: 'offline', permissionMode: null } });
	report({ state: 'idle', permissionMode: 'plan' });
	expect(chosen('Permissions')).toBe('Plan');
	expect(note()).toBeNull();
});

test('a session that has not reported its permission mode shows it as unknown, and it waits while Claude works', async () => {
	const { report } = await header({ state: 'idle', permissionMode: null });
	expect(chosen('Permissions')).toBe('Unknown');
	report({ state: 'working', permissionMode: 'default' });
	expect(chosen('Permissions')).toBe('Manual');
	expect(select('Permissions').disabled).toBe(true);
});

test('the header shows how full the context window is, and near the end a Compact button that compacts the conversation', async () => {
	const { transport, report } = await header({ state: 'idle', context: 42 });
	expect(screen.getByRole('meter', { name: 'Context' }).getAttribute('aria-valuetext')).toBe('42% of the context window used');
	expect(screen.getByText('42%')).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull();
	report({ context: 86.4 });
	expect(screen.getByRole('meter', { name: 'Context' }).getAttribute('aria-valuetext')).toBe('86% of the context window used, near where Claude Code compacts it');
	await fireEvent.click(screen.getByRole('button', { name: 'Compact' }));
	expect(transport.requests('send')).toMatchObject([{ sessionId: 's1', text: '/compact' }]);
});

test('a session that has not reported its context shows none, and one that works or is offline offers no Compact', async () => {
	const { report } = await header({ state: 'idle', context: null });
	expect(screen.queryByRole('meter', { name: 'Context' })).toBeNull();
	report({ state: 'working', context: 90 });
	expect(screen.getByRole('meter', { name: 'Context' })).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull();
	report({ state: 'offline', context: 90 });
	expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull();
});

test('a narrow header shows the back control, the title and the state, and keeps the actions, gauges and settings behind More', async () => {
	const onback = vi.fn();
	await header(
		{ summary: { about: 'Moves the login form.', status: 'Tests pass, waiting on review.', at: 900 }, memory: { currentBytes: 2 * GB, maxBytes: 8 * GB, oomKills: 0 }, context: 40, model: opus, effort: 'high', permissionMode: 'default' },
		{ narrow: true, onback },
	);
	expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Fix the login page');
	expect(screen.getByText('Working')).toBeTruthy();
	expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull();
	expect(screen.queryByRole('meter', { name: 'Memory' })).toBeNull();
	expect(screen.queryByText('Tests pass, waiting on review.')).toBeNull();

	const more = screen.getByRole('button', { name: 'More' });
	expect(more.getAttribute('aria-expanded')).toBe('false');
	await fireEvent.click(more);
	expect(more.getAttribute('aria-expanded')).toBe('true');
	for (const name of ['Terminal', 'New shell', 'Fork', 'Interrupt', 'Stop', 'Remove']) expect(screen.getByRole('button', { name })).toBeTruthy();
	for (const name of ['Model', 'Effort', 'Permissions']) expect(screen.getByRole('combobox', { name })).toBeTruthy();
	for (const name of ['Memory', 'Context']) expect(screen.getByRole('meter', { name })).toBeTruthy();
	expect(screen.getByText('Tests pass, waiting on review.')).toBeTruthy();
	await fireEvent.click(more);
	expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull();

	await fireEvent.click(screen.getByRole('button', { name: 'Back to the sessions' }));
	expect(onback).toHaveBeenCalledOnce();
});

test('in a narrow header, Terminal, Files and New shell fold More away as they open over the conversation', async () => {
	const onterminal = vi.fn();
	const onfiles = vi.fn();
	const onshell = vi.fn();
	const { transport } = await header({ state: 'idle' }, { narrow: true, onterminal, onfiles, onshell });
	const more = screen.getByRole('button', { name: 'More' });

	await fireEvent.click(more);
	await fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
	expect(onterminal).toHaveBeenCalledOnce();
	expect(more.getAttribute('aria-expanded')).toBe('false');
	expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull();

	await fireEvent.click(more);
	await fireEvent.click(screen.getByRole('button', { name: 'Files' }));
	expect(onfiles).toHaveBeenCalledOnce();
	expect(more.getAttribute('aria-expanded')).toBe('false');

	await fireEvent.click(more);
	await fireEvent.click(screen.getByRole('button', { name: 'New shell' }));
	transport.answer(transport.unanswered('openShell'), { target: 'orfoni-s1-sh2' });
	await waitFor(() => expect(onshell).toHaveBeenCalledWith('orfoni-s1-sh2'));
	expect(more.getAttribute('aria-expanded')).toBe('false');
});

test('the header opens each shell that runs without a tab, by its number, and a narrow one folds More away as it does', async () => {
	const onshell = vi.fn();
	const { rerender } = await header({ state: 'idle' }, { onshell, shellsWithoutTab: ['=orfoni-s1-sh1', '=orfoni-s1-sh4'] });
	const shells = screen.getAllByRole('button', { name: /^Shell / });
	expect(shells.map((button) => button.textContent)).toEqual(['Shell 1', 'Shell 4']);
	expect(shells[0]?.title).toBe("Shell 1 still runs in the session's folder. Opens it again.");
	await fireEvent.click(screen.getByRole('button', { name: 'Shell 4' }));
	expect(onshell).toHaveBeenCalledWith('=orfoni-s1-sh4');

	await rerender({ narrow: true, shellsWithoutTab: ['=orfoni-s1-sh1'] });
	const more = screen.getByRole('button', { name: 'More' });
	await fireEvent.click(more);
	await fireEvent.click(screen.getByRole('button', { name: 'Shell 1' }));
	expect(onshell).toHaveBeenLastCalledWith('=orfoni-s1-sh1');
	expect(more.getAttribute('aria-expanded')).toBe('false');
});

test('a narrow header has a control with the count of done tasks that opens the task list, and none without a task list', async () => {
	const ontasks = vi.fn();
	const { report } = await header({ taskList }, { narrow: true, ontasks });
	const tasks = screen.getByRole('button', { name: 'Show the task list, 1 of 3 done' });
	expect(tasks.textContent?.trim()).toBe('1/3');
	await fireEvent.click(tasks);
	expect(ontasks).toHaveBeenCalledOnce();
	report({ taskList: null });
	expect(screen.queryByRole('button', { name: /^Show the task list/ })).toBeNull();
});

// A phone shows the Model setting only under More, so a session orfoni moved to another model would otherwise run on it unnoticed.
test('a narrow header says which model refused a message and which one the session runs on without opening More, until it runs on another model', async () => {
	const { report } = await header({ modelSwitch: { refusedBy: ['claude-opus-5-5'], to: 'claude-opus-4-8' } }, { narrow: true });
	expect(screen.getByRole('button', { name: 'More' }).getAttribute('aria-expanded')).toBe('false');
	expect(note()).toBe('Opus 5.5 refused a message, so this session runs on Opus 4.8.');
	report({ modelSwitch: null });
	await vi.waitFor(() => expect(note()).toBeNull());
});

test('a wide header says it as well, and a header of a session orfoni never moved says nothing of it', async () => {
	const { unmount } = await header({ modelSwitch: { refusedBy: ['claude-opus-5-5', 'claude-opus-4-8'], to: 'claude-fable-5-2' } });
	expect(note()).toBe('Opus 5.5 and Opus 4.8 refused a message, so this session runs on Fable 5.2.');
	unmount();
	await header({ model: { id: 'claude-opus-4-8', name: 'Opus 4.8' } }, { narrow: true });
	expect(note()).toBeNull();
});

test('a narrow header still renames the session', async () => {
	const { transport, session } = await header({ state: 'idle' }, { narrow: true });
	await fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
	await fireEvent.input(nameField(), { target: { value: 'Login redesign' } });
	await fireEvent.keyDown(nameField(), { key: 'Enter' });
	expect(transport.requests('renameSession')).toMatchObject([{ sessionId: session.id, title: 'Login redesign' }]);
});

test('a wide header shows its actions and gauges at once, with no back, task or More control', async () => {
	await header({ taskList, memory: { currentBytes: 2 * GB, maxBytes: 8 * GB, oomKills: 0 } });
	expect(screen.getByRole('button', { name: 'Terminal' })).toBeTruthy();
	expect(screen.getByRole('meter', { name: 'Memory' })).toBeTruthy();
	for (const name of ['Back to the sessions', 'More', /^Show the task list/]) expect(screen.queryByRole('button', { name })).toBeNull();
});
