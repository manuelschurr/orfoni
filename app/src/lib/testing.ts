import { ClaudeSessionId, ScheduledId, SessionId, type ClaudeModel, type OtherSession, type ScheduledMessage, type SessionStateKind, type SessionSummary } from '@orfoni/protocol';
import { FakeDeviceFiles } from './device-files';
import { FakeTransport } from './fake-transport';
import { HubClient } from './hub-client.svelte';

// Some of the models Claude Code 2.1.341 offered on 2026-12-10, as the hub lists them.
export const claudeModels: ClaudeModel[] = [
	{ value: 'opus', id: 'claude-opus-5-5', name: 'Opus 5.5', more: false },
	{ value: 'fable', id: 'claude-fable-5-2', name: 'Fable 5.2', more: false },
	{ value: 'sonnet', id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', more: false },
	{ value: 'haiku', id: 'claude-haiku-5-5', name: 'Haiku 5.5', more: false },
	{ value: 'claude-fable-5-1', id: 'claude-fable-5-1', name: 'Fable 5.1', more: true },
	{ value: 'claude-opus-4-8', id: 'claude-opus-4-8', name: 'Opus 4.8', more: true },
	{ value: 'claude-opus-4-7', id: 'claude-opus-4-7', name: 'Opus 4.7', more: true },
];

export function otherSession(pid: number, changes: Partial<OtherSession> = {}): OtherSession {
	return {
		pid,
		claudeSessionId: ClaudeSessionId.parse('dc5b988b-a782-4352-9056-0c133ae7370a'),
		projectDir: '/root/projects/swarm',
		name: 'swarm-73',
		status: 'idle',
		statusSince: 1000,
		startedAt: 500,
		tmux: 'swarm',
		background: false,
		...changes,
	};
}

export function summary(id: string, state: SessionStateKind = 'idle', changes: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id: SessionId.parse(id),
		projectDir: '/root/projects/alpha',
		title: null,
		firstPrompt: null,
		claudeSessionId: ClaudeSessionId.parse('11111111-1111-4111-8111-111111111111'),
		state,
		stateSince: Date.now(),
		lastActiveAt: null,
		summary: null,
		tasks: null,
		memory: null,
		shells: [],
		model: null,
		effort: null,
		taskList: null,
		activity: null,
		permissionMode: null,
		context: null,
		turnFrom: null,
		push: null,
		limit: null,
		apiError: null,
		modelSwitch: null,
		scheduled: [],
		...changes,
	};
}

export function scheduledMessage(changes: Partial<ScheduledMessage> = {}): ScheduledMessage {
	return { id: ScheduledId.parse('0b6c2e1a-1111-4222-8333-944455556666'), text: 'Start on part two', images: 0, documents: [], sendAt: Date.now() + 3600_000, problem: null, ...changes };
}

export async function connectedClient(sessions: SessionSummary[], others: OtherSession[] = [], device = new FakeDeviceFiles()): Promise<{ client: HubClient; transport: FakeTransport; device: FakeDeviceFiles }> {
	const transport = new FakeTransport();
	const client = new HubClient(transport, device);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	transport.status({ kind: 'connected' });
	transport.respond('listSessions', sessions);
	await settle();
	transport.respond('listOtherSessions', others);
	await settle();
	return { client, transport, device };
}

// The text assistive technology reads from an element, which leaves out what is hidden from it.
export function spoken(element: Element): string {
	const copy = element.cloneNode(true) as Element;
	for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
	return copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

// jsdom has no media queries, so a test says which queries match, and the function it gets back changes that and tells every list it handed out, like a window that is resized.
export function stubMedia(matches: (query: string) => boolean = () => false): (next: (query: string) => boolean) => void {
	let current = matches;
	const lists: EventTarget[] = [];
	window.matchMedia = (media: string) => {
		const list = new EventTarget() as MediaQueryList;
		// xterm listens the old way.
		Object.defineProperties(list, {
			media: { value: media },
			matches: { get: () => current(media) },
			addListener: { value: (listener: EventListener) => list.addEventListener('change', listener) },
			removeListener: { value: (listener: EventListener) => list.removeEventListener('change', listener) },
		});
		lists.push(list);
		return list;
	};
	return (next) => {
		current = next;
		for (const list of lists) list.dispatchEvent(new Event('change'));
	};
}

// jsdom has no modal dialogs, and the dialogs open themselves with showModal.
export function stubDialogs(): void {
	HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
		this.setAttribute('open', '');
	};
	HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
		this.removeAttribute('open');
		this.dispatchEvent(new Event('close'));
	};
	Object.defineProperty(HTMLDialogElement.prototype, 'open', {
		configurable: true,
		get(this: HTMLDialogElement) {
			return this.hasAttribute('open');
		},
	});
}
