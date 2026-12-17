import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { beforeEach, expect, test, vi } from 'vitest';
import { toField } from '../send-time';
import { claudeModels, connectedClient, scheduledMessage, stubDialogs, summary } from '../testing';
import NewSessionDialog from './NewSessionDialog.svelte';

stubDialogs();

beforeEach(() => localStorage.clear());

test('a new session starts in auto mode unless you pick another, and manual mode says read-only commands run without asking', async () => {
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	const mode = screen.getByLabelText('Permissions') as HTMLSelectElement;
	expect(mode.value).toBe('auto');
	expect([...mode.options].map((option) => option.textContent)).toEqual(['Auto', 'Manual', 'Accept edits', 'Plan']);

	await fireEvent.change(mode, { target: { value: 'default' } });
	expect(screen.getByText(/Read-only commands such as ls and grep run without asking/)).toBeTruthy();
	await fireEvent.change(mode, { target: { value: 'auto' } });

	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
	expect(transport.requests('startSession')).toMatchObject([{ projectDir: '/root/projects/alpha', permissionMode: 'auto' }]);
});

function shown(select: HTMLSelectElement): string | null {
	return select.selectedOptions[0]?.textContent ?? null;
}

// Claude Code's default model and effort are whatever /model and /effort last saved in a terminal, so orfoni names the ones it starts a session on.
test('a new session starts on a model and effort the dialog names, the first model offered and High until you have started one', async () => {
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	const model = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
	const effort = screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement;
	expect([...model.options].map((option) => option.textContent)).toEqual(['Opus', 'Fable', 'Sonnet', 'Haiku']);
	expect([...effort.options].map((option) => option.textContent)).toEqual(['Low', 'Medium', 'High', 'Extra high', 'Max']);
	expect(shown(model)).toBe('Opus');
	expect(shown(effort)).toBe('High');

	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
	const [started] = transport.requests('startSession');
	expect(started).toMatchObject({ projectDir: '/root/projects/alpha', model: 'opus', effort: 'high' });
});

test('the dialog starts on the model and effort you last started a session with on this device, the model while Claude Code still offers it', async () => {
	const { client, transport } = await connectedClient([]);
	transport.respond('listModels', { models: claudeModels });
	await new Promise((resolve) => setTimeout(resolve, 0));
	const onstarted = vi.fn();
	const { unmount } = render(NewSessionDialog, { client, open: true, onstarted });
	await fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'claude-opus-4-8' } });
	await fireEvent.change(screen.getByRole('combobox', { name: 'Effort' }), { target: { value: 'xhigh' } });
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
	transport.respond('startSession', { session: summary('s1'), needsTrust: false });
	await vi.waitFor(() => expect(onstarted).toHaveBeenCalled());
	unmount();

	render(NewSessionDialog, { client, open: true, onstarted });
	expect(shown(screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement)).toBe('Opus 4.8');
	expect(shown(screen.getByRole('combobox', { name: 'Effort' }) as HTMLSelectElement)).toBe('Extra high');
});

test('a remembered model Claude Code no longer offers gives way to the first one it lists, and one it lists after the dialog opened is picked then', async () => {
	localStorage.setItem('orfoni.lastModel', 'claude-opus-4-1');
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	const model = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
	expect(shown(model)).toBe('Opus');
	localStorage.setItem('orfoni.lastModel', 'claude-fable-5-1');
	transport.respond('listModels', { models: claudeModels });
	await vi.waitFor(() => expect(shown(model)).toBe('Fable 5.1'));
});

test('a new session starts with the model and effort you pick', async () => {
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	await fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'fable' } });
	await fireEvent.change(screen.getByRole('combobox', { name: 'Effort' }), { target: { value: 'xhigh' } });
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
	expect(transport.requests('startSession')).toMatchObject([{ projectDir: '/root/projects/alpha', model: 'fable', effort: 'xhigh', permissionMode: 'auto' }]);
});

test('once the hub lists the models Claude Code offers, the dialog offers them as its /model picker does, the older ones under More models, each starting the session on its own value', async () => {
	const { client, transport } = await connectedClient([]);
	transport.respond('listModels', { models: claudeModels });
	await new Promise((resolve) => setTimeout(resolve, 0));
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	const model = screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement;
	expect([...model.options].map((option) => option.textContent)).toEqual(['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5', 'Fable 5.1', 'Opus 4.8', 'Opus 4.7']);
	expect([...model.querySelectorAll('optgroup[label="More models"] option')].map((option) => option.textContent)).toEqual(['Fable 5.1', 'Opus 4.8', 'Opus 4.7']);
	await fireEvent.change(model, { target: { value: 'claude-opus-4-8' } });
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Start session' }));
	expect(transport.requests('startSession')).toMatchObject([{ projectDir: '/root/projects/alpha', model: 'claude-opus-4-8' }]);
});

test('the earlier conversations of the folder open from the dialog, which asks for a folder first and starts nothing', async () => {
	const { client, transport } = await connectedClient([]);
	const onearlier = vi.fn();
	render(NewSessionDialog, { client, open: true, onstarted: () => {}, onearlier });
	const earlier = screen.getByRole('button', { name: 'Continue an earlier conversation in this folder' });
	await fireEvent.click(earlier);
	expect(screen.getByRole('alert').textContent).toContain('Pick a folder');
	expect(onearlier).not.toHaveBeenCalled();

	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha/' } });
	await fireEvent.click(earlier);
	expect(onearlier).toHaveBeenCalledWith('/root/projects/alpha');
	expect(screen.getByRole('dialog', { hidden: true }).hasAttribute('open')).toBe(false);
	expect(transport.requests('startSession')).toEqual([]);
});

async function withFolders(paths: string[]) {
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	transport.respond('listProjectDirs', { dirs: paths.map((path, index) => ({ path, lastActive: index < 2 ? 300 - index : null })) });
	await new Promise((resolve) => setTimeout(resolve, 0));
	return { transport, field: screen.getByRole('combobox', { name: 'Folder' }) as HTMLInputElement };
}

const folders = () => within(document.getElementById(screen.getByRole('combobox', { name: 'Folder' }).getAttribute('aria-controls') ?? '') as HTMLElement);
const options = () => folders().queryAllByRole('option').map((option) => option.textContent);

// The browser's own list for an input drew as a window of its own over the dialog, at times see-through, in the Windows app.
test('the folder field lists the folders that hold what you type, and a click on one picks it', async () => {
	const { field } = await withFolders(['/root/code/orfoni', '/root/code/events', '/root/projects/haldian/hub']);
	expect(options()).toEqual([]);
	await fireEvent.input(field, { target: { value: 'EV' } });
	expect(field.getAttribute('aria-expanded')).toBe('true');
	expect(options()).toEqual(['/root/code/events']);
	await fireEvent.click(folders().getByRole('option', { name: '/root/code/events' }));
	expect(field.value).toBe('/root/code/events');
	expect(options()).toEqual([]);
	expect(document.activeElement).toBe(field);

	await fireEvent.click(field);
	expect(options()).toEqual(['/root/code/orfoni', '/root/code/events', '/root/projects/haldian/hub']);
	await fireEvent.blur(field);
	expect(options()).toEqual([]);
	await fireEvent.click(screen.getByRole('button', { name: 'Show folders' }));
	expect(options()).toHaveLength(3);
});

test('the arrow keys move through the folders, Enter picks one without starting the session, and Escape closes the list without the dialog', async () => {
	const { field, transport } = await withFolders(['/root/code/orfoni', '/root/code/events', '/root/projects/haldian/hub']);
	await fireEvent.keyDown(field, { key: 'ArrowUp' });
	const selected = () => folders().getAllByRole('option').find((option) => option.getAttribute('aria-selected') === 'true')?.textContent;
	expect(selected()).toBe('/root/projects/haldian/hub');
	await fireEvent.keyDown(field, { key: 'ArrowDown' });
	expect(selected()).toBe('/root/code/orfoni');
	await fireEvent.keyDown(field, { key: 'ArrowDown' });
	expect(field.getAttribute('aria-activedescendant')).toBe(folders().getByRole('option', { name: '/root/code/events' }).id);
	expect(await fireEvent.keyDown(field, { key: 'Enter' })).toBe(false);
	expect(field.value).toBe('/root/code/events');
	expect(options()).toEqual([]);
	expect(transport.requests('startSession')).toEqual([]);

	await fireEvent.input(field, { target: { value: '/root/code/' } });
	expect(options()).toEqual(['/root/code/orfoni', '/root/code/events']);
	expect(await fireEvent.keyDown(field, { key: 'Escape' })).toBe(false);
	expect(options()).toEqual([]);
	expect(await fireEvent.keyDown(field, { key: 'Escape' })).toBe(true);
	expect(screen.getByRole('dialog').hasAttribute('open')).toBe(true);
});

test('a folder typed in full, or one nothing matches, shows no list', async () => {
	const { field } = await withFolders(['/root/code/orfoni', '/root/code/events']);
	await fireEvent.input(field, { target: { value: '/root/code/orfoni' } });
	expect(options()).toEqual([]);
	await fireEvent.input(field, { target: { value: '/srv/elsewhere' } });
	expect(options()).toEqual([]);
	expect(field.getAttribute('aria-expanded')).toBe('false');
});

const later = () => screen.getByRole('checkbox', { name: 'Send the first message later' }) as HTMLInputElement;
const message = () => screen.getByLabelText('First message') as HTMLTextAreaElement;
const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start session' }));

test('a first message for later goes to the hub with its time, starts no turn, and the next one starts from the time of day used', async () => {
	const { client, transport } = await connectedClient([]);
	const onstarted = vi.fn();
	const { unmount } = render(NewSessionDialog, { client, open: true, onstarted });
	expect(screen.queryByLabelText('Send at')).toBeNull();
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.input(message(), { target: { value: 'Start on part two' } });
	await fireEvent.click(later());
	expect((screen.getByLabelText('Send at') as HTMLInputElement).value).toMatch(/T22:00$/);
	expect(screen.getByText(/^The session starts now and gets the message at that time/)).toBeTruthy();
	// A whole minute, which is what the field holds.
	const sendAt = Date.now() - (Date.now() % 60_000) + 3600_000;
	await fireEvent.input(screen.getByLabelText('Send at'), { target: { value: toField(sendAt) } });
	await start();
	const [request] = transport.requests('startSession');
	expect(request).toMatchObject({ projectDir: '/root/projects/alpha', title: 'Start on part two', scheduled: { text: 'Start on part two', sendAt } });
	expect(request!.prompt).toBeUndefined();
	transport.respond('startSession', { session: summary('s1', 'idle', { scheduled: [scheduledMessage({ sendAt })] }), needsTrust: false });
	await vi.waitFor(() => expect(onstarted).toHaveBeenCalled());
	expect(client.problem).toBeNull();
	expect(client.drafts.get(summary('s1').id).text).toBe('');
	unmount();

	render(NewSessionDialog, { client, open: true, onstarted });
	expect(later().checked).toBe(false);
	await fireEvent.click(later());
	expect((screen.getByLabelText('Send at') as HTMLInputElement).value.slice(-5)).toBe(toField(sendAt).slice(-5));
});

test('a first message for later needs its text and a time still to come, and starts no session without them', async () => {
	const { client, transport } = await connectedClient([]);
	render(NewSessionDialog, { client, open: true, onstarted: () => {} });
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.click(later());
	await start();
	expect(screen.getByRole('alert').textContent).toBe('Write the first message, which the session gets at that time.');
	await fireEvent.input(message(), { target: { value: 'Start on part two' } });
	await fireEvent.input(screen.getByLabelText('Send at'), { target: { value: '2020-01-01T22:00' } });
	await start();
	expect(screen.getByRole('alert').textContent).toBe('That time has passed. Pick a later one.');
	expect(transport.requests('startSession')).toEqual([]);
	// Without the checkbox the same message goes at once.
	await fireEvent.click(later());
	await start();
	const [request] = transport.requests('startSession');
	expect(request).toMatchObject({ prompt: 'Start on part two' });
	expect(request!.scheduled).toBeUndefined();
});

test('a hub that schedules no messages leaves the first message in the message box of the new session and the app says so', async () => {
	const { client, transport } = await connectedClient([]);
	const onstarted = vi.fn();
	render(NewSessionDialog, { client, open: true, onstarted });
	await fireEvent.input(screen.getByLabelText('Folder', { exact: true }), { target: { value: '/root/projects/alpha' } });
	await fireEvent.input(message(), { target: { value: 'Start on part two' } });
	await fireEvent.click(later());
	await start();
	const { scheduled, ...older } = summary('s1');
	transport.respond('startSession', { session: older, needsTrust: false });
	await vi.waitFor(() => expect(onstarted).toHaveBeenCalled());
	expect(client.drafts.get(summary('s1').id).text).toBe('Start on part two');
	expect(client.problem).toContain('cannot schedule messages, so your first message waits in the message box of the new session');
});
