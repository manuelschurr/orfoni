import {
	Effort,
	FileChunk,
	FolderListing,
	HubStatus,
	ChatItem,
	ChatList,
	ClaudeModel,
	MemoryReport,
	OtherSession,
	PastConversation,
	PermissionMode,
	PlanAutomation,
	ProjectDir,
	SlashCommand,
	SessionSummary,
	parseHubMessage,
	type ClientRequest,
	type Decision,
	type ErrorCode,
	type FileRef,
	type HubMessage,
	type MessageDocument,
	type MessageImage,
	type RequestId,
	type RequestOutcome,
	type ScheduledId,
	type SessionId,
	type SessionRef,
} from '@orfoni/protocol';
import { z } from 'zod';
import type { DeviceFiles } from './device-files';
import { Drafts } from './drafts.svelte';
import { FileTransfers } from './files.svelte';
import type { ConnectionStatus, HubTransport } from './transport';

type Method = ClientRequest['method'];
export type Params<M extends Method> = Omit<Extract<ClientRequest, { method: M }>, 'id' | 'method'>;

const done = z.object({});
const started = z.object({ session: SessionSummary, needsTrust: z.boolean(), memoryWarning: HubStatus.shape.memory.optional() });
const results = {
	listSessions: z.array(SessionSummary),
	startSession: started,
	openSession: z.object({ session: SessionSummary, chat: ChatList }),
	send: done,
	scheduleMessage: done,
	changeScheduled: done,
	cancelScheduled: done,
	decide: z.object({ outcome: z.enum(['allowed', 'denied', 'answered', 'approved', 'rejected']) }),
	interrupt: done,
	stopSession: done,
	openShell: z.object({ target: z.string() }),
	listProjectDirs: z.object({ dirs: z.array(ProjectDir) }),
	removeSession: done,
	markUnread: done,
	hubStatus: HubStatus,
	memoryReport: MemoryReport,
	relaunchSession: z.object({ session: SessionSummary }),
	forkSession: started,
	renameSession: z.object({ session: SessionSummary }),
	listCommands: z.object({ commands: z.array(SlashCommand) }),
	listModels: z.object({ models: z.array(ClaudeModel) }),
	listOtherSessions: z.array(OtherSession),
	openOtherSession: z.object({ session: OtherSession, chat: ChatList }),
	portSession: z.object({ session: SessionSummary, needsTrust: z.boolean() }),
	listPastConversations: z.object({ conversations: z.array(PastConversation) }),
	continueConversation: started,
	watchReleases: done,
	announceRelease: z.object({ told: z.number() }),
	setPlanSettings: PlanAutomation,
	listFolder: FolderListing,
	readFile: FileChunk,
} satisfies { [M in Method]: z.ZodType };
export type Result<M extends Method> = z.infer<(typeof results)[M]>;

export class HubRequestError extends Error {
	constructor(
		readonly code: ErrorCode | 'disconnected' | 'bad_answer',
		message: string,
	) {
		super(message);
		this.name = 'HubRequestError';
	}
}

// Why the hub did not schedule a message, or change one. A hub from before scheduled messages refuses the request as a message it does not know.
export function scheduleFailure(error: unknown): string {
	if (error instanceof HubRequestError && error.code === 'bad_message') return 'The hub on the VPS is older than this app and cannot schedule messages. Run hub/scripts/install.sh there to update it.';
	return (error as Error).message;
}

export interface Project {
	dir: string;
	sessions: SessionSummary[];
	others: OtherSession[];
}

// When a message last passed between you and Claude. A hub before 0.3.23 reports only when the state last changed, which its restart sets for every session.
export function lastActive(session: SessionSummary): number {
	return session.lastActiveAt ?? session.stateSince;
}

// How long after a message last passed an idle or ended session stays in view, before the list folds it under its folder's older sessions.
export const RECENT_MS = 48 * 3600_000;

// A session that works, waits on you, has an unread reply, failed, or has a message scheduled stays in view however long ago a message passed.
export function isRecent(session: SessionSummary, now: number): boolean {
	return (session.state !== 'idle' && session.state !== 'offline') || session.scheduled.length > 0 || now - lastActive(session) < RECENT_MS;
}

// Only orfoni's own sessions place a folder, so folders that hold nothing but sessions outside orfoni come last.
export function groupProjects(sessions: Iterable<SessionSummary>, others: Iterable<OtherSession>): Project[] {
	const groups = new Map<string, Project>();
	const group = (dir: string): Project => {
		let project = groups.get(dir);
		if (!project) groups.set(dir, (project = { dir, sessions: [], others: [] }));
		return project;
	};
	for (const session of sessions) group(session.projectDir).sessions.push(session);
	for (const other of others) group(other.projectDir).others.push(other);
	const newest = (project: Project) => (project.sessions[0] ? lastActive(project.sessions[0]) : 0);
	const newestOther = (project: Project) => project.others[0]?.statusSince ?? 0;
	return [...groups.values()]
		.map((project) => ({
			...project,
			sessions: project.sessions.toSorted((a, b) => lastActive(b) - lastActive(a)),
			others: project.others.toSorted((a, b) => b.statusSince - a.statusSince),
		}))
		.sort((a, b) => newest(b) - newest(a) || newestOther(b) - newestOther(a) || a.dir.localeCompare(b.dir));
}

export function itemKey(item: ChatItem): string {
	switch (item.kind) {
		case 'user':
		case 'assistant':
		case 'notice':
		case 'peer':
		case 'aside':
			return `${item.kind}:${item.id}`;
		case 'tool':
			return `tool:${item.toolUseId}`;
		case 'approval':
		case 'question':
		case 'plan':
			return `request:${item.requestId}`;
	}
}

// The hub's join of transcript and live items can list one tool call twice, and a keyed list cannot show the same key twice.
function collapse(chat: ChatItem[]): ChatItem[] {
	const positions = new Map<string, number>();
	const result: ChatItem[] = [];
	for (const item of chat) {
		const key = itemKey(item);
		const at = positions.get(key);
		if (at === undefined) positions.set(key, result.push(item) - 1);
		else result[at] = item;
	}
	return result;
}

function upsert(chat: ChatItem[], item: ChatItem): ChatItem[] {
	const key = itemKey(item);
	const index = chat.findIndex((existing) => itemKey(existing) === key);
	return index === -1 ? [...chat, item] : chat.with(index, item);
}

// The settings a session restarts on with the flag of the same name.
export type Setting = 'model' | 'effort' | 'mode';

// A change sent to a session. `from` is what Claude Code reported when it was sent, and a report of another value settles the change, so the app never shows a value before Claude Code reports it. The restart passes through offline, where Claude Code reports nothing, and that settles nothing.
export interface Change {
	sessionId: SessionId;
	setting: Setting;
	to: string;
	from: string | null;
	phase: 'restarting' | 'restarted' | 'unreported';
}

// A restarted session reports its model and effort at once, so a change it has not reported after 20 seconds most likely did not take effect.
const REPORT_WAIT_MS = 20_000;

function reported(session: SessionSummary, setting: Setting): string | null {
	if (setting === 'model') return session.model?.id ?? null;
	return setting === 'effort' ? session.effort : session.permissionMode;
}

// The session outside orfoni on screen. `session` follows the hub's list and keeps its last state once the session ends. `chat` belongs to the conversation in `session`, or is undefined while that loads.
export interface OtherView {
	session: OtherSession;
	chat: ChatItem[] | undefined;
	error: string | null;
}

interface Pending {
	method: Method;
	resolve(result: unknown): void;
	reject(error: HubRequestError): void;
}

// The hub reads a session's chat before it awaits the transcript, so items broadcast while openSession is in flight can be missing from its response.
interface Loading {
	items: ChatItem[];
	clearedAt: number;
	waiting: number;
}

export class HubClient {
	status = $state<ConnectionStatus>({ kind: 'connecting' });
	sessions = $state.raw(new Map<SessionId, SessionSummary>());
	chats = $state.raw(new Map<SessionId, ChatItem[]>());
	selected = $state<SessionId | null>(null);
	openError = $state<string | null>(null);
	problem = $state<string | null>(null);
	others = $state.raw<OtherSession[]>([]);
	other = $state.raw<OtherView | null>(null);
	// The memory screen, which takes the place of a conversation like a session outside orfoni does.
	memoryShown = $state(false);
	changes = $state.raw<Change[]>([]);
	// The slash commands of each folder, listed once per connection. A folder whose listing is under way or failed has none.
	commands = $state.raw(new Map<string, SlashCommand[]>());
	// The models Claude Code's /model picker offers, listed with each connection, which keeps the last list until the next one arrives. Null while none has, and with a hub too old to list them.
	models = $state.raw<ClaudeModel[] | null>(null);
	// Counts the moments a new release may be out, each connection to the hub and each release the hub announces, so the app looks for its update then.
	releaseHints = $state(0);
	// What each session's message box holds while it is closed.
	readonly drafts = new Drafts();
	readonly files: FileTransfers;
	projects = $derived(groupProjects(this.sessions.values(), this.others));

	private readonly transport: HubTransport;
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly loading = new Map<SessionId, Loading>();
	private otherLoads = 0;
	private readonly listedCommands = new Set<string>();

	constructor(transport: HubTransport, devices: DeviceFiles) {
		this.transport = transport;
		this.files = new FileTransfers((file, offset) => this.readFile(file, offset), devices);
		transport.onStatus((status) => this.statusChanged(status));
		transport.onLine((line) => this.receive(line));
	}

	request<M extends Method>(method: M, params: Params<M>): Promise<Result<M>> {
		if (this.status.kind !== 'connected') return Promise.reject(new HubRequestError('disconnected', 'Not connected to the hub.'));
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { method, resolve: resolve as (result: unknown) => void, reject });
			this.transport.send(JSON.stringify({ id, method, ...params })).catch((error: unknown) => {
				if (!this.pending.delete(id)) return;
				reject(new HubRequestError('disconnected', `Could not reach the hub: ${error instanceof Error ? error.message : String(error)}`));
			});
		});
	}

	select(sessionId: SessionId | null): Promise<void> {
		this.selected = sessionId;
		this.other = null;
		this.memoryShown = false;
		this.openError = null;
		return sessionId === null ? Promise.resolve() : this.open(sessionId);
	}

	openOther(pid: number): Promise<void> {
		const session = this.others.find((other) => other.pid === pid);
		if (!session) return Promise.reject(new HubRequestError('not_found', `No session with process ${pid} runs outside orfoni.`));
		this.selected = null;
		this.memoryShown = false;
		this.openError = null;
		this.other = { session, chat: undefined, error: null };
		return this.loadOther();
	}

	showMemory(): void {
		this.selected = null;
		this.other = null;
		this.openError = null;
		this.memoryShown = true;
	}

	memoryReport(): Promise<MemoryReport> {
		return this.request('memoryReport', {});
	}

	async send(sessionId: SessionId, text: string, images: MessageImage[] = [], documents: MessageDocument[] = []): Promise<void> {
		const state = this.sessions.get(sessionId)?.state;
		if (state === 'needs_approval' || state === 'needs_answer') throw new HubRequestError('not_ready', 'The session waits for an answer to a request.');
		await this.request('send', { sessionId, text, images, documents });
	}

	async schedule(sessionId: SessionId, sendAt: number, text: string, images: MessageImage[] = [], documents: MessageDocument[] = []): Promise<void> {
		await this.request('scheduleMessage', { sessionId, text, images, documents, sendAt });
	}

	async changeScheduled(sessionId: SessionId, scheduledId: ScheduledId, change: { text?: string; sendAt?: number }): Promise<void> {
		await this.request('changeScheduled', { sessionId, scheduledId, ...change });
	}

	async cancelScheduled(sessionId: SessionId, scheduledId: ScheduledId): Promise<void> {
		await this.request('cancelScheduled', { sessionId, scheduledId });
	}

	// /model and /effort typed into Claude Code also become the defaults of every new session, so the hub restarts this one session on the flags instead.
	async change(sessionId: SessionId, setting: Setting, to: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		const restarting: Change = { sessionId, setting, to, from: session ? reported(session, setting) : null, phase: 'restarting' };
		this.changes = [...this.changes.filter((change) => change.sessionId !== sessionId || change.setting !== setting), restarting];
		try {
			const flag = setting === 'model' ? { model: to } : setting === 'effort' ? { effort: Effort.parse(to) } : { permissionMode: PermissionMode.parse(to) };
			await this.request('relaunchSession', { sessionId, ...flag });
		} catch (error) {
			this.replaceChange(restarting, null);
			throw error;
		}
		const restarted: Change = { ...restarting, phase: 'restarted' };
		if (this.replaceChange(restarting, restarted)) setTimeout(() => this.replaceChange(restarted, { ...restarted, phase: 'unreported' }), REPORT_WAIT_MS);
	}

	dismissChange(change: Change): void {
		this.replaceChange(change, null);
	}

	async decide(requestId: RequestId, decision: Decision): Promise<RequestOutcome> {
		return (await this.request('decide', { requestId, decision })).outcome;
	}

	async interrupt(sessionId: SessionId): Promise<void> {
		await this.request('interrupt', { sessionId });
	}

	async stop(sessionId: SessionId): Promise<void> {
		await this.request('stopSession', { sessionId });
	}

	async remove(sessionId: SessionId): Promise<void> {
		await this.request('removeSession', { sessionId });
	}

	// The hub ends this app's view of the session, so the app leaves it too, and it stays unread until you open it again.
	async markUnread(sessionId: SessionId): Promise<void> {
		await this.request('markUnread', { sessionId });
		if (this.selected === sessionId) await this.select(null);
	}

	startSession(params: Params<'startSession'>): Promise<Result<'startSession'>> {
		return this.request('startSession', params);
	}

	async rename(sessionId: SessionId, title: string): Promise<void> {
		await this.request('renameSession', { sessionId, title });
	}

	fork(sessionId: SessionId, prompt: string, title?: string): Promise<Result<'forkSession'>> {
		return this.request('forkSession', { sessionId, prompt, title });
	}

	port(other: OtherSession, settings: Omit<Params<'portSession'>, 'pid' | 'claudeSessionId'>): Promise<Result<'portSession'>> {
		return this.request('portSession', { pid: other.pid, claudeSessionId: other.claudeSessionId, ...settings });
	}

	async pastConversations(projectDir: string): Promise<PastConversation[]> {
		return (await this.request('listPastConversations', { projectDir })).conversations;
	}

	continueConversation(params: Params<'continueConversation'>): Promise<Result<'continueConversation'>> {
		return this.request('continueConversation', params);
	}

	async openShell(sessionId: SessionId): Promise<string> {
		return (await this.request('openShell', { sessionId })).target;
	}

	async listProjectDirs(): Promise<ProjectDir[]> {
		return (await this.request('listProjectDirs', {})).dirs;
	}

	readFile(file: FileRef, offset: number): Promise<FileChunk> {
		return this.request('readFile', { file, offset });
	}

	listFolder(session: SessionRef, path: string): Promise<FolderListing> {
		return this.request('listFolder', { session, path });
	}

	loadCommands(projectDir: string): void {
		if (this.listedCommands.has(projectDir)) return;
		this.listedCommands.add(projectDir);
		this.request('listCommands', { projectDir }).then(
			({ commands }) => (this.commands = new Map(this.commands).set(projectDir, commands)),
			() => {},
		);
	}

	close(): void {
		this.transport.close();
	}

	private statusChanged(status: ConnectionStatus): void {
		this.status = status;
		if (status.kind === 'connected') {
			this.listedCommands.clear();
			this.commands = new Map();
			this.releaseHints++;
			// A hub from before 0.3.22 knows no such request, and that hub announces no releases anyway.
			this.request('watchReleases', {}).catch(() => {});
			this.request('listModels', {}).then(
				({ models }) => (this.models = models),
				() => {},
			);
			this.refresh().catch((error: Error) => {
				// A lost link loads again when it comes back, so only a failure while still connected would leave the list empty for good.
				if (this.status.kind === 'connected') this.problem = `Loading the sessions failed: ${error.message}`;
			});
			return;
		}
		const lost = new HubRequestError('disconnected', status.kind === 'connecting' ? 'Not connected to the hub.' : `Lost the connection to the hub: ${status.error}`);
		for (const { reject } of this.pending.values()) reject(lost);
		this.pending.clear();
	}

	private setSessions(sessions: Map<SessionId, SessionSummary>): void {
		this.sessions = sessions;
		const waiting = this.changes.filter((change) => {
			const session = sessions.get(change.sessionId);
			const now = session && reported(session, change.setting);
			return session !== undefined && (now === null || now === change.from);
		});
		if (waiting.length !== this.changes.length) this.changes = waiting;
	}

	// A newer change or a report may have replaced `current` meanwhile, and then it stays replaced.
	private replaceChange(current: Change, next: Change | null): boolean {
		if (!this.changes.includes(current)) return false;
		this.changes = this.changes.flatMap((change) => (change !== current ? [change] : next ? [next] : []));
		return true;
	}

	private async refresh(): Promise<void> {
		const sessions = await this.request('listSessions', {});
		this.problem = null;
		this.setSessions(new Map(sessions.map((session) => [session.id, session])));
		const { selected } = this;
		// Chats of other sessions may have missed items while the connection was down.
		this.chats = new Map([...this.chats].filter(([id]) => id === selected));
		const reopen = selected === null ? undefined : this.sessions.has(selected) ? this.open(selected) : this.select(null);
		await Promise.all([reopen, this.listOthers()]);
	}

	// Asked only after listSessions succeeded, so a failure here is not cleared by that success.
	private async listOthers(): Promise<void> {
		try {
			this.updateOthers(await this.request('listOtherSessions', {}));
		} catch (error) {
			if (this.status.kind === 'connected') this.problem = `Listing the sessions outside orfoni failed: ${(error as Error).message}`;
		}
	}

	// The shown chat is read again when a turn ends, after a /clear, and after a failed load. Each read parses the whole transcript on the hub, so a turn that starts or waits does not cause one.
	private updateOthers(others: OtherSession[]): void {
		this.others = others;
		const view = this.other;
		const listed = view && others.find((other) => other.pid === view.session.pid);
		if (!view || !listed) return;
		const sameConversation = listed.claudeSessionId === view.session.claudeSessionId;
		this.other = { ...view, session: listed, chat: sameConversation ? view.chat : undefined };
		const turnEnded = listed.status === 'idle' && listed.statusSince !== view.session.statusSince;
		if (!sameConversation || turnEnded || view.error !== null) this.loadOther().catch(() => {});
	}

	// Only the newest load may land, and only on the conversation still shown, since the hub answers requests in any order.
	private async loadOther(): Promise<void> {
		if (!this.other) return;
		const { pid } = this.other.session;
		const load = ++this.otherLoads;
		const shown = () => (load === this.otherLoads && this.other?.session.pid === pid ? this.other : null);
		try {
			const { session, chat } = await this.request('openOtherSession', { pid });
			const view = shown();
			if (view && view.session.claudeSessionId === session.claudeSessionId) this.other = { ...view, chat: collapse(chat), error: null };
		} catch (error) {
			const view = shown();
			if (view) this.other = { ...view, error: (error as Error).message };
			throw error;
		}
	}

	private async open(sessionId: SessionId): Promise<void> {
		const loading = this.loading.get(sessionId) ?? { items: [], clearedAt: 0, waiting: 0 };
		this.loading.set(sessionId, loading);
		loading.waiting++;
		const start = loading.items.length;
		try {
			const { session, chat } = await this.request('openSession', { sessionId });
			const known = this.sessions.get(sessionId);
			if (!known) this.setSessions(new Map(this.sessions).set(sessionId, session));
			const current = !known || known.claudeSessionId === session.claudeSessionId;
			const since = loading.items.slice(Math.max(start, loading.clearedAt));
			this.chats = new Map(this.chats).set(sessionId, since.reduce(upsert, current ? collapse(chat) : []));
		} catch (error) {
			if (this.selected === sessionId) this.openError = (error as Error).message;
			throw error;
		} finally {
			if (--loading.waiting === 0) this.loading.delete(sessionId);
		}
	}

	private receive(line: string): void {
		let message: HubMessage;
		try {
			message = parseHubMessage(line);
		} catch (error) {
			this.problem = `The hub sent a message this app does not understand: ${(error as Error).message}`;
			return;
		}
		switch (message.type) {
			case 'response': {
				const pending = this.pending.get(message.id);
				if (!pending) return;
				this.pending.delete(message.id);
				if (!message.ok) {
					pending.reject(new HubRequestError(message.error.code, message.error.message));
					return;
				}
				const result = results[pending.method].safeParse(message.result);
				if (result.success) pending.resolve(result.data);
				else pending.reject(new HubRequestError('bad_answer', `The hub's answer to ${pending.method} does not match the protocol: ${z.prettifyError(result.error)}`));
				return;
			}
			case 'sessionUpdated': {
				const { session } = message;
				const known = this.sessions.get(session.id);
				this.setSessions(new Map(this.sessions).set(session.id, session));
				if (!known || known.claudeSessionId === session.claudeSessionId) return;
				if (this.chats.has(session.id)) this.chats = new Map(this.chats).set(session.id, []);
				const loading = this.loading.get(session.id);
				if (loading) loading.clearedAt = loading.items.length;
				return;
			}
			case 'chatItem': {
				const { sessionId, item } = message;
				if (item === null) return;
				this.loading.get(sessionId)?.items.push(item);
				const chat = this.chats.get(sessionId);
				if (chat) this.chats = new Map(this.chats).set(sessionId, upsert(chat, item));
				return;
			}
			case 'sessionRemoved': {
				const { sessionId } = message;
				const sessions = new Map(this.sessions);
				sessions.delete(sessionId);
				this.setSessions(sessions);
				const chats = new Map(this.chats);
				chats.delete(sessionId);
				this.chats = chats;
				this.drafts.forget(sessionId);
				if (this.selected === sessionId) this.selected = null;
				return;
			}
			// The app shows a notice natively, from Rust, before the line reaches the page.
			case 'notice':
				return;
			case 'released':
				this.releaseHints++;
				return;
			case 'otherSessions':
				this.updateOthers(message.sessions);
				return;
		}
	}
}
