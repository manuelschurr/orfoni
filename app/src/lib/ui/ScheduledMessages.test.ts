import { ScheduledId, type ScheduledMessage, type SessionStateKind } from '@orfoni/protocol';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { beforeEach, expect, test } from 'vitest';
import { toField } from '../send-time';
import { connectedClient, scheduledMessage, stubDialogs, summary } from '../testing';
import ScheduledMessages from './ScheduledMessages.svelte';

stubDialogs();

beforeEach(() => localStorage.clear());

const HOUR = 3600_000;
const second = ScheduledId.parse('7dc09cb7-52a0-432d-96d1-96f2f3904ec0');

async function shown(scheduled: ScheduledMessage[], state: SessionStateKind = 'idle') {
	const session = summary('a1', state, { scheduled });
	const { client, transport } = await connectedClient([session]);
	const { rerender } = render(ScheduledMessages, { client, session });
	return { transport, update: (next: ScheduledMessage[]) => rerender({ client, session: { ...session, scheduled: next } }) };
}

const items = () => screen.queryAllByRole('listitem');
const press = (item: HTMLElement | undefined, name: string) => fireEvent.click(within(item!).getByRole('button', { name }));
const timeField = () => screen.getByLabelText('Send at') as HTMLInputElement;
const messageField = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;

test('a session without scheduled messages shows none, and one with some shows each with when it goes, its text and its files', async () => {
	const { update } = await shown([]);
	expect(screen.queryByRole('region', { name: 'Scheduled messages' })).toBeNull();
	await update([scheduledMessage({ images: 1, documents: ['notes.md'] }), scheduledMessage({ id: second, text: 'Then part three', problem: 'Claude Code did not start within 60 s' })]);
	expect(items()).toHaveLength(2);
	expect(within(items()[0]!).getByText(/^Sends (at )?.*\d\d:\d\d$/)).toBeTruthy();
	expect(within(items()[0]!).getByText('Start on part two')).toBeTruthy();
	expect(within(items()[0]!).getByText('1 image, notes.md')).toBeTruthy();
	expect(within(items()[1]!).getByText('Not sent: Claude Code did not start within 60 s')).toBeTruthy();
});

test('Send now asks the hub to send the message at this moment, and one whose time has come offers no Send now', async () => {
	const before = Date.now();
	const { transport, update } = await shown([scheduledMessage()]);
	await press(items()[0], 'Send now');
	const [request] = transport.requests('changeScheduled');
	expect(request).toMatchObject({ sessionId: 'a1', scheduledId: scheduledMessage().id });
	expect(request!.sendAt).toBeGreaterThanOrEqual(before);
	expect(request!.sendAt).toBeLessThanOrEqual(Date.now());
	expect(request!.text).toBeUndefined();
	transport.respond('changeScheduled', {});
	await update([scheduledMessage({ sendAt: before })]);
	expect(within(items()[0]!).getByText('Sending')).toBeTruthy();
	expect(within(items()[0]!).queryByRole('button', { name: 'Send now' })).toBeNull();
});

test('a message whose time came while the session waits for an answer says so', async () => {
	await shown([scheduledMessage({ sendAt: Date.now() - HOUR })], 'needs_approval');
	expect(screen.getByText('Waits for your answer to the request above')).toBeTruthy();
});

test('Delete takes the message off the schedule, and a refusal of the hub shows at the message', async () => {
	const { transport } = await shown([scheduledMessage(), scheduledMessage({ id: second, text: 'Then part three' })]);
	await press(items()[1], 'Delete');
	expect(transport.requests('cancelScheduled')).toMatchObject([{ sessionId: 'a1', scheduledId: second }]);
	transport.fail('cancelScheduled', 'not_ready', 'orfoni is sending this message right now.');
	expect((await within(items()[1]!).findByRole('alert')).textContent).toBe('orfoni is sending this message right now.');
	expect(within(items()[0]!).queryByRole('alert')).toBeNull();
});

test('Edit changes the text and the time, keeps both in the dialog when the hub refuses, and closes once it has them', async () => {
	const message = scheduledMessage({ sendAt: Date.now() - (Date.now() % 60_000) + HOUR });
	const { transport } = await shown([message]);
	await press(items()[0], 'Edit');
	const dialog = screen.getByRole('dialog', { name: 'Edit scheduled message' });
	expect(messageField().value).toBe('Start on part two');
	expect(timeField().value).toBe(toField(message.sendAt));

	const later = message.sendAt + 2 * HOUR;
	await fireEvent.input(messageField(), { target: { value: 'Start on part three' } });
	await fireEvent.input(timeField(), { target: { value: toField(later) } });
	await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
	expect(transport.requests('changeScheduled')).toMatchObject([{ sessionId: 'a1', scheduledId: message.id, text: 'Start on part three', sendAt: later }]);
	transport.fail('changeScheduled', 'not_found', 'This message is no longer scheduled.');
	expect((await within(dialog).findByRole('alert')).textContent).toBe('This message is no longer scheduled.');
	expect(messageField().value).toBe('Start on part three');

	await fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
	transport.respond('changeScheduled', {});
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('the dialog keeps your changes while the message leaves the schedule behind it', async () => {
	const { update } = await shown([scheduledMessage()]);
	await press(items()[0], 'Edit');
	await fireEvent.input(messageField(), { target: { value: 'half a change' } });
	await update([]);
	expect(messageField().value).toBe('half a change');
});

test('a message cannot lose its text unless it carries a file, and one that was not sent suggests the next usual time', async () => {
	const { transport, update } = await shown([scheduledMessage({ sendAt: Date.now() - HOUR, problem: 'Claude Code did not start within 60 s' })]);
	await press(items()[0], 'Edit');
	expect(timeField().value).toMatch(/T22:00$/);
	await fireEvent.input(messageField(), { target: { value: '  ' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
	expect(screen.getByRole('alert').textContent).toBe('Write the message to send.');
	expect(transport.requests('changeScheduled')).toEqual([]);
	await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(screen.queryByRole('dialog')).toBeNull();

	await update([scheduledMessage({ images: 1 })]);
	await press(items()[0], 'Edit');
	await fireEvent.input(messageField(), { target: { value: '' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
	expect(transport.requests('changeScheduled')).toMatchObject([{ text: '' }]);
});
