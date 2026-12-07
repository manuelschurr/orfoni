import { ClaudeSessionId, SessionId, type OtherSession, type SessionStateKind, type SessionSummary } from '@orfoni/protocol';
import { FakeDeviceFiles } from './device-files';
import { FakeTransport } from './fake-transport';
import { HubClient } from './hub-client.svelte';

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
		...changes,
	};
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
