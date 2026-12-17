import type { SlashCommand } from '@orfoni/protocol';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { beforeEach, expect, test } from 'vitest';
import { toField } from '../send-time';
import { connectedClient, spoken, stubDialogs, summary } from '../testing';
import Composer from './Composer.svelte';

stubDialogs();

beforeEach(() => localStorage.clear());

function box(): HTMLTextAreaElement {
	return screen.getByRole('textbox', { name: 'Message' });
}

async function type(text: string, key: { key: string; shiftKey?: boolean } = { key: 'Enter' }): Promise<void> {
	await fireEvent.input(box(), { target: { value: text } });
	await fireEvent.keyDown(box(), key);
}

test('a message typed while the session waits for an approval stays in the box, with the reason under it', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'needs_approval')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await type('please also add a test');
	expect(await screen.findByText(/waits for an answer/)).toBeTruthy();
	expect(box().value).toBe('please also add a test');
	expect(transport.requests('send')).toEqual([]);
});

test('Enter sends and empties the box, Shift+Enter does not send', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await type('first line', { key: 'Enter', shiftKey: true });
	expect(transport.requests('send')).toEqual([]);
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: 'first line' }]);
	transport.respond('send', {});
	await waitFor(() => expect(box().value).toBe(''));
});

test('on a touch screen, Enter adds a line and Send sends, and the hint under the box says so', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id, touch: true });
	expect(screen.getByText(/^Enter adds a line, Send sends,/)).toBeTruthy();
	await fireEvent.input(box(), { target: { value: 'first line' } });
	// An Enter the composer leaves alone is one the browser turns into a new line.
	expect(await fireEvent.keyDown(box(), { key: 'Enter' })).toBe(true);
	expect(transport.requests('send')).toEqual([]);

	await fireEvent.input(box(), { target: { value: 'first line\nsecond line' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: 'first line\nsecond line' }]);
	transport.respond('send', {});
	await waitFor(() => expect(box().value).toBe(''));
});

test('without a touch screen the hint says Enter sends', async () => {
	const { client } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	expect(screen.getByText('Enter sends, Shift+Enter adds a line, and a message that starts with ! runs in the shell.')).toBeTruthy();
});

test('an opened session takes typing in its message box at once, but on a touch screen the box waits for a tap, so the keyboard stays closed', async () => {
	const { client } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await waitFor(() => expect(document.activeElement).toBe(box()));
	cleanup();

	render(Composer, { client, sessionId: summary('a1').id, touch: true });
	await tick();
	await tick();
	expect(document.activeElement).not.toBe(box());
});

test('a message the hub could not deliver stays in the box, with the reason under it', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await type('hello');
	transport.fail('send', 'not_delivered', 'Claude Code did not confirm the message within 5 s');
	expect(await screen.findByText(/did not confirm/)).toBeTruthy();
	expect(box().value).toBe('hello');
});

test('what the box of a session holds is back when the session opens again, each session keeps its own, and the text outlasts the app', async () => {
	const { client } = await connectedClient([summary('a1'), summary('a2')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.input(box(), { target: { value: 'half a thought' } });
	cleanup();
	render(Composer, { client, sessionId: summary('a2').id });
	expect(box().value).toBe('');
	await fireEvent.input(box(), { target: { value: 'another one' } });
	cleanup();
	render(Composer, { client, sessionId: summary('a1').id });
	expect(box().value).toBe('half a thought');
	cleanup();

	const restarted = await connectedClient([summary('a1'), summary('a2')]);
	render(Composer, { client: restarted.client, sessionId: summary('a2').id });
	expect(box().value).toBe('another one');
});

test('a sent message and a deleted one are not back when the session opens again', async () => {
	const { client, transport } = await connectedClient([summary('a1'), summary('a2')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await type('hello');
	transport.respond('send', {});
	await waitFor(() => expect(box().value).toBe(''));
	cleanup();
	render(Composer, { client, sessionId: summary('a1').id });
	expect(box().value).toBe('');
	cleanup();

	render(Composer, { client, sessionId: summary('a2').id });
	await fireEvent.input(box(), { target: { value: 'never mind' } });
	await fireEvent.input(box(), { target: { value: '' } });
	cleanup();
	const restarted = await connectedClient([summary('a2')]);
	render(Composer, { client: restarted.client, sessionId: summary('a2').id });
	expect(box().value).toBe('');
});

test('a message that finishes sending after its session was left and opened again empties the box, and what was typed meanwhile stays', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await type('hello');
	cleanup();
	render(Composer, { client, sessionId: summary('a1').id });
	expect(box().value).toBe('hello');
	transport.respond('send', {});
	await waitFor(() => expect(box().value).toBe(''));

	await type('and then');
	cleanup();
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.input(box(), { target: { value: 'and then this' } });
	transport.respond('send', {});
	await tick();
	expect(box().value).toBe('and then this');
});

const command = (name: string, description: string, aliases: string[] = [], argumentHint = ''): SlashCommand => ({ name, description, argumentHint, aliases });
const commands: SlashCommand[] = [
	command('add-dir', 'Add a new working directory', [], '<path>'),
	command('claude-api', 'Reference for the Claude API and the Anthropic SDKs'),
	command('claude-vps:vps-dev-server', 'Manage VPS dev servers for a worktree branch', ['vps-dev-server']),
	command('clear', 'Clear conversation history and free up context', ['reset', 'new']),
	command('code-review', 'Review the current diff for correctness bugs'),
	command('compact', 'Clear conversation history but keep a summary in context', [], '<optional custom summarization instructions>'),
	command('config', 'Open config panel', ['settings']),
	command('context', 'Visualize current context usage as a colored grid'),
	command('cost', 'Show the total cost and duration of the current session'),
	command('pstack:poteto-mode', "poteto's agent style for concise, detailed responses", ['poteto-mode']),
	command('pstack:poteto-help', 'Explain what poteto-mode does', ['poteto-help']),
	command('review', 'Review a pull request'),
	command('security-review', 'Complete a security review of the pending changes'),
];

function listbox(): HTMLElement | null {
	return screen.queryByRole('listbox', { name: 'Commands' });
}

function suggested(): string[] {
	return screen.queryAllByRole('option').map((option) => spoken(option).split(' ')[0] ?? '');
}

function highlighted(): string {
	const option = screen.getAllByRole('option').find((candidate) => candidate.getAttribute('aria-selected') === 'true');
	if (!option) throw new Error('no option is highlighted');
	expect(box().getAttribute('aria-activedescendant')).toBe(option.id);
	return spoken(option).split(' ')[0] ?? '';
}

async function typed(text: string): Promise<void> {
	box().focus();
	await fireEvent.input(box(), { target: { value: text } });
}

async function withCommands(sessions = [summary('a1')], touch = false) {
	const connected = await connectedClient(sessions);
	render(Composer, { client: connected.client, sessionId: sessions[0]!.id, touch });
	await typed('/');
	connected.transport.respond('listCommands', { commands });
	await screen.findByRole('listbox', { name: 'Commands' });
	return connected;
}

test('a message that starts with / lists the commands of the session folder, name or alias prefix first, then substring, at most 8', async () => {
	const { transport } = await withCommands();
	expect(transport.requests('listCommands')).toMatchObject([{ projectDir: '/root/projects/alpha' }]);
	expect(suggested()).toHaveLength(8);

	await typed('/cl');
	expect(suggested()).toEqual(['/clear', '/claude-api', '/claude-vps:vps-dev-server']);
	expect(spoken(screen.getAllByRole('option')[0]!)).toBe('/clear Clear conversation history and free up context');
	expect(box().getAttribute('aria-controls')).toBe(listbox()?.id);

	await typed('/re');
	expect(suggested()).toEqual(['/review', '/clear', '/code-review', '/security-review']);
	await typed('/poteto');
	expect(suggested()).toEqual(['/pstack:poteto-help', '/pstack:poteto-mode']);
	await typed('/COMP');
	expect(suggested()).toEqual(['/compact']);
	expect(spoken(screen.getByRole('option'))).toBe('/compact <optional custom summarization instructions> Clear conversation history but keep a summary in context');
	expect(transport.requests('listCommands')).toHaveLength(1);
});

test('arrow keys move the highlight, and Tab takes the highlighted command without leaving the box or sending', async () => {
	const { transport } = await withCommands();
	await typed('/cl');
	expect(highlighted()).toBe('/clear');
	await fireEvent.keyDown(box(), { key: 'ArrowDown' });
	expect(highlighted()).toBe('/claude-api');
	await fireEvent.keyDown(box(), { key: 'ArrowUp' });
	await fireEvent.keyDown(box(), { key: 'ArrowUp' });
	expect(highlighted()).toBe('/claude-vps:vps-dev-server');

	expect(await fireEvent.keyDown(box(), { key: 'Tab' })).toBe(false);
	expect(box().value).toBe('/claude-vps:vps-dev-server ');
	expect(listbox()).toBeNull();
	expect(box().hasAttribute('aria-activedescendant')).toBe(false);
	expect(transport.requests('send')).toEqual([]);
});

test('Enter takes the highlighted command instead of sending, and the next Enter sends it', async () => {
	const { transport } = await withCommands();
	await typed('/clea');
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(box().value).toBe('/clear ');
	expect(transport.requests('send')).toEqual([]);
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: '/clear ' }]);
});

test('on a touch screen, Enter adds a line even while a command is highlighted, and a tap takes the command', async () => {
	const { transport } = await withCommands([summary('a1')], true);
	await typed('/clea');
	expect(await fireEvent.keyDown(box(), { key: 'Enter' })).toBe(true);
	expect(box().value).toBe('/clea');
	await fireEvent.click(screen.getByRole('option'));
	expect(box().value).toBe('/clear ');
	expect(transport.requests('send')).toEqual([]);
});

// Claude Code runs a fully typed command on the first Enter, so the suggestion of the same command must not ask for a second one.
test('Enter sends a command typed in full, by its name or its alias, as typed', async () => {
	const { transport } = await withCommands();
	await typed('/clear');
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: '/clear' }]);
	transport.respond('send', {});
	await typed('/poteto-mode');
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(transport.requests('send').at(-1)).toMatchObject({ text: '/poteto-mode' });
});

test('Enter sends a command typed in full as typed while a longer command is highlighted, as /new is while /new-project ranks first', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await typed('/');
	transport.respond('listCommands', { commands: [...commands, command('new-project', 'Start a project from a template')] });
	await screen.findByRole('listbox', { name: 'Commands' });
	await typed('/new');
	expect(screen.getAllByRole('option')[0]!.textContent).toContain('/new-project');
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: '/new' }]);
});

test('a command found by its alias is taken by its name', async () => {
	await withCommands();
	await typed('/poteto-m');
	await fireEvent.keyDown(box(), { key: 'Enter' });
	expect(box().value).toBe('/pstack:poteto-mode ');
});

test('Escape closes the suggestions until the text changes', async () => {
	await withCommands();
	await typed('/co');
	await fireEvent.keyDown(box(), { key: 'Escape' });
	expect(listbox()).toBeNull();
	expect(box().value).toBe('/co');
	await typed('/con');
	expect(suggested()).toEqual(['/config', '/context']);
});

test('a click takes a command and keeps the cursor in the box', async () => {
	await withCommands();
	await typed('/co');
	const compact = screen.getByRole('option', { name: /^\/compact/ });
	expect(await fireEvent.mouseDown(compact)).toBe(false);
	await fireEvent.click(compact);
	expect(box().value).toBe('/compact ');
	expect(document.activeElement).toBe(box());
	expect(listbox()).toBeNull();
});

test('the suggestions hide while the box does not have the focus, and come back with it', async () => {
	await withCommands();
	await typed('/cl');
	box().blur();
	await tick();
	expect(listbox()).toBeNull();
	box().focus();
	await tick();
	expect(suggested()).toEqual(['/clear', '/claude-api', '/claude-vps:vps-dev-server']);
});

test('text with a space, or a path that names no command, gets no suggestions', async () => {
	await withCommands();
	await typed('/root/projects/swarm is the folder to look at');
	expect(listbox()).toBeNull();
	await typed('/root/projects/swarm');
	expect(listbox()).toBeNull();
	await typed('/review ');
	expect(listbox()).toBeNull();
	await typed('please /review this');
	expect(listbox()).toBeNull();
});

test('nothing shows while the commands load or after the listing fails, and a failed folder is not asked again', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await typed('/cl');
	expect(transport.requests('listCommands')).toMatchObject([{ projectDir: '/root/projects/alpha' }]);
	expect(listbox()).toBeNull();
	transport.fail('listCommands', 'internal', 'listing the commands took longer than 20 s');
	await new Promise((resolve) => setTimeout(resolve, 0));
	await typed('/cle');
	expect(listbox()).toBeNull();
	expect(screen.queryByRole('alert')).toBeNull();
	expect(transport.requests('listCommands')).toHaveLength(1);
});

test('the commands load once per folder for each connection to the hub', async () => {
	const sessions = [summary('a1'), summary('a2'), summary('b1', 'idle', { projectDir: '/root/code/beta' })];
	const { client, transport } = await withCommands(sessions);
	cleanup();
	render(Composer, { client, sessionId: sessions[1]!.id });
	await typed('/cl');
	expect(suggested()).toEqual(['/clear', '/claude-api', '/claude-vps:vps-dev-server']);
	expect(transport.requests('listCommands')).toHaveLength(1);

	cleanup();
	render(Composer, { client, sessionId: sessions[2]!.id });
	await typed('/cl');
	expect(transport.requests('listCommands').map((request) => request.projectDir)).toEqual(['/root/projects/alpha', '/root/code/beta']);
	expect(listbox()).toBeNull();

	transport.status({ kind: 'reconnecting', attempt: 1, error: 'socket closed' });
	transport.status({ kind: 'connected' });
	await typed('/cle');
	expect(transport.requests('listCommands').map((request) => request.projectDir)).toEqual(['/root/projects/alpha', '/root/code/beta', '/root/code/beta']);
});

const image = (name: string, content = name, type = 'image/png') => new File([content], name, { type });
const base64 = (content: string) => Buffer.from(content).toString('base64');
const shown = () => screen.queryAllByRole('img').map((img) => img.getAttribute('alt'));

test('a pasted image shows above the message and goes with it, and both empty once it is sent', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [image('shot.png', 'png bytes')], types: ['Files'] } });
	expect(await screen.findByRole('img', { name: 'shot.png' })).toBeTruthy();
	await type('What is wrong here?');
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: 'What is wrong here?', images: [{ type: 'image/png', data: base64('png bytes') }] }]);
	transport.respond('send', {});
	await waitFor(() => expect(box().value).toBe(''));
	expect(shown()).toEqual([]);
});

test('text pasted without an image goes into the box as usual', async () => {
	const { client } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	expect(await fireEvent.paste(box(), { clipboardData: { files: [], types: ['text/plain'] } })).toBe(true);
	expect(shown()).toEqual([]);
});

test('images go without text, dropped or picked, and a removed one stays behind', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.drop(box(), { dataTransfer: { files: [image('first.png'), image('second.jpg', 'jpeg bytes', 'image/jpeg')], types: ['Files'] } });
	await fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [image('third.webp', 'webp bytes', 'image/webp')] } });
	await screen.findByRole('img', { name: 'third.webp' });
	expect(shown()).toEqual(['first.png', 'second.jpg', 'third.webp']);
	await fireEvent.click(screen.getByRole('button', { name: 'Remove first.png' }));
	expect(shown()).toEqual(['second.jpg', 'third.webp']);
	await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	expect(transport.requests('send')).toMatchObject([{ text: '', images: [{ type: 'image/jpeg', data: base64('jpeg bytes') }, { type: 'image/webp', data: base64('webp bytes') }] }]);
});

test('an image over 10 MB and a sixth image stay out, with the reason under the box', async () => {
	const { client } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' })], types: ['Files'] } });
	expect((await screen.findByRole('alert')).textContent).toBe('An image can be at most 10 MB, which huge.png is not.');
	await fireEvent.paste(box(), { clipboardData: { files: ['1', '2', '3', '4', '5', '6'].map((n) => image(`${n}.png`)), types: ['Files'] } });
	await screen.findByRole('img', { name: '5.png' });
	expect(shown()).toEqual(['1.png', '2.png', '3.png', '4.png', '5.png']);
	expect(screen.getByRole('alert').textContent).toBe('A message takes at most 5 images, so 6.png stays out.');
});

const pdf = (name: string, content = name) => new File([content], name, { type: 'application/pdf' });
const documents = () => screen.queryAllByRole('listitem').flatMap((item) => (item.querySelector('img') ? [] : [item.querySelector('[title]')?.getAttribute('title')]));
const kinds = () => screen.queryAllByRole('listitem').flatMap((item) => (item.querySelector('img') ? [] : [item.querySelector('.document-kind')?.textContent]));

test('a file of any kind shows by its name and extension next to the images and goes with its name, picked, dropped or pasted', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [pdf('Q3 report.pdf', '%PDF q3')] } });
	await fireEvent.drop(box(), { dataTransfer: { files: [image('shot.png', 'png bytes'), pdf('notes.pdf', '%PDF notes')], types: ['Files'] } });
	// Windows often gives a .md file no type at all, and an SVG is an image Claude Code does not attach, so both go as files.
	await fireEvent.paste(box(), { clipboardData: { files: [new File(['# Plan'], 'plan.md'), image('drawing.svg', '<svg/>', 'image/svg+xml'), new File(['x'], 'Makefile')], types: ['Files'] } });
	await screen.findByTitle('Makefile');
	expect(documents()).toEqual(['Q3 report.pdf', 'notes.pdf', 'plan.md', 'drawing.svg', 'Makefile']);
	expect(kinds()).toEqual(['PDF', 'PDF', 'MD', 'SVG', 'File']);
	expect(screen.queryByRole('alert')).toBeNull();
	for (const name of ['notes.pdf', 'drawing.svg', 'Makefile']) await fireEvent.click(screen.getByRole('button', { name: `Remove ${name}` }));
	expect(documents()).toEqual(['Q3 report.pdf', 'plan.md']);
	await type('Compare these');
	expect(transport.requests('send')).toMatchObject([{ sessionId: 'a1', text: 'Compare these', images: [{ type: 'image/png', data: base64('png bytes') }] }]);
	expect(transport.requests('send')[0]!.documents).toEqual([
		{ name: 'Q3 report.pdf', data: base64('%PDF q3') },
		{ name: 'plan.md', data: base64('# Plan') },
	]);
	transport.respond('send', {});
	await waitFor(() => expect(documents()).toEqual([]));
	expect(shown()).toEqual([]);
});

test('a file goes without text, one over 20 MB and a sixth stay out with the reason, and images keep their own count', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'scan.pdf', { type: 'application/pdf' })], types: ['Files'] } });
	expect((await screen.findByRole('alert')).textContent).toBe('A file can be at most 20 MB, which scan.pdf is not.');
	await fireEvent.paste(box(), { clipboardData: { files: [...['1', '2', '3', '4', '5', '6'].map((n) => pdf(`${n}.pdf`)), ...['1', '2', '3', '4', '5'].map((n) => image(`${n}.png`))], types: ['Files'] } });
	await screen.findByRole('img', { name: '5.png' });
	expect(documents()).toEqual(['1.pdf', '2.pdf', '3.pdf', '4.pdf', '5.pdf']);
	expect(shown()).toEqual(['1.png', '2.png', '3.png', '4.png', '5.png']);
	expect(screen.getByRole('alert').textContent).toBe('A message takes at most 5 files besides images, so 6.pdf stays out.');
	await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	expect(transport.requests('send')).toMatchObject([{ text: '' }]);
	expect(transport.requests('send')[0]!.documents).toHaveLength(5);
});

test('a message the hub could not deliver keeps its images', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [image('shot.png')], types: ['Files'] } });
	await screen.findByRole('img', { name: 'shot.png' });
	await type('and now?');
	transport.fail('send', 'not_delivered', 'Claude Code did not confirm the message within 5 s');
	expect(await screen.findByText(/did not confirm/)).toBeTruthy();
	expect(shown()).toEqual(['shot.png']);
});

test('attachments are back when the session opens again, until the app closes', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [image('shot.png', 'png bytes')], types: ['Files'] } });
	await screen.findByRole('img', { name: 'shot.png' });
	cleanup();
	render(Composer, { client, sessionId: summary('a1').id });
	expect(shown()).toEqual(['shot.png']);
	await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
	expect(transport.requests('send')).toMatchObject([{ images: [{ type: 'image/png', data: base64('png bytes') }] }]);
	cleanup();

	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.paste(box(), { clipboardData: { files: [image('later.png')], types: ['Files'] } });
	await screen.findByRole('img', { name: 'later.png' });
	cleanup();
	const restarted = await connectedClient([summary('a1')]);
	render(Composer, { client: restarted.client, sessionId: summary('a1').id });
	expect(shown()).toEqual([]);
});

const later = () => screen.getByRole('button', { name: 'Send later' }) as HTMLButtonElement;
const timeField = () => screen.getByLabelText('Send at') as HTMLInputElement;
// A whole minute, which is what the field holds.
const inAnHour = () => Date.now() - (Date.now() % 60_000) + 3600_000;

test('Send later schedules the text and the attachments and empties the box, and the next time starts from the time of day used', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.input(box(), { target: { value: 'Start on part two' } });
	await fireEvent.paste(box(), { clipboardData: { files: [image('plan.png'), pdf('report.pdf')], types: ['Files'] } });
	await screen.findByText('report.pdf');
	await fireEvent.click(later());
	expect(timeField().value).toMatch(/T22:00$/);
	const sendAt = inAnHour();
	await fireEvent.input(timeField(), { target: { value: toField(sendAt) } });
	await fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
	expect(transport.requests('scheduleMessage')).toMatchObject([
		{ sessionId: 'a1', text: 'Start on part two', sendAt, images: [{ type: 'image/png', data: btoa('plan.png') }], documents: [{ name: 'report.pdf', data: btoa('report.pdf') }] },
	]);
	expect(transport.requests('send')).toEqual([]);
	transport.respond('scheduleMessage', {});
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(box().value).toBe('');
	expect(screen.queryByText('report.pdf')).toBeNull();
	await waitFor(() => expect(document.activeElement).toBe(box()));

	await fireEvent.input(box(), { target: { value: 'and part three' } });
	await fireEvent.click(later());
	expect(timeField().value.slice(-5)).toBe(toField(sendAt).slice(-5));
});

test('with an empty box, Send later asks for the message too and starts from Continue, so a stopped session goes on later', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'offline')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.click(later());
	const dialog = within(screen.getByRole('dialog', { name: 'Send later' }));
	const message = dialog.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
	expect(message.value).toBe('Continue');
	expect(dialog.getByText(/starts the stopped session again/)).toBeTruthy();
	const sendAt = inAnHour();
	await fireEvent.input(timeField(), { target: { value: toField(sendAt) } });
	await fireEvent.input(message, { target: { value: ' ' } });
	await fireEvent.click(dialog.getByRole('button', { name: 'Schedule' }));
	expect(dialog.getByRole('alert').textContent).toBe('Write the message to send.');
	await fireEvent.input(message, { target: { value: 'Continue with area 6' } });
	await fireEvent.click(dialog.getByRole('button', { name: 'Schedule' }));
	expect(transport.requests('scheduleMessage')).toMatchObject([{ sessionId: 'a1', text: 'Continue with area 6', images: [], documents: [], sendAt }]);
	transport.respond('scheduleMessage', {});
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(box().value).toBe('');
});

test('a message can be scheduled while the session waits for an answer', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'needs_approval')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.input(box(), { target: { value: 'and then this' } });
	await fireEvent.click(later());
	await fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
	expect(transport.requests('scheduleMessage')).toMatchObject([{ text: 'and then this' }]);
});

test('a time that has passed is refused in the dialog, and what the hub refuses stays in the box with the reason in the dialog', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(Composer, { client, sessionId: summary('a1').id });
	await fireEvent.input(box(), { target: { value: 'Start on part two' } });
	await fireEvent.click(later());
	const suggested = timeField().value;
	await fireEvent.input(timeField(), { target: { value: '2020-01-01T22:00' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
	expect(screen.getByRole('alert').textContent).toBe('That time has passed. Pick a later one.');
	expect(transport.requests('scheduleMessage')).toEqual([]);

	await fireEvent.input(timeField(), { target: { value: suggested } });
	await fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
	transport.fail('scheduleMessage', 'bad_message', 'Invalid discriminator value');
	expect(await screen.findByText('The hub on the VPS is older than this app and cannot schedule messages. Run hub/scripts/install.sh there to update it.')).toBeTruthy();
	expect(box().value).toBe('Start on part two');
	await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(box().value).toBe('Start on part two');
});
