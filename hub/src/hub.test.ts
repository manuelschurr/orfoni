import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SDKSessionInfo, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { FILE_CHUNK_BYTES, MAX_FILE_BYTES, MAX_FOLDER_ENTRIES, sentFileRef, type ChatItem, type ClaudeSessionId, type ClientRequest, type FileChunk, type FolderListing, type HubMessage, type HubStatus, type OtherSession, type PastConversation, type ScheduledId, type ScheduledMessage, type SessionId, type SessionSummary } from '@orfoni/protocol';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentName, Hub, type HubOptions } from './hub.js';
import { Registry } from './others.js';
import { hookSettings } from './settings.js';
import type { AsideAnswer, AsideRequest } from './aside.js';
import type { ApiKey, SummaryClient } from './summaries.js';
import { AttachError, type Tmux } from './tmux.js';
import type { WindowExchange } from './window-start.js';

const SOCKET = '/run/user/0/orfoni/hooks.sock';
const PROJECT = '/work/proj';
const T0 = Date.parse('2026-10-26T11:00:00.000Z');

function fakeTmux(running: string[] = [], typingMs = 0) {
	const calls: { method: keyof Tmux; args: unknown[] }[] = [];
	const typing: { error?: Error } = {};
	const live = new Set(running);
	const screens = new Map<string, string | (() => Promise<string>)>();
	const tmux: Tmux = {
		async newSession(name, cwd, env, command) {
			calls.push({ method: 'newSession', args: [name, cwd, env, command] });
			live.add(name);
		},
		async killSession(name) {
			calls.push({ method: 'killSession', args: [name] });
			live.delete(name);
		},
		async listSessions() {
			return [...live].map((name, index) => ({ name, panePid: 1000 + index, paneDead: false }));
		},
		async submit(target, text, images = []) {
			calls.push({ method: 'submit', args: images.length > 0 ? [target, text, images] : [target, text] });
			if (typingMs > 0) await new Promise((resolve) => setTimeout(resolve, typingMs));
			if (typing.error) throw typing.error;
		},
		async sendKeys(target, ...keys) {
			calls.push({ method: 'sendKeys', args: [target, ...keys] });
		},
		async capturePane(target) {
			calls.push({ method: 'capturePane', args: [target] });
			const screen = screens.get(target) ?? '';
			return typeof screen === 'string' ? screen : screen();
		},
	};
	return { tmux, live, screens, typing, of: (method: keyof Tmux) => calls.filter((call) => call.method === method).map((call) => call.args) };
}

type Method = ClientRequest['method'];
type Params<M extends Method> = Omit<Extract<ClientRequest, { method: M }>, 'id' | 'method'>;
type Response = Extract<HubMessage, { type: 'response' }>;
interface Started {
	session: SessionSummary;
	needsTrust: boolean;
}

class TestClient {
	readonly messages: HubMessage[] = [];
	private nextId = 1;
	private readonly waiting = new Map<number, (response: Response) => void>();
	private readonly connection;

	constructor(hub: Hub) {
		this.connection = hub.connect((message) => {
			if (message.type === 'response') this.waiting.get(message.id)?.(message);
			else this.messages.push(message);
		});
	}

	request<M extends Method>(method: M, params: Params<M>): Promise<Response> {
		const id = this.nextId++;
		const response = new Promise<Response>((resolve) => this.waiting.set(id, resolve));
		this.connection.request({ id, method, ...params } as ClientRequest);
		return response;
	}

	async ok<M extends Method>(method: M, params: Params<M>): Promise<unknown> {
		const response = await this.request(method, params);
		if (!response.ok) throw new Error(`${response.error.code}: ${response.error.message}`);
		return response.result;
	}

	chat(sessionId: SessionId): ChatItem[] {
		return this.messages.flatMap((m) => (m.type === 'chatItem' && m.sessionId === sessionId ? [m.item] : []));
	}

	state(sessionId: SessionId): string | undefined {
		return this.session(sessionId)?.state;
	}

	session(sessionId: SessionId): SessionSummary | undefined {
		return this.messages.flatMap((m) => (m.type === 'sessionUpdated' && m.session.id === sessionId ? [m.session] : [])).at(-1);
	}

	close(): void {
		this.connection.close();
	}
}

function fixture(name: string): Record<string, unknown> {
	return JSON.parse(readFileSync(new URL(`../test/fixtures/hooks/${name}.json`, import.meta.url), 'utf8'));
}

// Screens of a session in a 200 by 50 tmux pane, as tmux capture-pane -p captured them from Claude Code 2.1.314.
function screen(name: string): string {
	return readFileSync(new URL(`../test/fixtures/screens/${name}.txt`, import.meta.url), 'utf8');
}

function recordedConversation(): SessionMessage[] {
	return JSON.parse(readFileSync(new URL('../test/fixtures/history.json', import.meta.url), 'utf8'));
}

function entry(type: SessionMessage['type'], content: unknown, stopReason?: string): SessionMessage {
	return { type, uuid: randomUUID(), session_id: 'transcript', message: { role: type, content, stop_reason: stopReason }, parent_tool_use_id: null, parent_agent_id: null };
}

const writeInput = { file_path: '/var/tmp/claude-0/orfoni-spike-tui/a.txt', content: 'hi' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// A field set to undefined drops out, as effort does for a model that does not support it.
function statusLine(fields: Record<string, unknown> = {}): string {
	return JSON.stringify({ ...JSON.parse(readFileSync(new URL('../test/fixtures/status-line.json', import.meta.url), 'utf8')), ...fields });
}

function body(name: string, claudeSessionId: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
	return { ...fixture(name), session_id: claudeSessionId, ...fields };
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

function writeMeminfo(availableBytes: number, totalBytes = 12 * GB, swapFreeBytes = 12 * GB, swapTotalBytes = 12 * GB): void {
	mkdirSync(join(dir, 'root/proc'), { recursive: true });
	writeFileSync(join(dir, 'root/proc/meminfo'), `MemTotal: ${totalBytes / 1024} kB\nMemFree: 1000 kB\nMemAvailable: ${availableBytes / 1024} kB\nSwapTotal: ${swapTotalBytes / 1024} kB\nSwapFree: ${swapFreeBytes / 1024} kB\n`);
}

// A kernel that counts swap per cgroup writes memory.swap.current, which the scope then has.
function writeCgroup(panePid: number, currentBytes: number, oomKills = 0, swapBytes?: number, scope = `user.slice/tmux-spawn-${panePid}.scope`): void {
	mkdirSync(join(dir, 'root/proc', String(panePid)), { recursive: true });
	mkdirSync(join(dir, 'root/sys/fs/cgroup', scope), { recursive: true });
	writeFileSync(join(dir, 'root/proc', String(panePid), 'cgroup'), `0::/${scope}\n`);
	writeFileSync(join(dir, 'root/sys/fs/cgroup', scope, 'memory.current'), `${currentBytes}\n`);
	writeFileSync(join(dir, 'root/sys/fs/cgroup', scope, 'memory.max'), `${8 * GB}\n`);
	writeFileSync(join(dir, 'root/sys/fs/cgroup', scope, 'memory.events'), `max 0\noom 0\noom_kill ${oomKills}\n`);
	if (swapBytes !== undefined) writeFileSync(join(dir, 'root/sys/fs/cgroup', scope, 'memory.swap.current'), `${swapBytes}\n`);
}

const OTHER = 'dc5b988b-a782-4352-9056-0c133ae7370a' as ClaudeSessionId;
const OTHER_PROJECT = '/root/projects/swarm';

function registryFile(pid: number): string {
	return join(dir, 'home/.claude/sessions', `${pid}.json`);
}

function writeStat(pid: number, startTime: string): void {
	mkdirSync(join(dir, 'root/proc', String(pid)), { recursive: true });
	writeFileSync(join(dir, 'root/proc', String(pid), 'stat'), `${pid} (claude) S 1 ${pid} 1 34821 ${pid} 4194304 0 0 0 0 0 0 0 0 20 0 11 0 ${startTime} 0 0\n`);
}

function runOther(pid: number, fields: Record<string, unknown> = {}): void {
	const procStart = String(pid * 10);
	writeStat(pid, procStart);
	mkdirSync(join(dir, 'home/.claude/sessions'), { recursive: true });
	const entry = { pid, procStart, sessionId: OTHER, cwd: OTHER_PROJECT, name: 'swarm-73', nameSource: 'derived', status: 'idle', statusUpdatedAt: T0 - 1000, startedAt: T0 - 60_000, kind: 'interactive', tmux: 'swarm:@0.%14', ...fields };
	writeFileSync(registryFile(pid), JSON.stringify(entry));
}

// Claude Code removes its registry file when it exits.
function endOther(pid: number): void {
	rmSync(join(dir, 'root/proc', String(pid)), { recursive: true, force: true });
	rmSync(registryFile(pid), { force: true });
}

function otherSession(pid: number, fields: Partial<OtherSession> = {}): OtherSession {
	return { pid, claudeSessionId: OTHER, projectDir: OTHER_PROJECT, name: 'swarm-73', status: 'idle', statusSince: T0 - 1000, startedAt: T0 - 60_000, tmux: 'swarm', background: false, ...fields };
}

function otherLists(client: TestClient): OtherSession[][] {
	return client.messages.flatMap((m) => (m.type === 'otherSessions' ? [m.sessions] : []));
}

// While the hub waits for a process to exit it reads /proc for real between fake pauses, so fake time moves on in small steps with real turns in between.
async function step(ms: number): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 100) {
		await vi.advanceTimersByTimeAsync(100);
		await new Promise((resolve) => setImmediate(resolve));
	}
}

async function stepUntil(check: () => boolean, ms = 2000): Promise<void> {
	for (let elapsed = 0; !check(); elapsed += 100) {
		if (elapsed >= ms) throw new Error('condition never became true');
		await vi.advanceTimersByTimeAsync(100);
		const deadline = performance.now() + 20;
		while (!check() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
	}
}

async function untilRealTime(check: () => boolean): Promise<void> {
	const deadline = performance.now() + 2000;
	while (!check() && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
	if (!check()) throw new Error('condition never became true');
}

type ListedCommand = Awaited<ReturnType<HubOptions['listCommands']>['commands']>[number];
interface Listing {
	projectDir: string;
	signal: AbortSignal;
	answer(commands: ListedCommand[]): void;
	fail(error: Error): void;
	// Every process the listing started has ended.
	end(): void;
}
type ListedModel = Awaited<ReturnType<HubOptions['listModels']>['models']>[number];
interface ModelListing {
	signal: AbortSignal;
	answer(models: ListedModel[]): void;
	end(): void;
}

let dir: string;
let fake: ReturnType<typeof fakeTmux>;
let hub: Hub;
let logs: string[];
let listings: Listing[];
let modelListings: ModelListing[];
// The side questions the hub asked, each with a way to give its answer.
let asides: (AsideRequest & { answer(answer: AsideAnswer): void })[];
let history: { claudeSessionId: ClaudeSessionId; projectDir: string }[];
let transcript: SessionMessage[];
let transcripts: Map<string, SessionMessage[]>;
let conversations: Map<string, SDKSessionInfo[]>;
let apiKey: ApiKey;
let summaryPrompts: string[];
let kills: [number, NodeJS.Signals][];
// When the hub had its short exchange with Claude, and what each one tells.
let exchanges: number[];
let exchange: () => WindowExchange;

const summaryClient: SummaryClient = async ({ prompt }) => {
	summaryPrompts.push(prompt);
	return { kind: 'summary', about: `About #${summaryPrompts.length}`, status: `Status #${summaryPrompts.length}`, usage: { inputTokens: 900, outputTokens: 40 } };
};

async function startHub(tmux = fakeTmux(), options: Partial<HubOptions> = {}): Promise<TestClient> {
	fake = tmux;
	hub = await Hub.start({
		tmux: fake.tmux,
		hookSocket: SOCKET,
		stateDir: dir,
		claudeConfigPath: join(dir, 'claude.json'),
		home: join(dir, 'home'),
		shell: '/bin/zsh',
		readHistory: async (claudeSessionId, projectDir) => {
			history.push({ claudeSessionId, projectDir });
			return transcripts.get(claudeSessionId) ?? transcript;
		},
		summaries: { model: 'claude-haiku-5-5', apiKey: async () => apiKey, client: () => summaryClient },
		systemRoot: join(dir, 'root'),
		claudeSessionsDir: join(dir, 'home/.claude/sessions'),
		claudeTasksDir: join(dir, 'home/.claude/tasks'),
		kill: (pid, signal) => {
			kills.push([pid, signal]);
			endOther(pid);
		},
		listCommands: (projectDir, signal) => {
			let end = () => {};
			const ended = new Promise<void>((resolve) => (end = resolve));
			return { commands: new Promise((answer, fail) => listings.push({ projectDir, signal, answer, fail, end })), ended };
		},
		listModels: (signal) => {
			let end = () => {};
			const ended = new Promise<void>((resolve) => (end = resolve));
			return { models: new Promise((answer) => modelListings.push({ signal, answer, end })), ended };
		},
		askAside: (request) => new Promise((answer) => asides.push({ ...request, answer })),
		listConversations: async (projectDir) => conversations.get(projectDir) ?? [],
		startWindow: async () => {
			exchanges.push(Date.now());
			return exchange();
		},
		log: (line) => logs.push(line),
		...options,
	});
	return new TestClient(hub);
}

async function start(client: TestClient, params: Partial<Params<'startSession'>> = {}) {
	const started = (await client.ok('startSession', { projectDir: PROJECT, ...params })) as Started;
	const id = started.session.id;
	return { id, claude: started.session.claudeSessionId as ClaudeSessionId, started, settings: join(dir, 'settings', `${id}.json`) };
}

async function ready(client: TestClient) {
	const session = await start(client);
	await hub.hook(session.id, body('SessionStart', session.claude));
	await vi.advanceTimersByTimeAsync(2000);
	return session;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'orfoni-hub-'));
	logs = [];
	history = [];
	transcript = [];
	transcripts = new Map();
	conversations = new Map();
	apiKey = { missing: 'no key in tests' };
	summaryPrompts = [];
	kills = [];
	listings = [];
	modelListings = [];
	asides = [];
	exchanges = [];
	exchange = () => ({ plan: { fiveHour: { resetsAt: Date.now() + 5 * 3600_000, usedPercent: 0 }, sevenDay: null }, problem: null, limited: false });
	writeMeminfo(6 * GB);
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
	vi.setSystemTime(T0);
});

afterEach(() => {
	hub.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('startSession', () => {
	test('a hub started without task tools leaves them off in the sessions it starts', async () => {
		const client = await startHub(fakeTmux(), { taskTools: false });
		const { id } = await start(client);
		expect(fake.of('newSession')[0]?.[2]).toEqual({ ORFONI_SESSION: id });
	});

	test('starts claude in its own tmux session with the hook settings and the prompt as the last argument', async () => {
		const client = await startHub();
		const { id, claude, started, settings } = await start(client, { prompt: '-x write a.txt', title: 'Notes', model: 'haiku', effort: 'low', permissionMode: 'plan' });
		expect(fake.of('newSession')).toEqual([
			[
				`orfoni-${id}`,
				PROJECT,
				{ ORFONI_SESSION: id, CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
				['claude', `--session-id=${claude}`, '--settings', settings, '--model', 'haiku', '--effort', 'low', '--permission-mode', 'plan', '--name', 'Notes', '--', '-x write a.txt'],
			],
		]);
		expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(hookSettings(SOCKET, null, join(dir, 'uploads')));
		expect(started).toEqual({
			session: { id, projectDir: PROJECT, title: 'Notes', firstPrompt: null, claudeSessionId: claude, state: 'idle', stateSince: T0, lastActiveAt: T0, summary: null, tasks: null, memory: null, shells: [], model: null, effort: null, taskList: null, activity: null, permissionMode: 'plan', context: null, turnFrom: null, push: null, limit: null, apiError: null, modelSwitch: null, scheduled: [] },
			needsTrust: true,
		});
		expect(claude).not.toBe(id);
	});

	test('the settings file and the state file are readable only by their owner, in directories only the owner can enter', async () => {
		chmodSync(dir, 0o755);
		mkdirSync(join(dir, 'settings'), { mode: 0o755 });
		const client = await startHub();
		const { id, settings } = await start(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		expect(statSync(settings).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, 'settings')).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, 'state.json')).mode & 0o777).toBe(0o600);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
	});

	test('without options claude gets only its session ID and the settings', async () => {
		const client = await startHub();
		const { claude, settings } = await start(client);
		expect(fake.of('newSession')[0]?.[3]).toEqual(['claude', `--session-id=${claude}`, '--settings', settings]);
	});

	test('needsTrust is false for a folder Claude Code already trusts, and ~/.claude.json stays untouched', async () => {
		const config = JSON.stringify({ projects: { [PROJECT]: { hasTrustDialogAccepted: true }, '/elsewhere': { hasTrustDialogAccepted: false } } });
		writeFileSync(join(dir, 'claude.json'), config);
		const client = await startHub();
		expect((await start(client)).started.needsTrust).toBe(false);
		expect((await start(client, { projectDir: '/elsewhere' })).started.needsTrust).toBe(true);
		expect(readFileSync(join(dir, 'claude.json'), 'utf8')).toBe(config);
	});

	// Claude Code records a folder below a trusted one with hasTrustDialogAccepted false once a session ran there, and shows no dialog.
	test('needsTrust is false in a folder below one Claude Code trusts, whatever Claude Code recorded for the folder itself', async () => {
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { '/work': { hasTrustDialogAccepted: true }, '/work/proj/sub': { hasTrustDialogAccepted: false } } }));
		const client = await startHub();
		expect((await start(client, { projectDir: '/work/proj/sub' })).started.needsTrust).toBe(false);
		expect((await start(client, { projectDir: '/work/proj/' })).started.needsTrust).toBe(false);
		expect((await start(client, { projectDir: '/workshop' })).started.needsTrust).toBe(true);
	});

	// Claude Code 2.1.312 looks for a trusted folder up to the git root and no further, so a clone in a trusted folder asks again.
	test('a git repository in a folder Claude Code trusts needs trust, below its root too, until the repository is trusted', async () => {
		const repo = join(dir, 'code', 'repo');
		mkdirSync(join(repo, '.git'), { recursive: true });
		mkdirSync(join(repo, 'src'));
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { [join(dir, 'code')]: { hasTrustDialogAccepted: true } } }));
		const client = await startHub();
		expect((await start(client, { projectDir: repo })).started.needsTrust).toBe(true);
		expect((await start(client, { projectDir: join(repo, 'src') })).started.needsTrust).toBe(true);
		expect((await start(client, { projectDir: join(dir, 'code') })).started.needsTrust).toBe(false);
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
		expect((await start(client, { projectDir: join(repo, 'src') })).started.needsTrust).toBe(false);
	});

	test('a git worktree is trusted when its main checkout is, wherever the worktree lives', async () => {
		const main = join(dir, 'main');
		const worktree = join(dir, 'elsewhere', 'feature');
		const gitdir = join(main, '.git', 'worktrees', 'feature');
		mkdirSync(gitdir, { recursive: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(gitdir, 'commondir'), '../..\n');
		writeFileSync(join(gitdir, 'gitdir'), `${join(worktree, '.git')}\n`);
		writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`);
		const client = await startHub();
		expect((await start(client, { projectDir: worktree })).started.needsTrust).toBe(true);
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { [main]: { hasTrustDialogAccepted: true } } }));
		expect((await start(client, { projectDir: worktree })).started.needsTrust).toBe(false);
		// A cloned repository can carry a .git file that names that worktree's folder, but the folder names the real worktree back.
		const clone = join(dir, 'clone');
		mkdirSync(clone);
		writeFileSync(join(clone, '.git'), `gitdir: ${gitdir}\n`);
		expect((await start(client, { projectDir: clone })).started.needsTrust).toBe(true);
	});

	test('every connected client learns about the new session', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id } = await start(client);
		expect(other.state(id)).toBe('idle');
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id, projectDir: PROJECT })]);
	});
});

describe('notices', () => {
	const notices = (client: TestClient) => client.messages.flatMap((message) => (message.type === 'notice' ? [message] : []));

	test('every client hears when a session comes to need an approval or an answer, has answered a turn you started, or failed, by its title and folder', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Fix the login page\nand the logout' }));
		void hub.hook(id, body('PermissionRequest', claude));
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await client.ok('decide', { requestId: approval.requestId, decision: { type: 'allow' } });
		await hub.hook(id, body('Stop', claude));
		void hub.hook(id, body('PermissionRequest-AskUserQuestion', claude));
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'try again' }));
		await hub.hook(id, body('StopFailure-docs-example', claude));
		expect(notices(client).map(({ kind, title, body: text }) => [kind, title, text])).toEqual([
			['approval', 'Fix the login page', 'Claude needs your approval in proj'],
			['answered', 'Fix the login page', 'Claude has answered in proj'],
			['question', 'Fix the login page', 'Claude is waiting for your answer in proj'],
			['failed', 'Fix the login page', 'Claude stopped with an error in proj'],
		]);
		expect(notices(other)).toEqual(notices(client));
		expect(notices(client)[0]).toEqual({ type: 'notice', sessionId: id, kind: 'approval', title: 'Fix the login page', body: 'Claude needs your approval in proj' });
	});

	test('a session whose first message carries a PDF is named in its notices by the name of the PDF', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: `@${join(dir, 'uploads', randomUUID(), 'Q3_report.pdf')} Summarize it` }));
		await hub.hook(id, body('Stop', claude));
		expect(notices(client).map(({ title }) => title)).toEqual(['Q3_report.pdf Summarize it']);
	});

	// Claude Code's own signal that you should hear about something is its PushNotification tool, so the end of a turn a background task started is not news by itself.
	test('a turn a background task started ends without a notice, and what Claude pushes is one', async () => {
		const client = await startHub();
		const { id, claude } = await start(client, { title: 'Flash the boards' });
		await hub.hook(id, body('SessionStart', claude));
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '<task-notification>\n<summary>Monitor event: "flash"</summary>\n<event>node3 ok</event>\n</task-notification>' }));
		await hub.hook(id, body('PreToolUse', claude, { tool_name: 'PushNotification', tool_input: { message: 'Node 5 failed to flash.', status: 'proactive' }, tool_use_id: 'toolu_push' }));
		await hub.hook(id, body('Stop', claude));
		expect(notices(client).map(({ kind, title, body: text }) => [kind, title, text])).toEqual([['push', 'Flash the boards', 'Node 5 failed to flash.']]);
	});
});

describe('/btw', () => {
	const asideItems = (client: TestClient, id: SessionId) => client.chat(id).filter((item) => item?.kind === 'aside');

	test('shows the question in the chat at once, types nothing into Claude Code, and shows the answer once Claude gives it', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		transcript = recordedConversation();
		hub.status(id, statusLine({ model: { id: 'claude-opus-5-5[1m]', display_name: 'Opus 5.5' }, effort: { level: 'high' } }));
		expect(await client.request('send', { sessionId: id, text: '/btw  what does the parser return?\n' })).toMatchObject({ ok: true });
		expect(fake.of('submit')).toEqual([]);
		expect(asideItems(client, id)).toEqual([{ kind: 'aside', id: expect.stringMatching(/^aside-/), question: 'what does the parser return?', status: 'asking', text: '', at: T0 + 2000 }]);
		await untilRealTime(() => asides.length === 1);
		expect(asides[0]).toMatchObject({ projectDir: PROJECT, conversation: claude, model: 'claude-opus-5-5[1m]', effort: 'high', question: 'what does the parser return?' });
		asides[0]!.answer({ status: 'answered', text: 'A **tree** of nodes.' });
		await untilRealTime(() => asideItems(client, id).length === 2);
		expect(asideItems(client, id)[1]).toMatchObject({ status: 'answered', text: 'A **tree** of nodes.' });
		expect(client.state(id)).toBe('idle');
	});

	test('a session can be asked while Claude waits for an approval, which a message cannot', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		void hub.hook(id, body('PermissionRequest', claude));
		expect(await client.request('send', { sessionId: id, text: '/btw is this command safe?' })).toMatchObject({ ok: true });
		expect(asideItems(client, id)).toMatchObject([{ question: 'is this command safe?', status: 'asking' }]);
		expect(client.state(id)).toBe('needs_approval');
	});

	test('a session that has sent Claude nothing yet asks without a conversation, and a failure shows as the answer', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		await client.ok('send', { sessionId: id, text: '/btw what is 2 + 2?' });
		await untilRealTime(() => asides.length === 1);
		expect(asides[0]).toMatchObject({ conversation: null });
		asides[0]!.answer({ status: 'failed', text: 'API Error: 529 Overloaded' });
		await untilRealTime(() => asideItems(client, id).length === 2);
		expect(asideItems(client, id)[1]).toMatchObject({ status: 'failed', text: 'API Error: 529 Overloaded' });
	});

	test('a /btw without a question is refused and leaves the chat as it was', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		expect(await client.request('send', { sessionId: id, text: '/btw   ' })).toMatchObject({ ok: false, error: { code: 'bad_message', message: expect.stringContaining('Type a question after /btw') } });
		expect(asideItems(client, id)).toEqual([]);
		expect(asides).toEqual([]);
	});

	test('/btw behind an image goes to Claude Code as plain text, and /btwx is another command', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const sent = client.request('send', { sessionId: id, text: '/btw what is this?', images: [{ type: 'image/png', data: Buffer.from('a screenshot').toString('base64') }] });
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #1] /btw what is this?' }));
		expect(await sent).toMatchObject({ ok: true });
		expect(await client.request('send', { sessionId: id, text: '/btwx' })).toMatchObject({ ok: true });
		expect(fake.of('submit').map((call) => call[1])).toEqual(['/btw what is this?', '/btwx']);
		expect(asides).toEqual([]);
	});

	test('the answer to a question asked before a /clear stays out of the conversation that follows', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		await client.ok('send', { sessionId: id, text: '/btw what changed?' });
		await untilRealTime(() => asides.length === 1);
		const fresh = randomUUID();
		await hub.hook(id, body('SessionStart', fresh, { source: 'clear' }));
		const opened = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		expect(opened.chat).toEqual([]);
		asides[0]!.answer({ status: 'answered', text: 'Nothing.' });
		await vi.advanceTimersByTimeAsync(0);
		await new Promise((resolve) => setImmediate(resolve));
		expect(asideItems(client, id)).toHaveLength(1);
	});
});

describe('send', () => {
	test('pastes 2 s after SessionStart and resolves once the prompt hook confirms the text', async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		await hub.hook(id, body('SessionStart', claude));
		let response: Response | undefined;
		void client.request('send', { sessionId: id, text: 'hello "there"\nline two' }).then((r) => (response = r));
		await vi.advanceTimersByTimeAsync(1999);
		expect(fake.of('submit')).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, 'hello "there"\nline two']]);
		await vi.advanceTimersByTimeAsync(1000);
		expect(response).toBeUndefined();
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hello "there"\nline two' }));
		await untilRealTime(() => response !== undefined);
		expect(response).toMatchObject({ ok: true });
	});

	test('resolves when the prompt hook carries the text without its trailing whitespace, which Claude Code trims', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const sent = client.request('send', { sessionId: id, text: '  keep the leading spaces\n\nbut not these  \n' });
		await vi.advanceTimersByTimeAsync(0);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '  keep the leading spaces\n\nbut not these' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('gives Claude Code 5 s to confirm counted from the end of typing, however long a message takes to type', async () => {
		const client = await startHub(fakeTmux([], 8000));
		const { id, claude } = await ready(client);
		const sent = client.request('send', { sessionId: id, text: 'a long message' });
		await vi.advanceTimersByTimeAsync(12_000);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'a long message' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('waits for SessionStart and gives up with not_ready after 30 s', async () => {
		const client = await startHub();
		const { id } = await start(client);
		const sent = client.request('send', { sessionId: id, text: 'hello' });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await sent).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(fake.of('submit')).toEqual([]);
	});

	test('a SessionStart that arrives while send waits lets the paste go 2 s later', async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		const sent = client.request('send', { sessionId: id, text: 'hello' });
		await vi.advanceTimersByTimeAsync(10_000);
		await hub.hook(id, body('SessionStart', claude));
		await vi.advanceTimersByTimeAsync(1999);
		expect(fake.of('submit')).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, 'hello']]);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hello' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('fails with not_delivered when no prompt with the same text arrives within 5 s', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const sent = client.request('send', { sessionId: id, text: 'hello' });
		await vi.advanceTimersByTimeAsync(0);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'something else' }));
		await vi.advanceTimersByTimeAsync(5000);
		expect(await sent).toMatchObject({ ok: false, error: { code: 'not_delivered' } });
	});

	test('refuses with not_ready while the session waits for an approval', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		void hub.hook(id, body('PermissionRequest', claude));
		expect(await client.request('send', { sessionId: id, text: 'hello' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(fake.of('submit')).toEqual([]);
	});

	test.each(['/compact', '! echo bm-ok'])('%s resolves right after the paste, because it may fire no prompt hook', async (text) => {
		const client = await startHub();
		const { id } = await ready(client);
		expect(await client.request('send', { sessionId: id, text })).toMatchObject({ ok: true });
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, text]]);
	});

	test('saves the images of a message where only you can read them, pastes their paths, and resolves once the prompt hook shows them as images', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const png = Buffer.from('a screenshot');
		const sent = client.request('send', { sessionId: id, text: 'What is wrong here?', images: [{ type: 'image/png', data: png.toString('base64') }, { type: 'image/jpeg', data: Buffer.from('a photo').toString('base64') }] });
		await untilRealTime(() => fake.of('submit').length === 1);
		const [target, text, paths] = fake.of('submit')[0] as [string, string, string[]];
		expect([target, text]).toEqual([`orfoni-${id}`, 'What is wrong here?']);
		expect(paths).toEqual([expect.stringMatching(/^.*\/uploads\/[^/]+\.png$/), expect.stringMatching(/^.*\/uploads\/[^/]+\.jpg$/)]);
		expect(paths[0]!.startsWith(join(dir, 'uploads'))).toBe(true);
		expect(readFileSync(paths[0]!)).toEqual(png);
		expect(statSync(paths[0]!).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, 'uploads')).mode & 0o777).toBe(0o700);
		// Claude Code numbers the images of a session on from the ones it took before.
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #3] [Image #4] What is wrong here?' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('a message of images alone resolves on the images, and one whose images did not arrive as images is not delivered', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const image = { type: 'image/png' as const, data: Buffer.from('x').toString('base64') };
		const alone = client.request('send', { sessionId: id, text: '', images: [image] });
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #1]' }));
		expect(await alone).toMatchObject({ ok: true });
		const lost = client.request('send', { sessionId: id, text: 'and this?', images: [image] });
		await untilRealTime(() => fake.of('submit').length === 2);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'and this?' }));
		await vi.advanceTimersByTimeAsync(5000);
		expect(await lost).toMatchObject({ ok: false, error: { code: 'not_delivered' } });
	});

	test('a message whose images Claude Code did not attach is not delivered, with the reason', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		fake.typing.error = new AttachError('Claude Code did not attach the images within 30 s');
		const sent = await client.request('send', { sessionId: id, text: 'hi', images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }] });
		expect(sent).toMatchObject({ ok: false, error: { code: 'not_delivered', message: 'Claude Code did not attach the images within 30 s' } });
	});

	test('uploads older than a day, PDFs in their folders too, are removed when the next upload arrives', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		mkdirSync(join(dir, 'uploads'), { recursive: true });
		writeFileSync(join(dir, 'uploads', 'old.png'), 'old');
		utimesSync(join(dir, 'uploads', 'old.png'), new Date(T0 - 25 * 3600_000), new Date(T0 - 25 * 3600_000));
		writeFileSync(join(dir, 'uploads', 'recent.png'), 'recent');
		utimesSync(join(dir, 'uploads', 'recent.png'), new Date(T0 - 23 * 3600_000), new Date(T0 - 23 * 3600_000));
		mkdirSync(join(dir, 'uploads', 'old-pdf'));
		writeFileSync(join(dir, 'uploads', 'old-pdf', 'a.pdf'), 'old');
		utimesSync(join(dir, 'uploads', 'old-pdf'), new Date(T0 - 25 * 3600_000), new Date(T0 - 25 * 3600_000));
		const sent = client.request('send', { sessionId: id, text: 'hi', images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }] });
		await untilRealTime(() => fake.of('submit').length === 1);
		expect(readdirSync(join(dir, 'uploads'))).not.toContain('old.png');
		expect(readdirSync(join(dir, 'uploads'))).not.toContain('old-pdf');
		expect(readdirSync(join(dir, 'uploads'))).toContain('recent.png');
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #1] hi' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('saves each file of a message under its name in a folder of its own, mentions it ahead of the text, and resolves once the prompt hook shows the message', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const pdf = Buffer.from('%PDF-1.4 a report');
		const notes = Buffer.from('# Plan\n');
		const sent = client.request('send', {
			sessionId: id,
			text: 'What does it say?',
			images: [],
			documents: [
				{ name: 'Report (final) März.pdf', data: pdf.toString('base64') },
				{ name: 'notes.md', data: notes.toString('base64') },
			],
		});
		await untilRealTime(() => fake.of('submit').length === 1);
		const [target, text] = fake.of('submit')[0] as [string, string];
		expect(fake.of('submit')[0]).toHaveLength(2);
		expect(target).toBe(`orfoni-${id}`);
		const [, path, notesPath] = /^@(\S+) @(\S+) What does it say\?$/.exec(text)!;
		expect(path).toMatch(new RegExp(`^${join(dir, 'uploads')}/[0-9a-f-]{36}/Report_\\(final\\)_März\\.pdf$`));
		expect(notesPath).toMatch(new RegExp(`^${join(dir, 'uploads')}/[0-9a-f-]{36}/notes\\.md$`));
		expect(readFileSync(path!)).toEqual(pdf);
		expect(readFileSync(notesPath!)).toEqual(notes);
		expect(statSync(path!).mode & 0o777).toBe(0o600);
		expect(statSync(join(path!, '..')).mode & 0o777).toBe(0o700);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: text }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('a PDF alone goes with a space after its mention, behind the images of the message', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const pdf = { name: 'a.pdf', data: Buffer.from('%PDF').toString('base64') };
		const sent = client.request('send', { sessionId: id, text: '', images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }], documents: [pdf, { ...pdf, name: 'b.pdf' }] });
		await untilRealTime(() => fake.of('submit').length === 1);
		const [, text, paths] = fake.of('submit')[0] as [string, string, string[]];
		expect(paths).toEqual([expect.stringMatching(/\/uploads\/[^/]+\.png$/)]);
		expect(text).toMatch(/^@\S+\/a\.pdf @\S+\/b\.pdf $/);
		// Claude Code trims the space off the end of the message.
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: `[Image #1] ${text.trimEnd()}` }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('a file keeps the letters, digits and punctuation an @ mention takes, and its own extension', () => {
		expect(documentName('Rechnung März (2).pdf')).toBe('Rechnung_März_(2).pdf');
		expect(documentName('q3+q4,final.PDF')).toBe('q3+q4,final.PDF');
		expect(documentName('Meeting notes.md')).toBe('Meeting_notes.md');
		expect(documentName('logs.tar.gz')).toBe('logs.tar.gz');
		expect(documentName('Makefile')).toBe('Makefile');
		expect(documentName('a "quoted" \\ name\t.pdf')).toBe('a_quoted_name_.pdf');
		expect(documentName('../../etc/passwd')).toBe('etc_passwd');
		expect(documentName('.env')).toBe('env');
		expect(documentName('...')).toBe('file');
		expect(documentName(`${'x'.repeat(300)}.docx`)).toBe(`${'x'.repeat(100)}.docx`);
	});

	test('a message with a PDF to an offline session resumes claude without a prompt and types the message once it has started', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		const sent = client.request('send', { sessionId: id, text: 'read this', images: [], documents: [{ name: 'a.pdf', data: Buffer.from('%PDF').toString('base64') }] });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession')[1]![3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings]);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await vi.advanceTimersByTimeAsync(2000);
		await untilRealTime(() => fake.of('submit').length === 1);
		const text = fake.of('submit')[0]![1] as string;
		expect(text).toMatch(/^@\S+\/a\.pdf read this$/);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: text }));
		expect(await sent).toMatchObject({ ok: true });
	});

	// Claude Code attaches an image only from a paste, which a prompt given on its command line is not.
	test('a message with images to an offline session resumes claude without a prompt and pastes the message once it has started', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		const sent = client.request('send', { sessionId: id, text: 'continue with this', images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }] });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession')[1]![3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings]);
		expect(fake.of('submit')).toEqual([]);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await vi.advanceTimersByTimeAsync(2000);
		await untilRealTime(() => fake.of('submit').length === 1);
		expect(fake.of('submit')[0]!.slice(0, 2)).toEqual([`orfoni-${id}`, 'continue with this']);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #1] continue with this' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	// Claude Code runs its SessionEnd hook while it exits, which can take until after the next Claude Code of the session has started.
	test('a SessionEnd that arrives while the next Claude Code starts comes from the one before, and the new one takes the message', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude } = await ready(client);
		await client.ok('stopSession', { sessionId: id });
		const sent = client.request('send', { sessionId: id, text: 'and now?', images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }] });
		await untilRealTime(() => fake.of('newSession').length === 2);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'other' }));
		expect(client.state(id)).toBe('offline');
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		expect(client.state(id)).toBe('idle');
		await vi.advanceTimersByTimeAsync(2000);
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: '[Image #1] and now?' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('a message to an offline session resumes claude with the message as its prompt', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		expect(client.state(id)).toBe('offline');
		let response: Response | undefined;
		void client.request('send', { sessionId: id, text: 'continue' }).then((r) => (response = r));
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession')[1]).toEqual([`orfoni-${id}`, PROJECT, { ORFONI_SESSION: id, CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, ['claude', `--resume=${claude}`, '--settings', settings, '--', 'continue']]);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'continue' }));
		await untilRealTime(() => response !== undefined);
		expect(response).toMatchObject({ ok: true });
		expect(fake.of('submit')).toEqual([]);
	});

	test('a message to an offline session that never had a conversation starts a new one, because --resume would find nothing and the old ID is taken', async () => {
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		void client.request('send', { sessionId: id, text: 'hello' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		const command = fake.of('newSession')[1]?.[3] as string[];
		const fresh = command[1]?.match(/^--session-id=(.+)$/)?.[1];
		expect(fresh).toMatch(UUID);
		expect(fresh).not.toBe(claude);
		expect(command).toEqual(['claude', `--session-id=${fresh}`, '--settings', settings, '--', 'hello']);
		expect(history).toContainEqual({ claudeSessionId: claude, projectDir: PROJECT });
	});

	test('an unknown session fails with not_found', async () => {
		const client = await startHub();
		expect(await client.request('send', { sessionId: 'nope' as SessionId, text: 'hi' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});
});

describe('a plan for your comments', () => {
	const planFile = (claude: string) => `/root/.claude/plans/${claude}-drafts/plan-for-review.md`;
	const plans = (chat: ChatItem[]) => chat.flatMap((item) => (item.kind === 'plan' ? [item] : []));
	const wrote = (id: string, claude: ClaudeSessionId, plan: string) => hub.hook(id as SessionId, body('PostToolUse', claude, { tool_name: 'Write', tool_use_id: 'toolu_plan', tool_input: { file_path: planFile(claude), content: plan }, tool_response: { type: 'create' } }));

	async function planned(client: TestClient) {
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'plan it' }));
		await wrote(id, claude, '1. Go');
		await hub.hook(id, body('Stop', claude, { last_assistant_message: 'The plan is ready.' }));
		return { id, claude, card: plans(client.chat(id)).at(-1)! };
	}

	test('shows as a card that starts it the way Start in the terminal does', async () => {
		const client = await startHub();
		const { id, claude, card } = await planned(client);
		expect(card).toEqual({ kind: 'plan', requestId: expect.any(String), plan: '1. Go', status: 'pending', review: true });
		const decided = client.request('decide', { requestId: card.requestId, decision: { type: 'approve_plan' } });
		await untilRealTime(() => fake.of('submit').length === 1);
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, 'Start the plan']]);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Start the plan' }));
		expect(await decided).toMatchObject({ ok: true, result: { outcome: 'approved' } });
		expect(plans(client.chat(id)).at(-1)).toEqual({ ...card, status: 'approved' });
		expect(await client.request('decide', { requestId: card.requestId, decision: { type: 'approve_plan' } })).toMatchObject({ ok: false, error: { code: 'already_resolved' } });
	});

	test('takes a comment, which leaves it open, and refuses an empty one and other answers', async () => {
		const client = await startHub();
		const { id, claude, card } = await planned(client);
		const decide = (decision: Params<'decide'>['decision']) => client.request('decide', { requestId: card.requestId, decision });
		expect(await decide({ type: 'reject_plan' })).toMatchObject({ ok: false, error: { code: 'bad_message' } });
		expect(await decide({ type: 'allow' })).toMatchObject({ ok: false, error: { code: 'wrong_decision' } });
		const decided = decide({ type: 'reject_plan', feedback: 'shorter' });
		await untilRealTime(() => fake.of('submit').length === 1);
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, 'On the plan: shorter']]);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'On the plan: shorter' }));
		expect(await decided).toMatchObject({ ok: true, result: { outcome: 'rejected' } });
		expect(plans(client.chat(id))).toEqual([card]);
	});

	test('one from before the hub started shows when you open the session, and takes your answer', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const at = (seconds: number) => new Date(T0 - 60_000 + seconds * 1000).toISOString();
		transcripts.set(claude, [
			{ type: 'user', uuid: 'u1', timestamp: at(0), message: { role: 'user', content: 'plan it' } },
			{ type: 'assistant', uuid: 'a1', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_plan', name: 'Write', input: { file_path: planFile(claude), content: '1. Go' } }] } },
			{ type: 'user', uuid: 'u2', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_plan', content: 'File created' }] } },
		] as unknown as SessionMessage[]);
		const { chat } = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		const [card] = plans(chat);
		expect(card).toMatchObject({ plan: '1. Go', status: 'pending' });
		const decided = client.request('decide', { requestId: card!.requestId, decision: { type: 'approve_plan' } });
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Start the plan' }));
		expect(await decided).toMatchObject({ ok: true });
		expect(plans(client.chat(id))).toEqual([{ ...card, status: 'approved' }]);
		const reopened = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		expect(plans(reopened.chat)).toEqual([{ ...card, status: 'approved' }]);
	});

	// Claude can carry a plan out with shell commands alone, which the hub cannot tell from looking something up. Claude Code notes in the transcript, just after the turn, whether the plan still waits.
	test.each([[false, 'approved'], [true, 'pending']] as const)('after a turn of yours that Claude Code notes with isWaiting %s it is %s', async (waits, status) => {
		const client = await startHub();
		const { id, claude, card } = await planned(client);
		const note = (value: boolean) => JSON.stringify({ type: 'system', subtype: 'informational', content: '', pluginRow: { plugin: 'cc-plugin-plan', name: 'state:kept', data: { key: 'isWaiting', value } } });
		const path = join(dir, `${claude}.jsonl`);
		writeFileSync(path, `${note(true)}\n`);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'go' }));
		await hub.hook(id, body('PostToolUse', claude, { tool_name: 'Bash', tool_use_id: 'toolu_run', tool_input: { command: 'mkdir demo' }, tool_response: {} }));
		await hub.hook(id, body('Stop', claude, { transcript_path: path, last_assistant_message: 'Done.' }));
		expect(plans(client.chat(id)).at(-1)).toEqual(card);
		writeFileSync(path, `${note(true)}\n${note(waits)}\n${JSON.stringify({ type: 'system', subtype: 'away_summary' })}\n`);
		for (let step = 0; step < 30; step++) {
			await vi.advanceTimersByTimeAsync(100);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await untilRealTime(() => waits || plans(client.chat(id)).at(-1)?.status === status);
		expect(plans(client.chat(id)).at(-1)).toEqual({ ...card, status });
		const reopened = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		expect(plans(reopened.chat)).toEqual([{ ...card, status }]);
	});

	// While the card in the terminal is open for a comment, Claude Code takes what the hub types as one.
	test('a message that reaches Claude as a comment on the plan counts as delivered', async () => {
		const client = await startHub();
		const { id, claude } = await planned(client);
		const sent = client.request('send', { sessionId: id, text: 'hello' });
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'On the plan: hello' }));
		expect(await sent).toMatchObject({ ok: true });
	});
});

test('a hook the hub takes later than it came counts from when it came, so the chat shows nothing twice', async () => {
	const client = await startHub();
	const { id, claude } = await ready(client);
	const cameAt = Date.now();
	transcripts.set(claude, [{ type: 'assistant', uuid: 'a1', timestamp: new Date(cameAt + 500).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'pong' }] } }] as unknown as SessionMessage[]);
	await vi.advanceTimersByTimeAsync(40_000);
	await hub.hook(id, body('MessageDisplay', claude, { index: 0, final: true, delta: 'pong' }), undefined, cameAt);
	const { chat } = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
	expect(chat.map((item) => item.kind === 'assistant' && item.text)).toEqual(['pong']);
});

test('a request answered in the terminal before the hub could take it does not stay open', async () => {
	const client = await startHub();
	const { id, claude } = await ready(client);
	void hub.hook(id, body('PermissionRequest', claude, { tool_name: 'Bash', tool_input: { command: 'ls' } }), AbortSignal.abort());
	const { chat } = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
	expect(chat.filter((item) => item.kind === 'approval' && item.status === 'pending')).toEqual([]);
	const sessions = (await client.ok('listSessions')) as { id: string; state: string }[];
	expect(sessions.find((session) => session.id === id)!.state).not.toBe('needs_approval');
});

describe('requests', () => {
	test('a PermissionRequest shows an approval and holds the hook until a client allows it', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'write' }));
		let answer: unknown;
		void hub.hook(id, body('PermissionRequest', claude)).then((r) => (answer = r));
		const approval = client.chat(id).at(-1);
		expect(approval).toEqual({
			kind: 'approval',
			requestId: expect.any(String),
			toolName: 'Write',
			input: { file_path: '/var/tmp/claude-0/orfoni-spike-tui/a.txt', content: 'hi' },
			status: 'pending',
		});
		expect(client.state(id)).toBe('needs_approval');
		await vi.advanceTimersByTimeAsync(60_000);
		expect(answer).toBeUndefined();
		if (approval?.kind !== 'approval') throw new Error('expected an approval');

		expect(await client.request('decide', { requestId: approval.requestId, decision: { type: 'allow' } })).toMatchObject({ ok: true, result: { outcome: 'allowed' } });
		await untilRealTime(() => answer !== undefined);
		expect(answer).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
		expect(client.chat(id).at(-1)).toEqual({ ...approval, status: 'allowed' });
		expect(client.state(id)).toBe('working');
	});

	test('a second answer gets already_resolved, and unknown or mismatched answers are refused', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		void hub.hook(id, body('PermissionRequest', claude));
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		const { requestId } = approval;
		expect(await other.request('decide', { requestId, decision: { type: 'approve_plan' } })).toMatchObject({ ok: false, error: { code: 'wrong_decision' } });
		expect(await client.request('decide', { requestId, decision: { type: 'deny', message: 'no' } })).toMatchObject({ ok: true });
		expect(await other.request('decide', { requestId, decision: { type: 'allow' } })).toMatchObject({ ok: false, error: { code: 'already_resolved' } });
		expect(other.chat(id).at(-1)).toEqual({ ...approval, status: 'denied' });
		expect(await client.request('decide', { requestId: 'nope' as typeof requestId, decision: { type: 'allow' } })).toMatchObject({
			ok: false,
			error: { code: 'not_found' },
		});
	});

	test('an approval answered in the terminal is withdrawn when its tool finishes', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('PreToolUse', claude, { tool_input: writeInput }));
		const held = hub.hook(id, body('PermissionRequest', claude));
		await hub.hook(id, body('PostToolUse', claude));
		expect(await held).toEqual({});
		const items = client.chat(id);
		expect(items.findLast((item) => item.kind === 'approval')).toMatchObject({ status: 'withdrawn' });
		expect(items.at(-1)).toMatchObject({ kind: 'tool', toolUseId: 'toolu_01MHahXwmuBpNF9kekcYPmZe', status: 'done' });
		expect(client.state(id)).toBe('working');
	});

	test('a request whose hook Claude Code kills, as it does when the terminal answers No or Escape, is withdrawn and the session takes messages again', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'write' }));
		const connection = new AbortController();
		void hub.hook(id, body('PermissionRequest', claude), connection.signal);
		expect(client.state(id)).toBe('needs_approval');
		connection.abort();
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'approval', status: 'withdrawn' });
		expect(client.state(id)).toBe('idle');
		const sent = client.request('send', { sessionId: id, text: 'try something else' });
		await vi.advanceTimersByTimeAsync(0);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'try something else' }));
		expect(await sent).toMatchObject({ ok: true });
	});

	test('a closed connection after a decision changes nothing', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const connection = new AbortController();
		void hub.hook(id, body('PermissionRequest', claude), connection.signal);
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await client.ok('decide', { requestId: approval.requestId, decision: { type: 'allow' } });
		connection.abort();
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'approval', status: 'allowed' });
		expect(client.state(id)).toBe('working');
	});

	test('a request from a subagent is withdrawn when that subagent tool finishes, though subagent tools stay out of the chat', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const subagent = { agent_id: 'agent-7', tool_use_id: 'toolu_sub', tool_input: writeInput };
		await hub.hook(id, body('PreToolUse', claude, subagent));
		const held = hub.hook(id, body('PermissionRequest', claude));
		await hub.hook(id, body('PostToolUse', claude, subagent));
		expect(await held).toEqual({});
		expect(client.chat(id).findLast((item) => item.kind === 'approval')).toMatchObject({ status: 'withdrawn' });
		expect(client.chat(id).some((item) => item.kind === 'tool')).toBe(false);
	});

	test('parallel calls of one tool link each request to the call with the same input', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('PreToolUse', claude, { tool_use_id: 'toolu_a', tool_input: writeInput }));
		await hub.hook(id, body('PreToolUse', claude, { tool_use_id: 'toolu_b', tool_input: { ...writeInput, content: 'other' } }));
		void hub.hook(id, body('PermissionRequest', claude));
		await hub.hook(id, body('PostToolUse', claude, { tool_use_id: 'toolu_b' }));
		expect(client.chat(id).findLast((item) => item.kind === 'approval')).toMatchObject({ status: 'pending' });
		await hub.hook(id, body('PostToolUse', claude, { tool_use_id: 'toolu_a' }));
		expect(client.chat(id).findLast((item) => item.kind === 'approval')).toMatchObject({ status: 'withdrawn' });
	});

	test('requests for two identical calls link to the oldest call that has no request yet', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('PreToolUse', claude, { tool_use_id: 'toolu_a', tool_input: writeInput }));
		await hub.hook(id, body('PreToolUse', claude, { tool_use_id: 'toolu_b', tool_input: writeInput }));
		const first = hub.hook(id, body('PermissionRequest', claude));
		const second = hub.hook(id, body('PermissionRequest', claude));
		const [a, b] = client.chat(id).filter((item) => item.kind === 'approval');
		await hub.hook(id, body('PostToolUse', claude, { tool_use_id: 'toolu_a' }));
		expect(await first).toEqual({});
		expect(client.chat(id).filter((item) => item.kind === 'approval').at(-1)).toEqual({ ...a, status: 'withdrawn' });
		await hub.hook(id, body('PostToolUse', claude, { tool_use_id: 'toolu_b' }));
		expect(await second).toEqual({});
		expect(client.chat(id).filter((item) => item.kind === 'approval').at(-1)).toEqual({ ...b, status: 'withdrawn' });
	});

	const deleteArtifact = { tool_name: 'mcp__claude-artifacts__delete_artifact', tool_input: { slug: '00000000-0000-4000-8000-000000000000', artifact_title: 'orfoni probe' }, permission_suggestions: [] };

	function latest(client: TestClient, id: SessionId, requestId: string): ChatItem | undefined {
		return client.chat(id).findLast((item) => 'requestId' in item && item.requestId === requestId);
	}

	test('an approval whose dialog opens on No, as deleting an artifact does, is left to the terminal, and the hub refuses to allow it', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		fake.screens.set(`orfoni-${id}`, screen('dialog-opens-on-no'));
		await hub.hook(id, body('PreToolUse', claude, deleteArtifact));
		let answer: unknown;
		const held = hub.hook(id, body('PermissionRequest', claude, deleteArtifact)).then((r) => (answer = r));
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await untilRealTime(() => client.chat(id).length > 0 && 'terminalOnly' in (client.chat(id).at(-1) ?? {}));
		expect(client.chat(id).at(-1)).toEqual({ ...approval, terminalOnly: true });
		expect(fake.of('capturePane')).toEqual([[`orfoni-${id}`]]);
		expect(await client.request('decide', { requestId: approval.requestId, decision: { type: 'allow' } })).toMatchObject({ ok: false, error: { code: 'wrong_decision' } });
		expect(client.state(id)).toBe('needs_approval');
		expect(answer).toBeUndefined();
		await hub.hook(id, body('PostToolUse', claude, deleteArtifact));
		expect(await held).toEqual({});
		expect(latest(client, id, approval.requestId)).toEqual({ ...approval, terminalOnly: true, status: 'withdrawn' });
	});

	test('the dialog of a request behind another is read once the one before it closes', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		fake.screens.set(`orfoni-${id}`, screen('dialog-opens-on-yes'));
		void hub.hook(id, body('PermissionRequest', claude));
		void hub.hook(id, body('PermissionRequest', claude, deleteArtifact));
		const [write, remove] = client.chat(id).filter((item) => item.kind === 'approval');
		if (!write || !remove) throw new Error('expected two approvals');
		await untilRealTime(() => fake.of('capturePane').length === 1);
		fake.screens.set(`orfoni-${id}`, screen('dialog-opens-on-no'));
		await client.ok('decide', { requestId: write.requestId, decision: { type: 'allow' } });
		await vi.advanceTimersByTimeAsync(300);
		await untilRealTime(() => latest(client, id, remove.requestId)?.kind === 'approval' && 'terminalOnly' in (latest(client, id, remove.requestId) ?? {}));
		expect(latest(client, id, write.requestId)).toEqual({ ...write, status: 'allowed' });
		expect(latest(client, id, remove.requestId)).toEqual({ ...remove, terminalOnly: true });
		expect(fake.of('capturePane')).toHaveLength(2);
	});

	test('an approval whose dialog does not show within a second keeps Allow', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		void hub.hook(id, body('PermissionRequest', claude));
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await step(1500);
		const reads = fake.of('capturePane').length;
		expect(reads).toBeGreaterThan(5);
		await step(1000);
		expect(fake.of('capturePane')).toHaveLength(reads);
		expect(latest(client, id, approval.requestId)).toEqual(approval);
		expect(await client.request('decide', { requestId: approval.requestId, decision: { type: 'allow' } })).toMatchObject({ ok: true });
	});

	test('a question and a plan need an answer', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const held = hub.hook(id, body('PermissionRequest-AskUserQuestion', claude));
		expect(client.state(id)).toBe('needs_answer');
		const question = client.chat(id).at(-1);
		if (question?.kind !== 'question') throw new Error('expected a question');
		await client.ok('decide', { requestId: question.requestId, decision: { type: 'answer', answers: { 'Which color do you prefer?': 'Blue' } } });
		expect(await held).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow', updatedInput: { answers: { 'Which color do you prefer?': 'Blue' } } } } });
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'question', status: 'answered' });
	});
});

describe('viewing', () => {
	test('a turn that ends while a client has the session open is idle, and answered after it opened another session', async () => {
		const client = await startHub();
		const first = await ready(client);
		await client.ok('openSession', { sessionId: first.id });
		await hub.hook(first.id, body('UserPromptSubmit', first.claude, { prompt: 'one' }));
		await hub.hook(first.id, body('Stop', first.claude));
		expect(client.state(first.id)).toBe('idle');

		const second = await start(client);
		await client.ok('openSession', { sessionId: second.id });
		await hub.hook(first.id, body('UserPromptSubmit', first.claude, { prompt: 'two' }));
		await hub.hook(first.id, body('Stop', first.claude));
		expect(client.state(first.id)).toBe('answered');
	});

	test('opening an answered session makes it idle, and a disconnect ends the viewing', async () => {
		const client = await startHub();
		const watcher = new TestClient(hub);
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'one' }));
		await hub.hook(id, body('Stop', claude));
		expect(watcher.state(id)).toBe('answered');
		await client.ok('openSession', { sessionId: id });
		expect(watcher.state(id)).toBe('idle');
		client.close();
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'two' }));
		await hub.hook(id, body('Stop', claude));
		expect(watcher.state(id)).toBe('answered');
	});
});

describe('markUnread', () => {
	test('marks a session the app has open unread, and opening it again reads it', async () => {
		const client = await startHub();
		const watcher = new TestClient(hub);
		const { id, claude } = await ready(client);
		await client.ok('openSession', { sessionId: id });
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'one' }));
		await hub.hook(id, body('Stop', claude));
		expect(watcher.state(id)).toBe('idle');
		await client.ok('markUnread', { sessionId: id });
		expect(watcher.state(id)).toBe('answered');
		await client.ok('openSession', { sessionId: id });
		expect(watcher.state(id)).toBe('idle');
	});

	test('refuses a session that works', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'one' }));
		expect(await client.request('markUnread', { sessionId: id })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
	});
});

describe('summaries', () => {
	test('a turn that ends is summarized from the conversation, and every client sees the summary on the session', async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'write the notes' }));
		await hub.hook(id, body('MessageDisplay', claude, { delta: 'The notes are in notes.md.' }));
		vi.setSystemTime(T0 + 10_000);
		await hub.hook(id, body('Stop', claude, { last_assistant_message: 'The notes are in notes.md.' }));
		await untilRealTime(() => other.session(id)?.summary !== null);
		expect(summaryPrompts).toHaveLength(1);
		for (const text of ['write the notes', 'The notes are in notes.md.', 'proj']) expect(summaryPrompts[0]).toContain(text);
		const summary = { about: 'About #1', status: 'Status #1', at: T0 + 10_000 };
		expect(other.session(id)).toMatchObject({ state: 'answered', summary });
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id, summary })]);
	});

	test('a session that starts waiting for an approval is summarized', async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'write a.txt' }));
		void hub.hook(id, body('PermissionRequest', claude));
		await untilRealTime(() => client.session(id)?.summary !== null);
		expect(summaryPrompts[0]).toContain('write a.txt');
	});

	test('turns that end within 20 s of a summary get one more summary, 20 s after it', async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const { id, claude } = await ready(client);
		for (const prompt of ['one', 'two', 'three']) {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt }));
			await hub.hook(id, body('Stop', claude));
			await vi.advanceTimersByTimeAsync(5000);
		}
		expect(summaryPrompts).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(5000);
		await untilRealTime(() => summaryPrompts.length === 2);
		expect(summaryPrompts[1]).toContain('three');
	});

	test('a new conversation after /clear drops the summary of the old one', async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		await untilRealTime(() => client.session(id)?.summary !== null);
		await hub.hook(id, body('SessionStart', '9b0c5d0e-0000-4000-8000-000000000001', { source: 'clear' }));
		expect(client.session(id)?.summary).toBeNull();
	});

	test('without a key sessions keep working, summaries stay null, and the hub says so once', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		for (const prompt of ['one', 'two']) {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt }));
			await hub.hook(id, body('Stop', claude));
			await vi.advanceTimersByTimeAsync(20_000);
		}
		expect(client.session(id)).toMatchObject({ state: 'answered', summary: null });
		expect(logs).toEqual([expect.stringContaining('no key in tests')]);
	});
});

// The hooks Claude Code 2.1.312 sends for one TaskCreate call and one TaskUpdate call.
async function createTask(id: SessionId, claude: ClaudeSessionId, taskId: string, subject: string, activeForm: string): Promise<void> {
	const tool_use_id = `toolu_create_${taskId}`;
	await hub.hook(id, body('PreToolUse', claude, { tool_use_id, tool_name: 'TaskCreate', tool_input: { subject, description: subject, activeForm } }));
	await hub.hook(id, body('TaskCreated', claude, { task_id: taskId, task_subject: subject, task_description: subject }));
	await hub.hook(id, body('PostToolUse', claude, { tool_use_id, tool_name: 'TaskCreate', tool_response: { task: { id: taskId, subject } } }));
}

async function updateTask(id: SessionId, claude: ClaudeSessionId, input: { taskId: string; status: string }): Promise<void> {
	const tool_use_id = `toolu_update_${randomUUID()}`;
	await hub.hook(id, body('PreToolUse', claude, { tool_use_id, tool_name: 'TaskUpdate', tool_input: input }));
	await hub.hook(id, body('PostToolUse', claude, { tool_use_id, tool_name: 'TaskUpdate', tool_response: { success: true, taskId: input.taskId, updatedFields: ['status'] } }));
}

// Claude Code 2.1.312 keeps a session's task list as one file per task, and clears a finished list by deleting the files.
function writeTasks(claude: string, tasks: { id: string; subject: string; activeForm: string; status: string }[]): void {
	const folder = join(dir, 'home/.claude/tasks', claude);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, '.lock'), '');
	for (const name of readdirSync(folder)) if (name.endsWith('.json')) rmSync(join(folder, name));
	for (const task of tasks) writeFileSync(join(folder, `${task.id}.json`), JSON.stringify({ ...task, description: task.subject, blocks: [], blockedBy: [] }, null, 2));
}

describe('task list', () => {
	test('a session that never creates a task shows no task list and no task progress', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		expect(client.session(id)).toMatchObject({ state: 'answered', taskList: null, tasks: null });
	});

	test('every client sees the task list from the task hooks and the TaskCreate and TaskUpdate calls, with its progress, and /clear takes both away', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		await createTask(id, claude, '1', 'Read the notes', 'Reading the notes');
		await createTask(id, claude, '2', 'Write the summary', 'Writing the summary');
		await updateTask(id, claude, { taskId: '1', status: 'in_progress' });
		expect(other.session(id)).toMatchObject({
			taskList: [
				{ id: '1', subject: 'Read the notes', status: 'in_progress', activeForm: 'Reading the notes' },
				{ id: '2', subject: 'Write the summary', status: 'pending', activeForm: 'Writing the summary' },
			],
			tasks: { done: 0, total: 2 },
		});
		await updateTask(id, claude, { taskId: '1', status: 'completed' });
		await hub.hook(id, body('TaskCompleted', claude, { task_id: '1', task_subject: 'Read the notes' }));
		const taskList = [
			{ id: '1', subject: 'Read the notes', status: 'completed', activeForm: 'Reading the notes' },
			{ id: '2', subject: 'Write the summary', status: 'pending', activeForm: 'Writing the summary' },
		];
		expect(other.session(id)).toMatchObject({ taskList, tasks: { done: 1, total: 2 } });
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id, taskList, tasks: { done: 1, total: 2 } })]);
		await hub.hook(id, body('SessionStart', '9b0c5d0e-0000-4000-8000-000000000001', { source: 'clear' }));
		expect(other.session(id)).toMatchObject({ taskList: null, tasks: null });
	});

	test('a task hook or update that repeats what the list says tells no client', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await createTask(id, claude, '1', 'Read the notes', 'Reading the notes');
		await updateTask(id, claude, { taskId: '1', status: 'completed' });
		const updates = () => client.messages.filter((message) => message.type === 'sessionUpdated').length;
		const before = updates();
		await hub.hook(id, body('TaskCompleted', claude, { task_id: '1', task_subject: 'Read the notes' }));
		await updateTask(id, claude, { taskId: '1', status: 'completed' });
		await hub.hook(id, body('TaskCreated', claude, { task_id: '1', task_subject: 'Read the notes' }));
		expect(updates()).toBe(before);
	});

	test("once a task call ends the list is what Claude Code's task files say, so a task the hub never saw created has its name", async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		writeTasks(claude, [
			{ id: '1', subject: 'Read the notes', activeForm: 'Reading the notes', status: 'completed' },
			{ id: '2', subject: 'Write the summary', activeForm: 'Writing the summary', status: 'in_progress' },
		]);
		await updateTask(id, claude, { taskId: '2', status: 'in_progress' });
		await untilRealTime(() => client.session(id)?.taskList?.length === 2);
		expect(client.session(id)).toMatchObject({
			taskList: [
				{ id: '1', subject: 'Read the notes', status: 'completed', activeForm: 'Reading the notes' },
				{ id: '2', subject: 'Write the summary', status: 'in_progress', activeForm: 'Writing the summary' },
			],
			tasks: { done: 1, total: 2 },
		});
	});

	test('a finished list that Claude Code clears five seconds later, without a hook, leaves orfoni at the next pane check', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await createTask(id, claude, '1', 'Read the notes', 'Reading the notes');
		writeTasks(claude, [{ id: '1', subject: 'Read the notes', activeForm: 'Reading the notes', status: 'completed' }]);
		await updateTask(id, claude, { taskId: '1', status: 'completed' });
		await hub.hook(id, body('Stop', claude));
		await untilRealTime(() => client.session(id)?.tasks?.done === 1);
		writeTasks(claude, []);
		await vi.advanceTimersByTimeAsync(5000);
		await untilRealTime(() => client.session(id)?.taskList === null);
		expect(client.session(id)).toMatchObject({ taskList: null, tasks: null });
	});

	test('a session that starts on a conversation with a task list, such as one orfoni takes over, shows that list', async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		writeTasks(claude, [{ id: '4', subject: 'Port the parser', activeForm: 'Porting the parser', status: 'in_progress' }]);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await untilRealTime(() => client.session(id)?.taskList != null);
		expect(client.session(id)).toMatchObject({ taskList: [{ id: '4', subject: 'Port the parser', status: 'in_progress', activeForm: 'Porting the parser' }], tasks: { done: 0, total: 1 } });
	});
});

describe('activity', () => {
	const brewing = '✽ Brewing… (2s · thinking with high effort)';
	const screen = (line: string) => `❯ write a story\n${line}\n❯\n  Haiku 5.5 | effort: high | ctx: 5%\n`;

	async function working(client: TestClient) {
		const session = await ready(client);
		await client.ok('openSession', { sessionId: session.id });
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'write a story' }));
		return session;
	}

	async function shows(client: TestClient, id: SessionId, line: string): Promise<void> {
		fake.screens.set(`orfoni-${id}`, screen(line));
		await vi.advanceTimersByTimeAsync(1000);
		await untilRealTime(() => client.session(id)?.activity?.text === line.slice(2, line.indexOf(' (')));
	}

	test('every client sees what Claude Code says it is doing, read once a second from the screen of a working session a client views, and nothing once the turn ends', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await working(client);
		await shows(other, id, brewing);
		expect(other.session(id)?.activity).toEqual({ text: 'Brewing…', details: ['thinking with high effort'] });
		await shows(other, id, '✻ Writing the story… (14s · ↓ 965 tokens · thinking with high effort)');
		const writing = { text: 'Writing the story…', details: ['↓ 965 tokens', 'thinking with high effort'] };
		expect(other.session(id)?.activity).toEqual(writing);
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id, activity: writing })]);
		expect(fake.of('capturePane')).toEqual([[`orfoni-${id}`], [`orfoni-${id}`]]);
		await hub.hook(id, body('Stop', claude));
		expect(other.session(id)).toMatchObject({ state: 'idle', activity: null });
		await vi.advanceTimersByTimeAsync(3000);
		expect(fake.of('capturePane')).toHaveLength(2);
	});

	test('a screen that shows the same activity with another glyph and time tells no client', async () => {
		const client = await startHub();
		const { id } = await working(client);
		await shows(client, id, brewing);
		const before = client.messages.length;
		fake.screens.set(`orfoni-${id}`, screen('✶ Brewing… (3s · thinking with high effort)'));
		await vi.advanceTimersByTimeAsync(2000);
		await shows(client, id, '✻ Writing the story… (14s · thinking with high effort)');
		expect(client.messages.slice(before).map((message) => message.type === 'sessionUpdated' && message.session.activity?.text)).toEqual(['Writing the story…']);
	});

	test('the screen of a session that no client views, or of one that is not working, is never read', async () => {
		const client = await startHub();
		const unviewed = await ready(client);
		await hub.hook(unviewed.id, body('UserPromptSubmit', unviewed.claude, { prompt: 'work' }));
		const idle = await ready(client);
		await client.ok('openSession', { sessionId: idle.id });
		await vi.advanceTimersByTimeAsync(5000);
		expect(fake.of('capturePane')).toEqual([]);
	});

	test('the activity goes away for every client when the last client viewing the session moves on', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id } = await working(client);
		await shows(other, id, brewing);
		client.close();
		expect(other.session(id)).toMatchObject({ state: 'working', activity: null });
	});

	test('a screen without the line, or with it in a format orfoni does not know, shows no activity and leaves the session working', async () => {
		const client = await startHub();
		const { id } = await working(client);
		await shows(client, id, brewing);
		fake.screens.set(`orfoni-${id}`, screen('⏺ Brewing in a new format'));
		await vi.advanceTimersByTimeAsync(1000);
		await untilRealTime(() => client.session(id)?.activity === null);
		expect(client.session(id)?.state).toBe('working');
	});

	test('a screen read that has not answered yet is not started again', async () => {
		const client = await startHub();
		const { id } = await working(client);
		let answer: (text: string) => void = () => {};
		const slow = new Promise<string>((resolve) => (answer = resolve));
		fake.screens.set(`orfoni-${id}`, () => slow);
		await vi.advanceTimersByTimeAsync(3000);
		expect(fake.of('capturePane')).toHaveLength(1);
		answer(screen(brewing));
		await untilRealTime(() => client.session(id)?.activity !== null);
		await vi.advanceTimersByTimeAsync(1000);
		await untilRealTime(() => fake.of('capturePane').length === 2);
	});

	test('a screen read that fails shows no activity and is logged once', async () => {
		const client = await startHub();
		const { id } = await working(client);
		fake.screens.set(`orfoni-${id}`, () => Promise.reject(new Error(`can't find pane: =orfoni-${id}:`)));
		await vi.advanceTimersByTimeAsync(3000);
		await untilRealTime(() => fake.of('capturePane').length === 3);
		expect(logs).toEqual([expect.stringContaining("can't find pane")]);
		expect(client.session(id)?.activity).toBeNull();
	});

	test('the activity is shown, never stored', async () => {
		const client = await startHub();
		const { id, claude } = await working(client);
		await shows(client, id, brewing);
		await hub.hook(id, body('TaskCreated', claude, { task_id: '1', task_subject: 'Write the story' }));
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes('Write the story'));
		expect(readFileSync(join(dir, 'state.json'), 'utf8')).not.toContain('Brewing');
	});
});

describe('memory', () => {
	async function readMemory(): Promise<void> {
		await vi.advanceTimersByTimeAsync(5000);
	}

	test('every 5 s each running session gets the memory of its pane cgroup', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		writeCgroup(1000, 300 * MB);
		await vi.advanceTimersByTimeAsync(5000);
		await untilRealTime(() => client.session(id)?.memory !== null);
		const memory = { currentBytes: 300 * MB, maxBytes: 8 * GB, oomKills: 0 };
		expect(client.session(id)?.memory).toEqual(memory);
		expect(await client.ok('listSessions', {})).toEqual([expect.objectContaining({ id, memory })]);
	});

	test('an out-of-memory kill in a session adds a notice to its chat and shows on its row', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		writeCgroup(1000, 2 * GB, 0);
		await readMemory();
		await untilRealTime(() => client.session(id)?.memory !== null);
		expect(client.chat(id)).toEqual([]);
		writeCgroup(1000, 3 * GB, 1);
		await readMemory();
		await untilRealTime(() => client.chat(id).length > 0);
		expect(client.chat(id)).toEqual([{ kind: 'notice', id: expect.any(String), text: expect.stringMatching(/out of memory/), at: expect.any(Number) }]);
		expect(client.session(id)?.memory).toEqual({ currentBytes: 3 * GB, maxBytes: 8 * GB, oomKills: 1 });
	});

	test('kills from before the hub first read a session add no notice', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		writeCgroup(1000, GB, 3);
		await readMemory();
		await untilRealTime(() => client.session(id)?.memory !== null);
		expect(client.session(id)?.memory?.oomKills).toBe(3);
		expect(client.chat(id)).toEqual([]);
	});

	test('a session whose pane is gone has no memory', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		writeCgroup(1000, GB);
		await readMemory();
		await untilRealTime(() => client.session(id)?.memory !== null);
		fake.live.delete(`orfoni-${id}`);
		await readMemory();
		await untilRealTime(() => client.session(id)?.memory === null);
		expect(client.session(id)).toMatchObject({ state: 'offline', memory: null });
	});

	test('hubStatus reports the VPS memory and whether summaries are on with what they cost today', async () => {
		writeMeminfo(3 * GB, 12 * GB);
		const client = await startHub();
		expect(await client.ok('hubStatus', {})).toEqual({ memory: { availableBytes: 3 * GB, totalBytes: 12 * GB }, summaries: { enabled: false, spentTodayUsd: 0, problem: 'no key in tests' }, plan: null, automation: expect.anything() });
		apiKey = { key: 'sk-test' };
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		await untilRealTime(() => client.session(id)?.summary !== null);
		expect(await client.ok('hubStatus', {})).toEqual({ memory: { availableBytes: 3 * GB, totalBytes: 12 * GB }, summaries: { enabled: true, spentTodayUsd: (900 * 0.1 + 40 * 0.5) / 1_000_000, problem: null }, plan: null, automation: expect.anything() });
	});

	test('a release announced to the hub reaches the clients that asked to hear of releases while they are connected, and no others', async () => {
		const watching = await startHub();
		const other = new TestClient(hub);
		const gone = new TestClient(hub);
		await watching.ok('watchReleases', {});
		await gone.ok('watchReleases', {});
		gone.close();
		expect(await other.ok('announceRelease', { version: '0.3.22' })).toEqual({ told: 1 });
		const released = (client: TestClient) => client.messages.filter((message) => message.type === 'released');
		expect(released(watching)).toEqual([{ type: 'released', version: '0.3.22' }]);
		expect(released(other)).toEqual([]);
		expect(released(gone)).toEqual([]);
	});

	test('memoryReport tells the RAM and swap that each running session holds with its shells, and each session outside orfoni that runs in a tmux pane of its own', async () => {
		writeMeminfo(3 * GB, 12 * GB, 4 * GB, 12 * GB);
		runOther(4321);
		// Started straight from an SSH login, so its cgroup holds the whole login.
		runOther(4322, { sessionId: '3f0c4c4e-5d8a-4b7e-9a51-1c2d3e4f5a6b', tmux: null });
		const client = await startHub();
		const busy = await ready(client);
		const quiet = await ready(client);
		const stopped = await ready(client);
		await client.ok('stopSession', { sessionId: stopped.id });
		await client.ok('openShell', { sessionId: busy.id });
		writeCgroup(1000, 2 * GB, 0, 3 * GB);
		writeCgroup(1001, 300 * MB);
		writeCgroup(1002, 500 * MB, 0, 0);
		writeCgroup(4321, 900 * MB, 0, 700 * MB);
		writeCgroup(4322, 4 * GB, 0, GB, 'user.slice/user-0.slice/session-3.scope');
		await client.ok('listOtherSessions', {});
		expect(await client.ok('memoryReport', {})).toEqual({
			server: { availableBytes: 3 * GB, totalBytes: 12 * GB, swapFreeBytes: 4 * GB, swapTotalBytes: 12 * GB },
			sessions: [
				{ sessionId: busy.id, shells: 1, ramBytes: 2 * GB + 500 * MB, swapBytes: 3 * GB },
				{ sessionId: quiet.id, shells: 0, ramBytes: 300 * MB, swapBytes: null },
			],
			others: [{ pid: 4321, ramBytes: 900 * MB, swapBytes: 700 * MB }],
		});
	});

	test('startSession warns when less than 1.5 GB of memory is available', async () => {
		writeMeminfo(1500 * MB, 12 * GB);
		const client = await startHub();
		expect((await start(client)).started).toMatchObject({ memoryWarning: { availableBytes: 1500 * MB, totalBytes: 12 * GB } });
		writeMeminfo(1600 * MB, 12 * GB);
		expect((await start(client)).started).not.toHaveProperty('memoryWarning');
	});
});

describe('model and effort', () => {
	const haiku = { id: 'claude-haiku-5-5', name: 'Haiku 5.5' };
	const sonnet = { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' };

	test("a session starts with a status line that wraps the one Claude Code would show in the session's folder", async () => {
		mkdirSync(join(dir, 'home/.claude'), { recursive: true });
		writeFileSync(join(dir, 'home/.claude/settings.json'), JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/statusline.sh' } }));
		const project = join(dir, 'project');
		mkdirSync(join(project, '.claude'), { recursive: true });
		writeFileSync(join(project, '.claude/settings.json'), JSON.stringify({ statusLine: { type: 'command', command: './status.sh' } }));
		const client = await startHub();
		const runs = async (projectDir: string) => (JSON.parse(readFileSync((await start(client, { projectDir })).settings, 'utf8')) as { statusLine?: { command: string } }).statusLine?.command;
		expect(await runs(PROJECT)).toMatch(/\| eval '~\/\.claude\/statusline\.sh'$/);
		expect(await runs(project)).toMatch(/\| eval '\.\/status\.sh'$/);
	});

	test('every client sees the model and effort the status line reports, and each change of them', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id } = await ready(client);
		expect(other.session(id)).toMatchObject({ model: null, effort: null });
		hub.status(id, statusLine());
		expect(other.session(id)).toMatchObject({ model: haiku, effort: 'low' });
		hub.status(id, statusLine({ effort: { level: 'high' } }));
		expect(other.session(id)).toMatchObject({ model: haiku, effort: 'high' });
		hub.status(id, statusLine({ model: { id: sonnet.id, display_name: sonnet.name }, effort: { level: 'high' } }));
		expect(other.session(id)).toMatchObject({ model: sonnet, effort: 'high' });
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id, model: sonnet, effort: 'high' })]);
	});

	test('a status line that repeats the model and effort tells no client, whatever else in it changed', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		hub.status(id, statusLine());
		const before = client.messages.length;
		hub.status(id, statusLine());
		hub.status(id, statusLine({ cost: { total_cost_usd: 0.42 }, exceeds_200k_tokens: true }));
		expect(client.messages.length).toBe(before);
	});

	test('every client sees how full the context window of a session is, and each change of it', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id } = await ready(client);
		hub.status(id, statusLine());
		expect(other.session(id)).toMatchObject({ context: null });
		hub.status(id, statusLine({ context_window: { used_percentage: 42 } }));
		expect(other.session(id)).toMatchObject({ context: 42 });
		hub.status(id, statusLine({ context_window: { used_percentage: 87.5 } }));
		expect(other.session(id)).toMatchObject({ context: 87.5 });
	});

	// The plan windows belong to the account, so they come with the hub status rather than with a session. On 2026-11-15 a weekly reset took the week from 99 to 4% without moving its reset time, and the status bar went on showing the 99% that idle sessions repeated.
	const window = (used: number, resets: number) => ({ used_percentage: used, resets_at: resets });
	const plan = async (client: TestClient) => ((await client.ok('hubStatus', {})) as HubStatus).plan;

	test('the hub status carries the plan usage a session heard of last: a share that drops within one window shows, and an idle session repeating its older report changes nothing', async () => {
		const client = await startHub();
		expect(await plan(client)).toBeNull();
		const { id: idle } = await ready(client);
		const { id: active } = await ready(client);
		hub.status(idle, statusLine({ rate_limits: { five_hour: window(80, 1793124600), seven_day: window(99, 1793271600) } }));
		expect(await plan(client)).toEqual({ fiveHour: { usedPercent: 80, resetsAt: 1793124600_000 }, sevenDay: { usedPercent: 99, resetsAt: 1793271600_000 } });
		vi.setSystemTime(Date.now() + 10_000);
		hub.status(active, statusLine({ rate_limits: { five_hour: window(15, 1793124600), seven_day: window(4, 1793271600) } }));
		hub.status(idle, statusLine({ rate_limits: { five_hour: window(80, 1793124600), seven_day: window(99, 1793271600) } }));
		hub.status(idle, statusLine({ rate_limits: undefined }));
		expect(await plan(client)).toEqual({ fiveHour: { usedPercent: 15, resetsAt: 1793124600_000 }, sevenDay: { usedPercent: 4, resetsAt: 1793271600_000 } });
		vi.setSystemTime(Date.now() + 10_000);
		hub.status(active, statusLine({ rate_limits: { five_hour: window(2, 1793142600), seven_day: window(5, 1793271600) } }));
		expect(await plan(client)).toEqual({ fiveHour: { usedPercent: 2, resetsAt: 1793142600_000 }, sevenDay: { usedPercent: 5, resetsAt: 1793271600_000 } });
	});

	test('after a restart the plan usage comes from the session whose turn was latest, whichever reports first', async () => {
		const client = await startHub();
		const old = await ready(client);
		const recent = await ready(client);
		const turn = async ({ id, claude }: { id: string; claude: ClaudeSessionId }) => {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
			await hub.hook(id, body('Stop', claude));
		};
		await turn(old);
		vi.setSystemTime(Date.now() + 3_600_000);
		await turn(recent);
		const recentAt = Date.now();
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && (JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { sessions: { lastActiveAt: number }[] }).sessions.some((session) => session.lastActiveAt === recentAt));
		hub.close();
		vi.setSystemTime(Date.now() + 60_000);

		const after = await startHub(fakeTmux([`orfoni-${old.id}`, `orfoni-${recent.id}`]));
		hub.status(recent.id, statusLine({ rate_limits: { seven_day: window(4, 1793271600) } }));
		hub.status(old.id, statusLine({ rate_limits: { seven_day: window(99, 1793271600) } }));
		expect(await plan(after)).toEqual({ fiveHour: null, sevenDay: { usedPercent: 4, resetsAt: 1793271600_000 } });
	});

	test('the plan usage changes no session, so a status line that only moves it tells no client', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		hub.status(id, statusLine());
		const before = client.messages.length;
		hub.status(id, statusLine({ rate_limits: { five_hour: { used_percentage: 95, resets_at: 1793124600 } } }));
		expect(client.messages.length).toBe(before);
	});

	test('a model without effort support shows no effort', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		hub.status(id, statusLine({ model: { id: 'claude-haiku-4-5-20251001', display_name: 'Haiku 4.5' }, effort: undefined }));
		expect(client.session(id)).toMatchObject({ model: { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5' }, effort: null });
	});

	test('a status line for an unknown session, or one orfoni cannot read, changes nothing and is logged once however often it comes', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		const before = client.messages.length;
		for (let refresh = 0; refresh < 3; refresh++) {
			hub.status(undefined, statusLine());
			hub.status('not-a-session', statusLine());
			hub.status(id, 'not json');
			hub.status(id, statusLine({ model: 'opus' }));
		}
		expect(client.messages.length).toBe(before);
		expect(logs).toHaveLength(4);
	});

	test('after a hub restart the model and effort show again once the status line reports them', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		hub.status(id, statusLine());
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		hub.close();

		const after = await startHub(fakeTmux([`orfoni-${id}`]));
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ id, model: null, effort: null })]);
		hub.status(id, statusLine());
		expect(after.session(id)).toMatchObject({ model: haiku, effort: 'low' });
	});

	test('a session that ends shows no model or effort, since no Claude Code runs to report them', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		hub.status(id, statusLine());
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		expect(client.session(id)).toMatchObject({ state: 'offline', model: null, effort: null });
	});
});

describe('openSession', () => {
	test('returns the transcript up to the first live item, then the live items', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude } = await ready(client);
		const prompt = 'Count from 1 to 12, one number per line, then reply with exactly: counted';
		const hookArrivalAfterTranscriptStamp = Date.parse('2026-10-26T11:13:37.600Z');
		vi.setSystemTime(hookArrivalAfterTranscriptStamp);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt }));
		const opened = (await client.ok('openSession', { sessionId: id })) as { session: SessionSummary; chat: ChatItem[] };
		expect(history).toEqual([{ claudeSessionId: claude, projectDir: PROJECT }]);
		expect(opened.session).toMatchObject({ id, state: 'working' });
		expect(opened.chat.map((item) => item.kind)).toEqual(['notice', 'user', 'tool', 'assistant', 'user']);
		expect(opened.chat.at(-1)).toEqual({ kind: 'user', id: expect.stringMatching(/^user-./), text: prompt, at: hookArrivalAfterTranscriptStamp });
	});

	test('an unknown session fails with not_found', async () => {
		const client = await startHub();
		expect(await client.request('openSession', { sessionId: 'nope' as SessionId })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});
});

describe('other sessions', () => {
	test('every client learns the other sessions, and each change to them, within 5 s', async () => {
		runOther(4321);
		await startHub();
		const other = new TestClient(hub);
		await vi.advanceTimersByTimeAsync(4999);
		expect(otherLists(other)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await untilRealTime(() => otherLists(other).length === 1);
		runOther(4321, { status: 'busy', statusUpdatedAt: T0 + 7000 });
		await vi.advanceTimersByTimeAsync(5000);
		await untilRealTime(() => otherLists(other).length === 2);
		expect(otherLists(other)).toEqual([[otherSession(4321)], [otherSession(4321, { status: 'busy', statusSince: T0 + 7000 })]]);
	});

	test('a read that finds the other sessions unchanged tells no client', async () => {
		runOther(4321);
		const client = await startHub();
		const other = new TestClient(hub);
		await client.ok('listOtherSessions', {});
		await client.ok('listOtherSessions', {});
		expect(otherLists(other)).toEqual([[otherSession(4321)]]);
	});

	test('listOtherSessions answers the other sessions that run now', async () => {
		runOther(4321);
		const client = await startHub();
		expect(await client.ok('listOtherSessions', {})).toEqual([otherSession(4321)]);
		endOther(4321);
		expect(await client.ok('listOtherSessions', {})).toEqual([]);
	});

	test('orfoni sessions are never other sessions, by conversation ID or, right after a /clear, by tmux session', async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		runOther(4001, { sessionId: claude, tmux: 'swarm:@0.%1' });
		runOther(4002, { sessionId: '9b0c5d0e-0000-4000-8000-000000000001', tmux: `orfoni-${id}:@0.%0` });
		runOther(4003);
		expect(await client.ok('listOtherSessions', {})).toEqual([otherSession(4003)]);
		expect(await client.request('openOtherSession', { pid: 4001 })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(await client.request('openOtherSession', { pid: 4002 })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});

	test('openOtherSession answers the session and its chat, read from its own transcript in its own folder', async () => {
		transcripts.set(OTHER, recordedConversation());
		runOther(4321);
		const client = await startHub();
		const opened = (await client.ok('openOtherSession', { pid: 4321 })) as { session: OtherSession; chat: ChatItem[] };
		expect(history).toEqual([{ claudeSessionId: OTHER, projectDir: OTHER_PROJECT }]);
		expect(opened.session).toEqual(otherSession(4321));
		expect(opened.chat.map((item) => item.kind)).toEqual(['notice', 'user', 'tool', 'assistant', 'user', 'assistant']);
		expect(opened.chat.find((item) => item.kind === 'tool')).toMatchObject({ name: 'Write', status: 'done' });
		expect(opened.chat.at(-1)).toMatchObject({ kind: 'assistant', text: '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\ncounted' });
	});

	test('a turn that ends after the client moved on to an other session counts as answered', async () => {
		runOther(4321);
		const client = await startHub();
		const first = await ready(client);
		await client.ok('openSession', { sessionId: first.id });
		await client.ok('openOtherSession', { pid: 4321 });
		await hub.hook(first.id, body('UserPromptSubmit', first.claude, { prompt: 'two' }));
		await hub.hook(first.id, body('Stop', first.claude));
		expect(client.state(first.id)).toBe('answered');
	});

	test('openOtherSession of a process that is not an other session fails with not_found', async () => {
		const client = await startHub();
		expect(await client.request('openOtherSession', { pid: 4321 })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});

	test('a registry file that does not parse is logged once, not on every read', async () => {
		mkdirSync(join(dir, 'home/.claude/sessions'), { recursive: true });
		writeFileSync(registryFile(4001), '{"pid": 4001, "procSt');
		const client = await startHub();
		await client.ok('listOtherSessions', {});
		await vi.advanceTimersByTimeAsync(5000);
		await client.ok('listOtherSessions', {});
		expect(logs.filter((line) => line.includes('4001.json'))).toHaveLength(1);
	});
});

describe('relaunchSession', () => {
	const statusLine = (model: string, name: string, effort?: string) => JSON.stringify({ model: { id: model, display_name: name }, ...(effort ? { effort: { level: effort } } : {}) });

	async function idle(client: TestClient) {
		const session = await ready(client);
		transcripts.set(session.claude, [entry('user', 'hi'), entry('assistant', [{ type: 'text', text: 'done' }], 'end_turn')]);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'hi', permission_mode: 'plan' }));
		await hub.hook(session.id, body('Stop', session.claude, { permission_mode: 'plan' }));
		hub.status(session.id, statusLine('claude-haiku-5-5', 'Haiku 5.5', 'low'));
		return session;
	}

	// /model and /effort typed into Claude Code also become the defaults for every new session, and can stop at a dialog orfoni cannot see.
	test('restarts Claude on the same conversation with the new model, the effort it reported, and the permission mode it ran in, and leaves its shells open', async () => {
		const client = await startHub();
		const { id, claude, settings } = await idle(client);
		const shell = (await client.ok('openShell', { sessionId: id })) as { target: string };
		expect(await client.ok('relaunchSession', { sessionId: id, model: 'sonnet' })).toMatchObject({ session: { id, claudeSessionId: claude } });
		expect(fake.of('killSession')).toEqual([[`orfoni-${id}`]]);
		expect(fake.live.has(shell.target.replace(/^=/, '').replace(/:$/, ''))).toBe(true);
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'sonnet', '--effort', 'low', '--permission-mode', 'plan']);
	});

	test('a new effort keeps the model Claude Code reported', async () => {
		const client = await startHub();
		const { id, claude, settings } = await idle(client);
		await client.ok('relaunchSession', { sessionId: id, effort: 'max' });
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'claude-haiku-5-5', '--effort', 'max', '--permission-mode', 'plan']);
	});

	test('waits for the old Claude to exit before it starts the new one', async () => {
		const client = await startHub();
		const { id } = await idle(client);
		writeStat(1000, '1');
		let response: Response | undefined;
		void client.request('relaunchSession', { sessionId: id, effort: 'high' }).then((r) => (response = r));
		await untilRealTime(() => fake.of('killSession').length > 0);
		await step(1000);
		expect(fake.of('newSession')).toHaveLength(1);
		rmSync(join(dir, 'root/proc/1000'), { recursive: true, force: true });
		await stepUntil(() => response !== undefined);
		expect(response).toMatchObject({ ok: true });
		expect(fake.of('newSession')).toHaveLength(2);
	});

	test('a session that is working or waiting on you is refused with not_ready, and nothing restarts', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		expect(await client.request('relaunchSession', { sessionId: id, model: 'sonnet' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(fake.of('killSession')).toEqual([]);
	});

	test('a relaunch that names neither a model, an effort, nor a permission mode is refused', async () => {
		const client = await startHub();
		const { id } = await idle(client);
		expect(await client.request('relaunchSession', { sessionId: id })).toMatchObject({ ok: false, error: { code: 'bad_message' } });
		expect(fake.of('killSession')).toEqual([]);
	});

	test('every client sees the permission mode Claude Code reports in its hooks', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		expect(other.session(id)).toMatchObject({ permissionMode: null });
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi', permission_mode: 'plan' }));
		expect(other.session(id)).toMatchObject({ permissionMode: 'plan' });
		await hub.hook(id, body('Stop', claude, { permission_mode: 'auto' }));
		expect(other.session(id)).toMatchObject({ permissionMode: 'auto' });
	});

	test('a relaunch switches the permission mode on its flag, and keeps the model and effort Claude Code reported', async () => {
		const client = await startHub();
		const { id, claude, settings } = await idle(client);
		await client.ok('relaunchSession', { sessionId: id, permissionMode: 'auto' });
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'claude-haiku-5-5', '--effort', 'low', '--permission-mode', 'auto']);
	});

	// Claude Code reports the mode with its hooks, the first of which comes with the next prompt, so the mode its start names stands until then.
	test('the mode a start of Claude Code names shows at once, and a hook that reports another one replaces it', async () => {
		const client = await startHub();
		const { id, claude } = await idle(client);
		await client.ok('relaunchSession', { sessionId: id, permissionMode: 'auto' });
		expect(client.session(id)).toMatchObject({ permissionMode: 'auto' });
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi', permission_mode: 'default' }));
		expect(client.session(id)).toMatchObject({ permissionMode: 'default' });
		const { started } = await start(client, { permissionMode: 'plan' });
		expect(started.session).toMatchObject({ permissionMode: 'plan' });
	});

	test('a message to a session whose Claude Code has ended starts it again on the model, effort and mode it ran on', async () => {
		const client = await startHub();
		const { id, claude, settings } = await idle(client);
		fake.live.delete(`orfoni-${id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(id)).toBe('offline');
		void client.request('send', { sessionId: id, text: 'go on' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'claude-haiku-5-5', '--effort', 'low', '--permission-mode', 'plan', '--', 'go on']);
	});

	test('after a hub restart too, a message to an offline session starts it again on the model, effort and mode it ran on', async () => {
		const client = await startHub();
		const { id, claude, settings } = await idle(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes('claude-haiku-5-5'));
		hub.close();

		const after = await startHub();
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ id, state: 'offline', model: null, effort: null, permissionMode: 'plan' })]);
		void after.request('send', { sessionId: id, text: 'go on' });
		await untilRealTime(() => fake.of('newSession').length === 1);
		expect(fake.of('newSession')[0]?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'claude-haiku-5-5', '--effort', 'low', '--permission-mode', 'plan', '--', 'go on']);
	});
});

describe('forkSession', () => {
	const statusLine = JSON.stringify({ model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' }, effort: { level: 'xhigh' } });
	const SOFTWARE = 'Take the software another way';
	// The transcript stamps every entry, and the chat shows only stamped ones.
	const said = (type: 'user' | 'assistant', text: string) => ({ ...entry(type, type === 'user' ? text : [{ type: 'text', text }], type === 'user' ? undefined : 'end_turn'), timestamp: new Date(T0).toISOString() });
	const before = () => [said('user', 'Which radio fits?'), said('assistant', 'The h771.')];

	async function answered(client: TestClient, params: Partial<Params<'startSession'>> = {}) {
		const session = await start(client, params);
		await hub.hook(session.id, body('SessionStart', session.claude));
		transcripts.set(session.claude, before());
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'Which radio fits?', permission_mode: 'auto' }));
		await hub.hook(session.id, body('Stop', session.claude, { permission_mode: 'auto' }));
		hub.status(session.id, statusLine);
		return session;
	}

	async function fork(client: TestClient, sessionId: SessionId, params: Partial<Params<'forkSession'>> = {}) {
		return (await client.ok('forkSession', { sessionId, prompt: SOFTWARE, ...params })) as Started;
	}

	async function shown(client: TestClient, sessionId: SessionId): Promise<string[]> {
		const { chat } = (await client.ok('openSession', { sessionId })) as { chat: ChatItem[] };
		return chat.flatMap((item) => (item.kind === 'user' || item.kind === 'assistant' ? [item.text] : []));
	}

	// Claude Code 2.1.312 copies the whole conversation into the fork's own transcript under the ID --session-id names, and leaves the original's transcript alone.
	test('starts a second session in the same folder that continues the conversation on its first message, under its own Claude session ID, on the model, effort and mode the original runs on, and leaves the original as it was', async () => {
		const client = await startHub();
		const original = await answered(client);
		const { session: forked } = await fork(client, original.id, { title: 'Take the software another way ⑂' });
		expect(forked).toMatchObject({ projectDir: PROJECT, title: 'Take the software another way ⑂' });
		expect(forked.id).not.toBe(original.id);
		expect(forked.claudeSessionId).not.toBe(original.claude);
		expect(fake.of('newSession').at(-1)).toEqual([
			`orfoni-${forked.id}`,
			PROJECT,
			expect.anything(),
			[
				'claude',
				`--resume=${original.claude}`,
				'--fork-session',
				`--session-id=${forked.claudeSessionId}`,
				'--settings',
				join(dir, 'settings', `${forked.id}.json`),
				'--model',
				'claude-opus-5-5',
				'--effort',
				'xhigh',
				'--permission-mode',
				'auto',
				'--name',
				'Take the software another way ⑂',
				'--',
				SOFTWARE,
			],
		]);
		expect(fake.of('killSession')).toEqual([]);
		expect(client.session(original.id)).toMatchObject({ state: 'answered', claudeSessionId: original.claude });
		expect(((await client.ok('listSessions', {})) as SessionSummary[]).map((session) => session.id).sort()).toEqual([original.id, forked.id].sort());
	});

	test('the fork reports its start with source fork under its own ID, and stays that session', async () => {
		const client = await startHub();
		const original = await answered(client);
		const { session: forked } = await fork(client, original.id);
		await hub.hook(forked.id, body('SessionStart', forked.claudeSessionId, { source: 'fork' }));
		expect(client.session(forked.id)).toMatchObject({ state: 'idle', claudeSessionId: forked.claudeSessionId });
	});

	// Claude Code writes a fork's transcript only with the fork's first message.
	test('until Claude Code writes the fork its own transcript, the fork shows the conversation as it was when forked, however the original goes on', async () => {
		const client = await startHub();
		const original = await answered(client);
		const { session: forked } = await fork(client, original.id);
		transcripts.set(original.claude, [...before(), said('user', 'And the antenna?')]);
		expect(await shown(client, forked.id)).toEqual(['Which radio fits?', 'The h771.']);
		transcripts.set(forked.claudeSessionId, [...before(), said('user', SOFTWARE), said('assistant', 'Then the parser goes first.')]);
		expect(await shown(client, forked.id)).toEqual(['Which radio fits?', 'The h771.', SOFTWARE, 'Then the parser goes first.']);
	});

	test('a fork whose Claude Code ended before it wrote a transcript forks again when it starts once more, rather than starting an empty conversation', async () => {
		const client = await startHub();
		const original = await answered(client);
		const { session: forked } = await fork(client, original.id);
		fake.live.delete(`orfoni-${forked.id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(forked.id)).toBe('offline');
		void client.request('send', { sessionId: forked.id, text: SOFTWARE });
		await untilRealTime(() => fake.of('newSession').length === 3);
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(expect.arrayContaining([`--resume=${original.claude}`, '--fork-session']));
	});

	test('without a title from the client, the fork is named after the original with the mark Claude Code gives its forks', async () => {
		const client = await startHub();
		const original = await answered(client, { title: 'Radio choice' });
		expect(await fork(client, original.id)).toMatchObject({ session: { title: 'Radio choice ⑂' } });
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(expect.arrayContaining(['--name', 'Radio choice ⑂']));
	});

	test('an offline session forks too, since the fork reads the conversation from Claude Code history', async () => {
		const client = await startHub();
		const original = await answered(client);
		fake.live.delete(`orfoni-${original.id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(original.id)).toBe('offline');
		expect(await fork(client, original.id)).toMatchObject({ session: { projectDir: PROJECT } });
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(expect.arrayContaining([`--resume=${original.claude}`, '--fork-session']));
	});

	test('like a new session, a fork started while the VPS is low on memory says so', async () => {
		const client = await startHub();
		const original = await answered(client);
		writeMeminfo(GB);
		expect(await fork(client, original.id)).toMatchObject({ memoryWarning: { availableBytes: GB } });
	});

	test('a session that is working or waits on you forks once Claude has finished, and nothing starts', async () => {
		const client = await startHub();
		const { id, claude } = await answered(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'And the antenna?' }));
		expect(await client.request('forkSession', { sessionId: id, prompt: SOFTWARE })).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining('working') } });
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('a session without a conversation yet has nothing to fork, and nothing starts', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		expect(await client.request('forkSession', { sessionId: id, prompt: SOFTWARE })).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining('nothing to fork') } });
		expect(fake.of('newSession')).toHaveLength(1);
	});
});

describe('renameSession', () => {
	test('gives the session a new title that every client sees and a restart keeps', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id } = await ready(client);
		expect(await client.ok('renameSession', { sessionId: id, title: 'Radio choice' })).toEqual({ session: expect.objectContaining({ id, title: 'Radio choice' }) });
		expect(other.session(id)).toMatchObject({ title: 'Radio choice' });
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes('Radio choice'));
		hub.close();
		const after = await startHub(fakeTmux([`orfoni-${id}`]));
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ id, title: 'Radio choice' })]);
	});

	// Claude Code shows its own name for a session on claude.ai and in claude --resume, and /rename sets it at once, in the middle of a turn too, but not while Claude asks you something.
	test('tells Claude Code the name with /rename while it takes input, in the middle of a turn too', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await client.ok('renameSession', { sessionId: id, title: 'Radio choice' });
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, '/rename Radio choice']]);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Which radio?' }));
		await client.ok('renameSession', { sessionId: id, title: 'Radio pick' });
		expect(fake.of('submit').at(-1)).toEqual([`orfoni-${id}`, '/rename Radio pick']);
	});

	test('while Claude asks you something, Claude Code learns the name once you have answered', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'write' }));
		void hub.hook(id, body('PermissionRequest', claude));
		const approval = client.chat(id).at(-1);
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await client.ok('renameSession', { sessionId: id, title: 'Radio choice' });
		expect(fake.of('submit')).toEqual([]);
		await client.ok('decide', { requestId: approval.requestId, decision: { type: 'allow' } });
		await untilRealTime(() => fake.of('submit').length === 1);
		expect(fake.of('submit')).toEqual([[`orfoni-${id}`, '/rename Radio choice']]);
	});

	test('a session whose Claude Code is not running learns the name from --name when it starts again, as every start of Claude Code carries the title', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		fake.live.delete(`orfoni-${id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(id)).toBe('offline');
		await client.ok('renameSession', { sessionId: id, title: 'Radio choice' });
		expect(fake.of('submit')).toEqual([]);
		void client.request('send', { sessionId: id, text: 'go on' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession').at(-1)?.[3]).toEqual(expect.arrayContaining(['--name', 'Radio choice', '--', 'go on']));
		expect(fake.of('submit')).toEqual([]);
	});

	test('an unknown session is refused with not_found', async () => {
		const client = await startHub();
		expect(await client.request('renameSession', { sessionId: 'nope' as SessionId, title: 'x' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});
});

describe('portSession', () => {
	const NOTES = '94917ae8-57a9-4474-abc5-f812984ab86d' as ClaudeSessionId;
	const recordOnly = { kill: (pid: number, signal: NodeJS.Signals) => void kills.push([pid, signal]) };

	function port(client: TestClient, pid: number, params: Partial<Params<'portSession'>> = {}): Promise<Response> {
		return client.request('portSession', { pid, claudeSessionId: OTHER, ...params });
	}

	test('ends the session with SIGTERM, waits until it exits, then resumes its conversation in a new orfoni session under its name and on the requested model, effort, and mode', async () => {
		runOther(4321);
		const client = await startHub(fakeTmux(), recordOnly);
		let response: Response | undefined;
		void port(client, 4321, { model: 'sonnet', effort: 'high', permissionMode: 'auto' }).then((r) => (response = r));
		await untilRealTime(() => kills.length > 0);
		expect(kills).toEqual([[4321, 'SIGTERM']]);
		await step(2000);
		expect(fake.of('newSession')).toEqual([]);
		expect(response).toBeUndefined();
		endOther(4321);
		await stepUntil(() => response !== undefined);
		if (!response?.ok) throw new Error(`port failed: ${JSON.stringify(response)}`);
		const { session } = response.result as Started;
		const settings = join(dir, 'settings', `${session.id}.json`);
		expect(fake.of('newSession')).toEqual([
			[`orfoni-${session.id}`, OTHER_PROJECT, { ORFONI_SESSION: session.id, CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, ['claude', `--resume=${OTHER}`, '--settings', settings, '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'auto', '--name', 'swarm-73']],
		]);
		expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(hookSettings(SOCKET, null, join(dir, 'uploads')));
		expect(response.result).toEqual({
			session: { id: session.id, projectDir: OTHER_PROJECT, title: 'swarm-73', firstPrompt: null, claudeSessionId: OTHER, state: 'idle', stateSince: expect.any(Number), lastActiveAt: expect.any(Number), summary: null, tasks: null, memory: null, shells: [], model: null, effort: null, taskList: null, activity: null, permissionMode: 'auto', context: null, turnFrom: null, push: null, limit: null, apiError: null, modelSwitch: null, scheduled: [] },
			needsTrust: true,
		});
		expect(kills).toEqual([[4321, 'SIGTERM']]);
	});

	test('a session without a name comes in named by the first message of its conversation', async () => {
		runOther(4321, { name: null });
		transcripts.set(OTHER, [{ ...entry('user', 'Map the swarm radios\nand their ranges'), timestamp: new Date(T0 - 50_000).toISOString() }]);
		const client = await startHub();
		let response: Response | undefined;
		void port(client, 4321).then((r) => (response = r));
		await stepUntil(() => response !== undefined);
		expect(response).toMatchObject({ ok: true, result: { session: { title: null, firstPrompt: 'Map the swarm radios' } } });
	});

	test('a session that exits on its own just before SIGTERM is still resumed', async () => {
		runOther(4321);
		const client = await startHub(fakeTmux(), {
			kill: (pid, signal) => {
				kills.push([pid, signal]);
				endOther(pid);
				throw Object.assign(new Error(`kill ESRCH`), { code: 'ESRCH' });
			},
		});
		let response: Response | undefined;
		void port(client, 4321).then((r) => (response = r));
		await stepUntil(() => response !== undefined);
		expect(response).toMatchObject({ ok: true, result: { session: { claudeSessionId: OTHER } } });
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('a session that is still running 10 s after SIGTERM fails the port with internal, and orfoni starts nothing', async () => {
		runOther(4321);
		const client = await startHub(fakeTmux(), recordOnly);
		let response: Response | undefined;
		void port(client, 4321).then((r) => (response = r));
		await untilRealTime(() => kills.length > 0);
		await step(9900);
		expect(response).toBeUndefined();
		await stepUntil(() => response !== undefined, 1000);
		expect(response).toMatchObject({ ok: false, error: { code: 'internal', message: expect.stringContaining(`claude --resume=${OTHER}`) } });
		expect(fake.of('newSession')).toEqual([]);
		expect(await client.ok('listSessions', {})).toEqual([]);
	});

	test('a launch that fails after the old process exited keeps the conversation as an offline orfoni session, and says how to start it', async () => {
		runOther(4321);
		const tmux = fakeTmux();
		const client = await startHub(tmux);
		tmux.tmux.newSession = async () => {
			throw new Error('tmux: no server');
		};
		const response = await port(client, 4321);
		expect(kills).toEqual([[4321, 'SIGTERM']]);
		expect(response).toMatchObject({ ok: false, error: { code: 'internal', message: expect.stringContaining('send it a message') } });
		expect(await client.ok('listSessions', {})).toEqual([expect.objectContaining({ claudeSessionId: OTHER, projectDir: OTHER_PROJECT, title: 'swarm-73', state: 'offline' })]);
	});

	test('a background session is refused with not_ready and nothing is signalled, since ending one from outside is untested', async () => {
		runOther(4321, { kind: 'bg', tmux: null });
		const client = await startHub();
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining('background') } });
		expect(kills).toEqual([]);
	});

	test('a session waiting on an answer in its terminal, or running a background shell, is refused with not_ready and nothing is signalled', async () => {
		runOther(4321, { status: 'waiting' });
		runOther(4322, { status: 'shell', sessionId: '9b0c5d0e-0000-4000-8000-000000000001' });
		const client = await startHub();
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(await port(client, 4322, { claudeSessionId: '9b0c5d0e-0000-4000-8000-000000000001' as ClaudeSessionId })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(kills).toEqual([]);
	});

	test('a conversation open in two processes is refused with not_ready and nothing is signalled', async () => {
		runOther(4321);
		runOther(4322);
		const client = await startHub();
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining('2') } });
		expect(kills).toEqual([]);
		expect(fake.of('newSession')).toEqual([]);
	});

	test('a busy session is refused with not_ready and nothing is signalled', async () => {
		runOther(4321, { status: 'busy' });
		const client = await startHub();
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(kills).toEqual([]);
		expect(fake.of('newSession')).toEqual([]);
	});

	test('a session now on another conversation, as after a /clear since the list, is refused with not_found and nothing is signalled', async () => {
		runOther(4321, { sessionId: NOTES });
		const client = await startHub();
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(kills).toEqual([]);
		expect(fake.of('newSession')).toEqual([]);
	});

	test('a process that is gone, a stale registry file, and a pid now used by another process are refused with not_found and nothing is signalled', async () => {
		runOther(4322);
		rmSync(join(dir, 'root/proc/4322'), { recursive: true });
		runOther(4323);
		writeStat(4323, '1');
		const client = await startHub();
		for (const pid of [4321, 4322, 4323]) expect(await port(client, pid)).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(kills).toEqual([]);
		expect(fake.of('newSession')).toEqual([]);
	});

	test("an orfoni session's own Claude Code is refused with not_found and nothing is signalled", async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		runOther(4001, { sessionId: claude, tmux: `orfoni-${id}:@0.%0` });
		expect(await port(client, 4001, { claudeSessionId: claude })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(kills).toEqual([]);
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('a second port of a session that is still being ported is refused with not_ready, and one orfoni session starts', async () => {
		runOther(4321);
		const client = await startHub(fakeTmux(), recordOnly);
		let first: Response | undefined;
		void port(client, 4321).then((r) => (first = r));
		await untilRealTime(() => kills.length > 0);
		expect(await port(client, 4321)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		endOther(4321);
		await stepUntil(() => first !== undefined);
		expect(first).toMatchObject({ ok: true });
		expect(kills).toEqual([[4321, 'SIGTERM']]);
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('by the time a port answers, every client has the new session and the other sessions without the ported one', async () => {
		runOther(4321);
		runOther(4322, { sessionId: NOTES, name: 'notes' });
		const client = await startHub();
		const other = new TestClient(hub);
		const response = await port(client, 4321);
		if (!response.ok) throw new Error(`port failed: ${response.error.message}`);
		const { session } = response.result as Started;
		expect(other.session(session.id)).toMatchObject({ claudeSessionId: OTHER, title: 'swarm-73', projectDir: OTHER_PROJECT });
		expect(otherLists(other).at(-1)).toEqual([otherSession(4322, { claudeSessionId: NOTES, name: 'notes' })]);
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id: session.id })]);
	});
});

describe('earlier conversations', () => {
	const NOTES = '94917ae8-57a9-4474-abc5-f812984ab86d' as ClaudeSessionId;
	const RADIO = '6df49a0b-6de0-4a0f-83c5-8abc9595d345' as ClaudeSessionId;

	// A row as the Agent SDK lists it, whose summary is the name the conversation was given, or else Claude Code's own title for it.
	function listed(sessionId: string, lastModified: number, fields: Partial<SDKSessionInfo> = {}): SDKSessionInfo {
		return { sessionId, summary: `Conversation ${sessionId.slice(0, 8)}`, lastModified, firstPrompt: 'walk me through the ranging code', cwd: PROJECT, ...fields };
	}

	async function past(client: TestClient, projectDir = PROJECT): Promise<PastConversation[]> {
		return ((await client.ok('listPastConversations', { projectDir })) as { conversations: PastConversation[] }).conversations;
	}

	function continued(client: TestClient, claudeSessionId: ClaudeSessionId, params: Partial<Params<'continueConversation'>> = {}): Promise<Response> {
		return client.request('continueConversation', { projectDir: PROJECT, claudeSessionId, ...params });
	}

	test('lists the conversations Claude Code keeps for a folder, newest first, each with its title, its first prompt if it has one, and when it last changed', async () => {
		conversations.set(PROJECT, [
			listed(NOTES, T0 - 3_600_000, { summary: 'Notes on the uplink', firstPrompt: undefined }),
			listed(RADIO, T0 - 60_000, { summary: 'ranging back to 1280', customTitle: 'ranging back to 1280' }),
		]);
		const client = await startHub();
		expect(await past(client, `${PROJECT}/`)).toEqual([
			{ claudeSessionId: RADIO, title: 'ranging back to 1280', firstPrompt: 'walk me through the ranging code', lastModified: T0 - 60_000 },
			{ claudeSessionId: NOTES, title: 'Notes on the uplink', firstPrompt: null, lastModified: T0 - 3_600_000 },
		]);
		expect(await past(client, OTHER_PROJECT)).toEqual([]);
	});

	test('leaves out the conversation an orfoni session holds and the one a Claude Code process outside orfoni runs now', async () => {
		const client = await startHub();
		const { claude } = await start(client);
		runOther(4321, { cwd: PROJECT });
		conversations.set(PROJECT, [listed(claude, T0), listed(OTHER, T0 - 1000), listed(NOTES, T0 - 2000)]);
		expect((await past(client)).map(({ claudeSessionId }) => claudeSessionId)).toEqual([NOTES]);
	});

	test('lists the newest 200 conversations of a folder that has more', async () => {
		conversations.set(PROJECT, Array.from({ length: 250 }, (_, i) => listed(randomUUID(), T0 - i * 1000)).reverse());
		const client = await startHub();
		expect((await past(client)).map(({ lastModified }) => lastModified)).toEqual(Array.from({ length: 200 }, (_, i) => T0 - i * 1000));
	});

	test('a conversation without a title continues named by its first message', async () => {
		conversations.set(PROJECT, [listed(NOTES, T0 - 60_000, { summary: '' })]);
		transcripts.set(NOTES, [{ ...entry('user', 'Notes on the uplink tests'), timestamp: new Date(T0 - 60_000).toISOString() }]);
		const client = await startHub();
		expect(await client.ok('continueConversation', { projectDir: PROJECT, claudeSessionId: NOTES })).toMatchObject({ session: { title: null, firstPrompt: 'Notes on the uplink tests' } });
	});

	test('continues a conversation as a new orfoni session in its folder that resumes it, titled after it, on the requested model, effort and mode', async () => {
		conversations.set(PROJECT, [listed(NOTES, T0 - 60_000, { summary: 'Notes on the uplink' })]);
		const client = await startHub();
		const other = new TestClient(hub);
		const response = await continued(client, NOTES, { model: 'haiku', effort: 'low', permissionMode: 'plan' });
		if (!response.ok) throw new Error(`continue failed: ${response.error.message}`);
		const { session } = response.result as Started;
		const settings = join(dir, 'settings', `${session.id}.json`);
		expect(fake.of('newSession')).toEqual([
			[`orfoni-${session.id}`, PROJECT, { ORFONI_SESSION: session.id, CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, ['claude', `--resume=${NOTES}`, '--settings', settings, '--model', 'haiku', '--effort', 'low', '--permission-mode', 'plan', '--name', 'Notes on the uplink']],
		]);
		expect(response.result).toEqual({ session: expect.objectContaining({ id: session.id, projectDir: PROJECT, title: 'Notes on the uplink', claudeSessionId: NOTES, permissionMode: 'plan' }), needsTrust: true });
		expect(other.session(session.id)).toMatchObject({ claudeSessionId: NOTES, title: 'Notes on the uplink' });
		expect(await past(client)).toEqual([]);
	});

	test('like a new session, a conversation continued while the VPS is low on memory says so', async () => {
		conversations.set(PROJECT, [listed(NOTES, T0)]);
		writeMeminfo(GB);
		const client = await startHub();
		expect(await continued(client, NOTES)).toMatchObject({ ok: true, result: { memoryWarning: { availableBytes: GB } } });
	});

	test('continuing a conversation an orfoni session holds answers that session and starts nothing, so a repeated Continue opens what the first one started', async () => {
		conversations.set(PROJECT, [listed(NOTES, T0)]);
		const client = await startHub();
		const first = (await client.ok('continueConversation', { projectDir: PROJECT, claudeSessionId: NOTES })) as Started;
		expect(await continued(client, NOTES, { model: 'opus' })).toEqual({ type: 'response', id: 2, ok: true, result: { session: expect.objectContaining({ id: first.session.id, claudeSessionId: NOTES }), needsTrust: false } });
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('a conversation that a Claude Code process outside orfoni runs now is refused with not_ready, which says to port it, and nothing starts or is signalled', async () => {
		runOther(4321, { cwd: PROJECT });
		conversations.set(PROJECT, [listed(OTHER, T0)]);
		const client = await startHub();
		expect(await continued(client, OTHER)).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining('Port that session into orfoni') } });
		expect(fake.of('newSession')).toEqual([]);
		expect(kills).toEqual([]);
	});

	test('a conversation Claude Code does not keep in that folder is refused with not_found, and nothing starts', async () => {
		conversations.set(OTHER_PROJECT, [listed(NOTES, T0)]);
		const client = await startHub();
		expect(await continued(client, NOTES)).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(fake.of('newSession')).toEqual([]);
		expect(await client.ok('listSessions', {})).toEqual([]);
	});

	test('a second continue of a conversation that is still starting is refused with not_ready, and one orfoni session starts', async () => {
		let asked = 0;
		let answer: (listed: SDKSessionInfo[]) => void = () => {};
		const client = await startHub(fakeTmux(), {
			listConversations: () => {
				asked++;
				return new Promise((resolve) => (answer = resolve));
			},
		});
		const first = continued(client, NOTES);
		await untilRealTime(() => asked === 1);
		expect(await continued(client, NOTES)).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		answer([listed(NOTES, T0)]);
		expect(await first).toMatchObject({ ok: true, result: { session: { claudeSessionId: NOTES } } });
		expect(fake.of('newSession')).toHaveLength(1);
	});

	test('a launch that fails leaves no session behind, and the conversation can be continued again', async () => {
		conversations.set(PROJECT, [listed(NOTES, T0)]);
		const tmux = fakeTmux();
		const client = await startHub(tmux);
		const { newSession } = tmux.tmux;
		tmux.tmux.newSession = async () => {
			throw new Error('tmux: no server');
		};
		expect(await continued(client, NOTES)).toMatchObject({ ok: false, error: { code: 'internal', message: 'tmux: no server' } });
		expect(await client.ok('listSessions', {})).toEqual([]);
		expect(await past(client)).toHaveLength(1);
		tmux.tmux.newSession = newSession;
		expect(await continued(client, NOTES)).toMatchObject({ ok: true });
	});
});

describe('hooks', () => {
	test('every hook but PermissionRequest is answered with an empty response, and chat items reach every client', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude } = await ready(client);
		expect(await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }))).toEqual({});
		expect(await hub.hook(id, body('MessageDisplay', claude))).toEqual({});
		expect(other.chat(id).map((item) => item.kind)).toEqual(['user', 'assistant']);
	});

	test.each([
		['no session header', undefined, () => body('Stop', 'c')],
		['an unknown session', 'not-a-session', () => body('Stop', 'c')],
		['a body that does not parse', 'known', () => ({ hook_event_name: 'Stop' })],
		['an unknown hook', 'known', () => ({ ...body('Stop', 'c'), hook_event_name: 'NoSuchHook' })],
	])('a hook with %s gets an empty response and a log line', async (_, header, makeBody) => {
		const client = await startHub();
		const { id } = await start(client);
		const before = client.messages.length;
		expect(await hub.hook(header === 'known' ? id : header, makeBody())).toEqual({});
		expect(client.messages.length).toBe(before);
		expect(logs).toHaveLength(1);
	});

	test('a forged hook whose session_id is a claude option is dropped, and claude only ever gets the ID glued to its option', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		expect(await hub.hook(id, body('SessionStart', '--mcp-config=/tmp/evil.json', { source: 'clear' }))).toEqual({});
		expect(logs).toHaveLength(1);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		void client.request('send', { sessionId: id, text: 'continue' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect(fake.of('newSession').map((call) => call[3])).toEqual([
			['claude', `--session-id=${claude}`, '--settings', settings],
			['claude', `--resume=${claude}`, '--settings', settings, '--', 'continue'],
		]);
	});

	test('/clear gives the session a new Claude session ID and an empty chat, and the hub remembers it', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		const next = '9b0c5d0e-0000-4000-8000-000000000001';
		await hub.hook(id, body('SessionEnd', claude, { reason: 'clear' }));
		await hub.hook(id, body('SessionStart', next, { source: 'clear' }));
		expect(client.messages.at(-1)).toEqual({ type: 'sessionUpdated', session: expect.objectContaining({ id, claudeSessionId: next, state: 'idle' }) });
		expect((await client.ok('openSession', { sessionId: id })) as object).toMatchObject({ chat: [] });
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(next));
	});
});

function folder(): string {
	return join(dir, 'proj');
}

function write(name: string, text: string): string {
	const path = join(folder(), name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

async function readyIn(client: TestClient) {
	mkdirSync(folder(), { recursive: true });
	const session = await start(client, { projectDir: folder() });
	await hub.hook(session.id, body('SessionStart', session.claude));
	await vi.advanceTimersByTimeAsync(2000);
	return session;
}

const text = (chunk: unknown) => Buffer.from((chunk as FileChunk).data, 'base64').toString('utf8');

describe('sent files', () => {
	const TOOL_USE = 'toolu_014JNaTw7XmbD3GUNEJNA486';
	const input = (files: string[]) => ({ files, caption: 'spike', status: 'normal', display: 'render' });

	// The hooks of a call that sends files named relative to the session's folder, as Claude Code 2.1.322 sends them.
	function preToolUse(claude: string, files: string[], toolUseId = TOOL_USE): Record<string, unknown> {
		return body('PreToolUse', claude, { tool_name: 'SendUserFile', tool_use_id: toolUseId, tool_input: input(files) });
	}

	function postToolUse(claude: string, files: string[], toolUseId = TOOL_USE): Record<string, unknown> {
		const attachments = files.map((name) => {
			const path = join(folder(), name);
			return { path, size: existsSync(path) ? statSync(path).size : 0, isImage: name.endsWith('.png'), media_type: 'text/plain', pathValidated: true, file_uuid: randomUUID() };
		});
		return body('PostToolUse-SendUserFile', claude, { cwd: folder(), tool_use_id: toolUseId, tool_input: input(files), tool_response: { caption: 'spike', display: 'render', attachments } });
	}

	const delivered = (paths: string[]) => `${paths.length} files delivered to user.\n${paths.map((path) => `  ${path} → file_uuid: ${randomUUID()}`).join('\n')}`;
	const stamped = (type: 'user' | 'assistant', content: unknown) => ({ ...entry(type, content), timestamp: new Date(T0 - 60_000).toISOString() });

	function sentInTranscript(files: string[], toolUseId = TOOL_USE): SessionMessage[] {
		return [
			stamped('user', 'send them'),
			stamped('assistant', [{ type: 'tool_use', id: toolUseId, name: 'SendUserFile', input: { files, caption: 'from history', status: 'normal' } }]),
			stamped('user', [{ type: 'tool_result', tool_use_id: toolUseId, content: delivered(files) }]),
		];
	}

	function sentOf(chat: ChatItem[], toolUseId = TOOL_USE) {
		const item = chat.findLast((candidate) => candidate.kind === 'tool' && candidate.toolUseId === toolUseId);
		return item?.kind === 'tool' ? item.sent : undefined;
	}

	function states(chat: ChatItem[], toolUseId = TOOL_USE): string[][] {
		return chat.flatMap((item) => (item.kind === 'tool' && item.toolUseId === toolUseId && item.sent ? [item.sent.files.map((file) => file.state)] : []));
	}

	test('a client sees the files of a SendUserFile call on its tool item, being sent while it runs, then kept by the hub under the path and size Claude Code resolved', async () => {
		write('icon.png', 'png!');
		write('sub/report.md', '# hi\n');
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		await hub.hook(id, preToolUse(claude, ['icon.png', 'sub/report.md']));
		expect(sentOf(client.chat(id))).toEqual({
			caption: 'spike',
			render: true,
			files: [
				{ name: 'icon.png', path: join(folder(), 'icon.png'), size: null, image: true, state: 'sending' },
				{ name: 'report.md', path: join(folder(), 'sub/report.md'), size: null, image: false, state: 'sending' },
			],
		});
		expect(await hub.hook(id, postToolUse(claude, ['icon.png', 'sub/report.md']))).toEqual({});
		expect(sentOf(client.chat(id))).toEqual({
			caption: 'spike',
			render: true,
			files: [
				{ name: 'icon.png', path: join(folder(), 'icon.png'), size: 4, image: true, state: 'kept' },
				{ name: 'report.md', path: join(folder(), 'sub/report.md'), size: 5, image: false, state: 'kept' },
			],
		});
		expect(states(client.chat(id))).toEqual([
			['sending', 'sending'],
			['kept', 'kept'],
		]);
	});

	test('a card rebuilt after a hub restart still finds the copy the hub kept, after Claude deleted the file', async () => {
		const sent = write('report.md', '# the report as sent\n');
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		await hub.hook(id, preToolUse(claude, ['report.md']));
		await hub.hook(id, postToolUse(claude, ['report.md']));
		rmSync(sent);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		hub.close();
		transcript = sentInTranscript([sent]);

		const after = await startHub(fakeTmux([`orfoni-${id}`]));
		const opened = (await after.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		expect(sentOf(opened.chat)?.files).toEqual([{ name: 'report.md', path: sent, size: 21, image: false, state: 'kept' }]);
	});

	test('a file the hub cannot copy reads as gone and one over 100 MB as too large, and the hook is answered all the same', async () => {
		truncateSync(write('big.bin', ''), MAX_FILE_BYTES + 1);
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		expect(await hub.hook(id, postToolUse(claude, ['gone.txt', 'big.bin']))).toEqual({});
		expect(sentOf(client.chat(id))?.files).toMatchObject([
			{ name: 'gone.txt', size: null, state: 'missing' },
			{ name: 'big.bin', size: MAX_FILE_BYTES + 1, state: 'tooLarge' },
		]);
		expect(readdirSync(join(dir, 'sent', TOOL_USE)).sort()).toEqual(['call.json']);
	});

	test('a second PostToolUse of the same call keeps the copy of the first', async () => {
		const path = write('a.txt', 'first');
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		await hub.hook(id, postToolUse(claude, ['a.txt']));
		writeFileSync(path, 'second and longer');
		await hub.hook(id, postToolUse(claude, ['a.txt']));
		expect(sentOf(client.chat(id))?.files).toMatchObject([{ size: 5, state: 'kept' }]);
	});

	test('a call the hub saw only end still shows its input and its files, and every other tool goes out as it was', async () => {
		write('a.txt', 'a');
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		await hub.hook(id, postToolUse(claude, ['a.txt']));
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'tool', input: input(['a.txt']), sent: { files: [{ name: 'a.txt', state: 'kept' }] } });
		await hub.hook(id, body('PreToolUse', claude));
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'tool', name: 'Write' });
		expect(client.chat(id).at(-1)).not.toHaveProperty('sent');
	});

	test('a call read from the transcript names each file it sent, and says whether that file is there, gone, or too large to open', async () => {
		const there = write('there.txt', 'hello');
		const big = write('big.bin', '');
		truncateSync(big, MAX_FILE_BYTES + 1);
		const gone = join(folder(), 'gone.txt');
		transcript = sentInTranscript([there, gone, big]);
		const client = await startHub();
		const { id } = await readyIn(client);
		const opened = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		expect(sentOf(opened.chat)).toEqual({
			caption: 'from history',
			render: false,
			files: [
				{ name: 'there.txt', path: there, size: 5, image: false, state: 'original' },
				{ name: 'gone.txt', path: gone, size: null, image: false, state: 'missing' },
				{ name: 'big.bin', path: big, size: MAX_FILE_BYTES + 1, image: false, state: 'tooLarge' },
			],
		});
	});

	test("a sent file opens from the hub's copy a piece at a time, after Claude deleted the original", async () => {
		const sent = 'x'.repeat(FILE_CHUNK_BYTES) + 'and the tail';
		const path = write('long.txt', sent);
		const client = await startHub();
		const { id, claude } = await readyIn(client);
		await hub.hook(id, postToolUse(claude, ['long.txt']));
		rmSync(path);
		const file = sentFileRef(TOOL_USE, 0, sentOf(client.chat(id))!.files[0]!);
		const first = (await client.ok('readFile', { file, offset: 0 })) as FileChunk;
		const second = (await client.ok('readFile', { file, offset: FILE_CHUNK_BYTES })) as FileChunk;
		expect(first.size).toBe(sent.length);
		expect(second.version).toBe(first.version);
		expect(text(first) + text(second)).toBe(sent);
		expect(await client.ok('readFile', { file, offset: sent.length })).toMatchObject({ size: sent.length, data: '' });
	});

	test('a sent file the hub kept no copy of opens as it is on the VPS now, with a new version when it changes, and says when it is gone', async () => {
		const path = write('there.txt', 'hello');
		transcript = sentInTranscript([path]);
		const client = await startHub();
		const { id } = await readyIn(client);
		const opened = (await client.ok('openSession', { sessionId: id })) as { chat: ChatItem[] };
		const file = sentFileRef(TOOL_USE, 0, sentOf(opened.chat)!.files[0]!);
		const before = (await client.ok('readFile', { file, offset: 0 })) as FileChunk;
		expect(text(before)).toBe('hello');
		writeFileSync(path, 'hello again');
		const after = (await client.ok('readFile', { file, offset: 0 })) as FileChunk;
		expect([text(after), after.version === before.version]).toEqual(['hello again', false]);
		rmSync(path);
		expect(await client.request('readFile', { file, offset: 0 })).toMatchObject({ ok: false, error: { code: 'not_found', message: expect.stringContaining(path) } });
	});

	test('a session outside orfoni shows the files its calls sent', async () => {
		const there = write('there.txt', 'hello');
		transcripts.set(OTHER, sentInTranscript([there]));
		runOther(4321);
		const client = await startHub();
		const opened = (await client.ok('openOtherSession', { pid: 4321 })) as { chat: ChatItem[] };
		expect(sentOf(opened.chat)?.files).toEqual([{ name: 'there.txt', path: there, size: 5, image: false, state: 'original' }]);
	});
});

describe('session folder', () => {
	test('lists a folder of the session: folders, then files, then the rest, each in natural order, with dot entries and links counted as what they lead to inside the folder', async () => {
		for (const name of ['b', 'a10', 'a2', '.git']) mkdirSync(join(folder(), name), { recursive: true });
		write('x10.txt', 'ten');
		write('x9.txt', 'nine!');
		write('.env', 'A=1');
		symlinkSync(join(folder(), 'a2'), join(folder(), 'linked'));
		symlinkSync('/etc', join(folder(), 'outside'));
		symlinkSync(join(folder(), 'nothing'), join(folder(), 'dangling'));
		const client = await startHub();
		const { id } = await readyIn(client);
		const listing = (await client.ok('listFolder', { session: { kind: 'orfoni', sessionId: id }, path: '' })) as FolderListing;
		expect(listing.entries.map(({ name, kind, size }) => [name, kind, size])).toEqual([
			['.git', 'folder', null],
			['a2', 'folder', null],
			['a10', 'folder', null],
			['b', 'folder', null],
			['linked', 'folder', null],
			['.env', 'file', 3],
			['x9.txt', 'file', 5],
			['x10.txt', 'file', 3],
			['dangling', 'other', null],
			['outside', 'other', null],
		]);
		expect(listing).toMatchObject({ path: '', omitted: 0 });
		expect(listing.entries.every(({ modifiedAt }) => typeof modifiedAt === 'number')).toBe(true);
	});

	test('a file in the folder opens and a subfolder lists, and nothing through a link out of the folder lists or opens', async () => {
		write('src/main.ts', 'let x = 1;\n');
		symlinkSync('/etc', join(folder(), 'outside'));
		const client = await startHub();
		const { id } = await readyIn(client);
		const session = { kind: 'orfoni', sessionId: id } as const;
		expect(text(await client.ok('readFile', { file: { kind: 'folder', session, path: 'src/main.ts' }, offset: 0 }))).toBe('let x = 1;\n');
		expect(await client.ok('listFolder', { session, path: 'src' })).toMatchObject({ path: 'src', entries: [{ name: 'main.ts', kind: 'file' }] });
		for (const path of ['outside/passwd', 'outside', 'src']) expect(await client.request('readFile', { file: { kind: 'folder', session, path }, offset: 0 })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(await client.request('listFolder', { session, path: 'outside' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
	});

	test('a listing names at most 1000 entries, chosen after sorting, and counts the rest', async () => {
		mkdirSync(join(folder(), 'zz'), { recursive: true });
		for (let n = 1; n <= MAX_FOLDER_ENTRIES + 3; n++) writeFileSync(join(folder(), `f${n}`), '');
		const client = await startHub();
		const { id } = await readyIn(client);
		const listing = (await client.ok('listFolder', { session: { kind: 'orfoni', sessionId: id }, path: '' })) as FolderListing;
		expect(listing.entries).toHaveLength(MAX_FOLDER_ENTRIES);
		expect([listing.entries[0]?.name, listing.entries.at(-1)?.name, listing.omitted]).toEqual(['zz', `f${MAX_FOLDER_ENTRIES - 1}`, 4]);
	});

	test('a session outside orfoni lists the folder it started in until it ends', async () => {
		write('notes.md', 'hi');
		runOther(4321, { cwd: folder() });
		const client = await startHub();
		const session = { kind: 'other', pid: 4321 } as const;
		expect(await client.ok('listFolder', { session, path: '' })).toMatchObject({ entries: [{ name: 'notes.md', kind: 'file', size: 2 }] });
		endOther(4321);
		expect(await client.request('listFolder', { session, path: '' })).toMatchObject({ ok: false, error: { code: 'not_found', message: expect.stringContaining('no longer running') } });
	});
});

describe('plan limits', () => {
	const RESET = T0 + 3_600_000;
	const HIT = "You've hit your 5-hour limit · resets 1pm (Europe/Berlin)";

	// The transcript ends on the entry Claude Code writes for a turn that ran into a plan limit, which names the reset time in seconds.
	function limitTranscript(claude: ClaudeSessionId, resetsAt: number | null = RESET): string {
		const path = join(dir, 'transcripts', `${claude}.jsonl`);
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		const limits = resetsAt === null ? {} : { apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: 'five_hour' } }, quotaLimits: { status: 'rejected', resetsAt: resetsAt / 1000, rateLimitType: 'five_hour' } };
		const failed = { type: 'assistant', isSidechain: false, message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: HIT }] }, error: 'rate_limit', isApiErrorMessage: true, ...limits };
		writeFileSync(path, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n${JSON.stringify(failed)}\n${JSON.stringify({ type: 'system', subtype: 'turn_duration' })}\n`);
		return path;
	}

	async function hitLimit(client: TestClient, { id, claude }: { id: SessionId; claude: ClaudeSessionId }, resetsAt: number | null = RESET): Promise<void> {
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('StopFailure-docs-example', claude, { last_assistant_message: HIT, transcript_path: limitTranscript(claude, resetsAt) }));
		if (resetsAt !== null) await untilRealTime(() => client.session(id)?.limit?.resetsAt === resetsAt);
	}

	const continues = () => fake.of('submit').filter(([, text]) => text === 'continue');

	// The hub looks every five seconds for a continue that is due and then waits five seconds for Claude Code to confirm it, so the clock stops at the moment it is sent.
	async function untilContinues(client: TestClient, id: SessionId, sent: number): Promise<void> {
		const due = client.session(id)?.limit?.continuesAt;
		if (due === null || due === undefined) throw new Error('no continue is planned');
		if (due > Date.now()) await vi.advanceTimersByTimeAsync(due - Date.now());
		await stepUntil(() => continues().length === sent, 10_000);
	}
	const notices = (client: TestClient, id: SessionId) => client.chat(id).flatMap((item) => (item.kind === 'notice' ? [item.text] : []));

	test('a session that ran into a plan limit shows when the limit resets, gets continue a minute after that, and works again', async () => {
		const client = await startHub();
		const session = await ready(client);
		await hitLimit(client, session);
		expect(client.session(session.id)).toMatchObject({ state: 'failed', limit: { resetsAt: RESET, continuesAt: RESET + 60_000 } });
		expect(notices(client, session.id)).toEqual([HIT]);

		await vi.advanceTimersByTimeAsync(RESET + 50_000 - Date.now());
		expect(continues()).toEqual([]);
		await untilContinues(client, session.id, 1);
		expect(Date.now()).toBeLessThan(RESET + 66_000);
		expect(continues()).toEqual([[`orfoni-${session.id}`, 'continue']]);
		expect(notices(client, session.id)).toEqual([HIT, 'The limit has reset, so orfoni sends continue.']);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'continue' }));
		expect(client.session(session.id)).toMatchObject({ state: 'working', limit: null });
		expect(client.chat(session.id).at(-1)).toMatchObject({ kind: 'user', text: 'continue' });

		await vi.advanceTimersByTimeAsync(600_000);
		expect(continues()).toHaveLength(1);
		expect(logs).toEqual([]);
	});

	test('the sessions a limit stopped together continue one after the other', async () => {
		const client = await startHub();
		const first = await ready(client);
		const second = await ready(client);
		await hitLimit(client, first);
		await hitLimit(client, second);
		await untilContinues(client, first.id, 1);
		await step(2000);
		expect(continues()).toEqual([[`orfoni-${first.id}`, 'continue']]);
		await hub.hook(first.id, body('UserPromptSubmit', first.claude, { prompt: 'continue' }));
		await stepUntil(() => continues().length === 2);
		expect(continues()).toEqual([[`orfoni-${first.id}`, 'continue'], [`orfoni-${second.id}`, 'continue']]);
	});

	test('a turn that failed on an error no continue gets past, or on a rate limit whose transcript names no reset, gets no continue', async () => {
		const client = await startHub();
		const refused = await ready(client);
		await hub.hook(refused.id, body('UserPromptSubmit', refused.claude, { prompt: 'hi' }));
		await hub.hook(refused.id, body('StopFailure-docs-example', refused.claude, { error: 'invalid_request', transcript_path: limitTranscript(refused.claude) }));
		const unnamed = await ready(client);
		await hitLimit(client, unnamed, null);
		const missing = await ready(client);
		await hub.hook(missing.id, body('UserPromptSubmit', missing.claude, { prompt: 'hi' }));
		await hub.hook(missing.id, body('StopFailure-docs-example', missing.claude, { transcript_path: join(dir, 'transcripts', `${missing.claude}.jsonl`) }));
		// The file is named after another conversation, so it is not the session's own.
		const foreign = await ready(client);
		await hub.hook(foreign.id, body('UserPromptSubmit', foreign.claude, { prompt: 'hi' }));
		await hub.hook(foreign.id, body('StopFailure-docs-example', foreign.claude, { transcript_path: limitTranscript(unnamed.claude) }));
		await step(3000);
		expect(client.session(refused.id)).toMatchObject({ state: 'failed', limit: null, apiError: null });
		for (const { id } of [unnamed, missing, foreign]) expect(client.session(id)).toMatchObject({ state: 'failed', limit: { resetsAt: null, continuesAt: null } });
		await step(RESET + 600_000 - Date.now());
		expect(continues()).toEqual([]);
		expect(logs.toSorted()).toEqual([missing, foreign].map(({ id }) => `orfoni-hub: session ${id} ran into a rate limit, and its transcript does not say when that resets, so orfoni sends it no continue`).sort());
	});

	test('a failure Claude Code writes a moment after its hook is still read', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		const path = limitTranscript(claude);
		const written = readFileSync(path, 'utf8');
		writeFileSync(path, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
		await hub.hook(id, body('StopFailure-docs-example', claude, { last_assistant_message: HIT, transcript_path: path }));
		await step(500);
		writeFileSync(path, written);
		await stepUntil(() => client.session(id)?.limit?.resetsAt === RESET);
		expect(client.session(id)?.limit).toEqual({ resetsAt: RESET, continuesAt: RESET + 60_000 });
	});

	test('a message from you, or stopping the session, before the limit resets leaves nothing to continue', async () => {
		const client = await startHub();
		const messaged = await ready(client);
		const stopped = await ready(client);
		await hitLimit(client, messaged);
		await hitLimit(client, stopped);
		await hub.hook(messaged.id, body('UserPromptSubmit', messaged.claude, { prompt: 'never mind, do this instead' }));
		await hub.hook(messaged.id, body('Stop', messaged.claude));
		await client.ok('stopSession', { sessionId: stopped.id });
		expect(client.session(messaged.id)?.limit).toBeNull();
		expect(client.session(stopped.id)).toMatchObject({ state: 'offline', limit: null });
		await vi.advanceTimersByTimeAsync(RESET + 600_000 - Date.now());
		expect(continues()).toEqual([]);
		expect(fake.of('newSession')).toHaveLength(2);
	});

	test('with the setting off no continue is planned, and changing it replans the sessions that wait on a limit', async () => {
		const client = await startHub();
		expect(await client.ok('hubStatus', {})).toMatchObject({ automation: { settings: { continueAfterLimit: true } } });
		expect(await client.ok('setPlanSettings', { continueAfterLimit: false })).toMatchObject({ settings: { continueAfterLimit: false, startWindowAt: null } });
		const session = await ready(client);
		await hitLimit(client, session);
		expect(client.session(session.id)?.limit).toEqual({ resetsAt: RESET, continuesAt: null });
		await client.ok('setPlanSettings', { continueAfterLimit: true });
		expect(client.session(session.id)?.limit).toEqual({ resetsAt: RESET, continuesAt: RESET + 60_000 });
		await client.ok('setPlanSettings', { continueAfterLimit: false });
		expect(client.session(session.id)?.limit).toEqual({ resetsAt: RESET, continuesAt: null });
		expect(await client.ok('setPlanSettings', {})).toMatchObject({ settings: { continueAfterLimit: false } });
		await vi.advanceTimersByTimeAsync(RESET + 600_000 - Date.now());
		expect(continues()).toEqual([]);
		expect(notices(client, session.id)).toEqual([HIT]);
	});

	test('a continue the limit refuses again is sent again five minutes later, and after three in a row the hub says so and sends no more until you write', async () => {
		const client = await startHub();
		const session = await ready(client);
		const { id, claude } = session;
		await hitLimit(client, session);
		const refuse = async (sent: number) => {
			await untilContinues(client, id, sent);
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'continue' }));
			await hub.hook(id, body('StopFailure-docs-example', claude, { last_assistant_message: HIT, transcript_path: limitTranscript(claude) }));
			await untilRealTime(() => client.session(id)?.limit?.resetsAt === RESET);
		};
		await refuse(1);
		const refusedAt = Date.now();
		expect(client.session(id)?.limit).toEqual({ resetsAt: RESET, continuesAt: refusedAt + 300_000 });
		await refuse(2);
		expect(Date.now()).toBeGreaterThanOrEqual(refusedAt + 300_000);
		await refuse(3);
		expect(client.session(id)?.limit).toEqual({ resetsAt: RESET, continuesAt: null });
		expect(notices(client, id).at(-1)).toBe('The limit refused 3 continues in a row, so orfoni sends no more. A message from you starts it again.');
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toHaveLength(3);

		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'go on' }));
		await hub.hook(id, body('StopFailure-docs-example', claude, { last_assistant_message: HIT, transcript_path: limitTranscript(claude, Date.now() + 3_600_000) }));
		await untilRealTime(() => (client.session(id)?.limit?.continuesAt ?? null) !== null);
		expect(client.session(id)?.limit?.continuesAt).toBe(Date.now() + 3_660_000);
	});

	test('a continue Claude Code does not confirm says so in the chat and is not sent twice', async () => {
		const client = await startHub();
		const session = await ready(client);
		await hitLimit(client, session);
		await untilContinues(client, session.id, 1);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(continues()).toHaveLength(1);
		expect(notices(client, session.id).at(-1)).toBe('orfoni could not send continue: Claude Code did not confirm the message within 5 s');
		expect(client.session(session.id)).toMatchObject({ state: 'failed', limit: { resetsAt: RESET, continuesAt: null } });
		expect(logs).toEqual([`orfoni-hub: sending continue to session ${session.id} failed: Claude Code did not confirm the message within 5 s`]);
	});
});

describe('API errors', () => {
	const LOST = 'API Error: Connection lost mid-response. The response above may be incomplete.';
	const continues = () => fake.of('submit').filter(([, text]) => text === 'continue');
	const notices = (client: TestClient, id: SessionId) => client.chat(id).flatMap((item) => (item.kind === 'notice' ? [item.text] : []));
	const failedNotices = (client: TestClient) => client.messages.filter((message) => message.type === 'notice' && message.kind === 'failed');

	async function fail(id: SessionId, claude: ClaudeSessionId, prompt = 'hi', error = 'server_error'): Promise<void> {
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt }));
		await hub.hook(id, body('StopFailure-docs-example', claude, { error, error_details: 'ECONNRESET', last_assistant_message: LOST }));
	}

	// The hub looks every five seconds for a continue that is due, so the clock stops at the moment it is sent.
	async function untilContinues(client: TestClient, id: SessionId, sent: number): Promise<void> {
		const due = client.session(id)?.apiError?.continuesAt;
		if (due === null || due === undefined) throw new Error('no continue is planned');
		if (due > Date.now()) await vi.advanceTimersByTimeAsync(due - Date.now());
		await stepUntil(() => continues().length === sent, 10_000);
	}

	test('a turn that ended on a lost connection gets continue half a minute later, with no notice that it failed, and works again', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await fail(id, claude);
		const failedAt = Date.now();
		expect(client.session(id)).toMatchObject({ state: 'failed', limit: null, apiError: { continuesAt: failedAt + 30_000 } });
		expect(notices(client, id)).toEqual([LOST]);
		expect(failedNotices(client)).toEqual([]);

		await vi.advanceTimersByTimeAsync(25_000);
		expect(continues()).toEqual([]);
		await untilContinues(client, id, 1);
		expect(Date.now()).toBeLessThan(failedAt + 36_000);
		expect(continues()).toEqual([[`orfoni-${id}`, 'continue']]);
		expect(notices(client, id)).toEqual([LOST, 'orfoni sends continue after the API error.']);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'continue' }));
		expect(client.session(id)).toMatchObject({ state: 'working', apiError: null });
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'user', text: 'continue' });

		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toHaveLength(1);
		expect(logs).toEqual([]);
	});

	test('an overloaded API gets continue too, and an error no continue gets past gets none and a notice as before', async () => {
		const client = await startHub();
		const overloaded = await ready(client);
		await fail(overloaded.id, overloaded.claude, 'hi', 'overloaded');
		const others = await Promise.all(['authentication_failed', 'billing_error', 'invalid_request', 'unknown'].map(async (error) => {
			const session = await ready(client);
			await fail(session.id, session.claude, 'hi', error);
			return session;
		}));
		for (const { id } of others) expect(client.session(id)).toMatchObject({ state: 'failed', apiError: null });
		expect(failedNotices(client)).toHaveLength(others.length);
		await untilContinues(client, overloaded.id, 1);
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toEqual([[`orfoni-${overloaded.id}`, 'continue']]);
	});

	test('a continue that fails again is sent again two minutes later, then ten, and after the third the hub says so, tells the apps, and sends no more until you write', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await fail(id, claude);
		await untilContinues(client, id, 1);
		await fail(id, claude, 'continue');
		expect(client.session(id)?.apiError?.continuesAt).toBe(Date.now() + 120_000);
		await untilContinues(client, id, 2);
		await fail(id, claude, 'continue');
		expect(client.session(id)?.apiError?.continuesAt).toBe(Date.now() + 600_000);
		await untilContinues(client, id, 3);
		expect(failedNotices(client)).toEqual([]);
		await fail(id, claude, 'continue');
		expect(client.session(id)).toMatchObject({ state: 'failed', apiError: { continuesAt: null } });
		expect(notices(client, id).at(-1)).toBe('The API failed on 3 continues in a row, so orfoni sends no more. A message from you starts it again.');
		expect(failedNotices(client)).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(continues()).toHaveLength(3);

		await fail(id, claude, 'go on');
		expect(client.session(id)?.apiError?.continuesAt).toBe(Date.now() + 30_000);
	});

	test('a message from you, or stopping the session, before the continue leaves nothing to continue', async () => {
		const client = await startHub();
		const messaged = await ready(client);
		const stopped = await ready(client);
		await fail(messaged.id, messaged.claude);
		await fail(stopped.id, stopped.claude);
		await hub.hook(messaged.id, body('UserPromptSubmit', messaged.claude, { prompt: 'never mind, do this instead' }));
		await hub.hook(messaged.id, body('Stop', messaged.claude));
		await client.ok('stopSession', { sessionId: stopped.id });
		expect(client.session(messaged.id)?.apiError).toBeNull();
		expect(client.session(stopped.id)).toMatchObject({ state: 'offline', apiError: null });
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toEqual([]);
	});

	// Claude Code 2.1.346 sums up a conversation in the background, about 54 minutes after its last turn or while one runs, and sends StopFailure under the session's own ID when the API drops that request, with nothing about it in the transcript.
	function transcriptOf(claude: ClaudeSessionId, ...entries: object[]): string {
		const path = join(dir, 'transcripts', `${claude}.jsonl`);
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
		return path;
	}
	const asked = { type: 'user', isSidechain: false, message: { role: 'user', content: 'hi' } };
	const replied = { type: 'assistant', isSidechain: false, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } };
	const calledTool = { type: 'assistant', isSidechain: false, message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } };
	const dropped = { type: 'assistant', isSidechain: false, message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: LOST }] }, error: 'server_error', isApiErrorMessage: true };
	const ignored = (id: SessionId) => `orfoni-hub: session ${id} reported server_error for no turn of its own, so it stands as it did`;

	test('a failure Claude Code reports after the turn has ended changes nothing and gets no continue', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'server_error', last_assistant_message: LOST, transcript_path: transcriptOf(claude, asked, replied) }));
		await step(3000);
		expect(client.session(id)).toMatchObject({ state: 'answered', apiError: null });
		expect(notices(client, id)).toEqual([]);
		expect(failedNotices(client)).toEqual([]);
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toEqual([]);
		expect(logs).toContain(ignored(id));
	});

	test('a failure reported after a turn that failed does not plan another continue', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await fail(id, claude, 'hi', 'authentication_failed');
		await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'server_error', last_assistant_message: LOST, transcript_path: transcriptOf(claude, asked, { ...dropped, error: 'authentication_failed' }) }));
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(client.session(id)).toMatchObject({ state: 'failed', apiError: null });
		expect(continues()).toEqual([]);
	});

	test('a failure reported during a turn that goes on changes nothing, keeps an open approval, and gets no continue, also when an earlier turn failed', async () => {
		const client = await startHub();
		const working = await ready(client);
		const asking = await ready(client);
		const early = await ready(client);
		for (const { id, claude } of [working, asking, early]) await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		void hub.hook(asking.id, body('PermissionRequest', asking.claude));
		const transcripts = [[working, [asked, calledTool]], [asking, [asked, calledTool]], [early, [asked, dropped, asked]]] as const;
		for (const [{ id, claude }, entries] of transcripts) await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'server_error', last_assistant_message: LOST, transcript_path: transcriptOf(claude, ...entries) }));
		await stepUntil(() => [working, asking, early].every(({ id }) => logs.includes(ignored(id))));
		expect(client.session(working.id)).toMatchObject({ state: 'working', apiError: null });
		expect(client.session(early.id)).toMatchObject({ state: 'working', apiError: null });
		expect(client.session(asking.id)).toMatchObject({ state: 'needs_approval', apiError: null });
		expect(client.chat(asking.id).at(-1)).toMatchObject({ kind: 'approval', status: 'pending' });
		await vi.advanceTimersByTimeAsync(1_200_000);
		expect(continues()).toEqual([]);
	});

	test('a turn whose transcript ends on the lost connection gets continue', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'server_error', last_assistant_message: LOST, transcript_path: transcriptOf(claude, asked, calledTool, dropped, { type: 'last-prompt' }) }));
		await untilRealTime(() => client.state(id) === 'failed');
		await untilContinues(client, id, 1);
		expect(continues()).toEqual([[`orfoni-${id}`, 'continue']]);
		expect(logs).toEqual([]);
	});
});

describe('refusals', () => {
	const OPUS_5_6 = 'claude-opus-5-6';
	const OPUS_5_5 = 'claude-opus-5-5';
	const FABLE = 'claude-fable-5-2';
	const OPUS_4_8 = 'claude-opus-4-8';
	const NAMES: Record<string, string> = { [OPUS_5_6]: 'Opus 5.6', [OPUS_5_5]: 'Opus 5.5', [FABLE]: 'Fable 5.2', [OPUS_4_8]: 'Opus 4.8' };
	const refusedText = (model: string) => `API Error: ${NAMES[model]} can't help with this. Start a new session to continue.`;
	const MALFORMED = 'API Error: 400 The request was malformed.';
	const launches = () => fake.of('newSession').map(([, , , command]) => command as string[]);
	const continues = () => launches().filter((command) => command.at(-2) === '--' && command.at(-1) === 'continue');
	const notices = (client: TestClient, id: SessionId) => client.chat(id).flatMap((item) => (item.kind === 'notice' ? [item.text] : []));
	const failedNotices = (client: TestClient) => client.messages.filter((message) => message.type === 'notice' && message.kind === 'failed');
	const pushNotices = (client: TestClient) => client.messages.filter((message) => message.type === 'notice' && message.kind === 'push');
	const reportModel = (id: SessionId, model: string) => hub.status(id, JSON.stringify({ model: { id: model, display_name: model }, effort: { level: 'high' } }));

	// The transcript ends on the entries Claude Code 2.1.337 writes for a message a model refused, or for another request the API turned away when no model is named.
	function refusalTranscript(claude: ClaudeSessionId, model: string | null): string {
		const path = join(dir, 'transcripts', `${claude}.jsonl`);
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		const prompt = { type: 'user', isSidechain: false, message: { role: 'user', content: 'Write the report' } };
		const refused = model === null ? [] : [{ type: 'system', subtype: 'model_refusal_no_fallback', isSidechain: false, level: 'warning', originalModel: model, apiRefusalCategory: 'general_harms' }];
		const failed = { type: 'assistant', isSidechain: false, message: { model: '<synthetic>', role: 'assistant', stop_reason: model === null ? 'stop_sequence' : 'refusal', content: [{ type: 'text', text: model === null ? MALFORMED : refusedText(model) }] }, error: 'invalid_request', isApiErrorMessage: true, ...(model === null ? {} : { refusingModel: model }) };
		const entries = [prompt, ...refused, failed, { type: 'last-prompt', lastPrompt: 'Write the report' }];
		writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
		return path;
	}

	async function onOpus(client: TestClient) {
		transcript = recordedConversation();
		const session = await ready(client);
		hub.status(session.id, JSON.stringify({ model: { id: OPUS_5_6, display_name: 'Opus 5.6' }, effort: { level: 'high' } }));
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'Write the report' }));
		return session;
	}

	async function refuse(id: SessionId, claude: ClaudeSessionId, model: string | null): Promise<void> {
		await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'invalid_request', last_assistant_message: model === null ? MALFORMED : refusedText(model), transcript_path: refusalTranscript(claude, model) }));
	}

	// Claude Code starts again on the conversation with continue on its command line, and takes it.
	async function takeContinue(id: SessionId, claude: ClaudeSessionId, sent: number): Promise<void> {
		await untilRealTime(() => continues().length === sent);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'continue' }));
	}

	test('a message Opus 5.6 refused goes on with Opus 5.5 on the same conversation, which gets continue, with a notice in the chat and none that the session failed', async () => {
		const client = await startHub();
		const { id, claude, settings } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		expect(fake.of('killSession')).toEqual([[`orfoni-${id}`]]);
		expect(launches()[1]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', OPUS_5_5, '--effort', 'high', '--permission-mode', 'default', '--', 'continue']);
		expect(notices(client, id)).toEqual([refusedText(OPUS_5_6), 'Opus 5.6 refused this message, so orfoni sends it to Opus 5.5.']);
		await takeContinue(id, claude, 1);
		expect(fake.of('submit')).toEqual([]);
		expect(client.session(id)).toMatchObject({ state: 'working', limit: null, apiError: null });
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'user', text: 'continue' });
		expect(failedNotices(client)).toEqual([]);
		expect(logs).toEqual([]);
	});

	test('each further refusal moves the message on, to Fable and then Opus 4.8, and once Opus 4.8 refuses it too nothing starts again, the chat says so, and the apps hear the session failed', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await takeContinue(id, claude, 1);
		await refuse(id, claude, OPUS_5_5);
		await untilRealTime(() => launches().length === 3);
		expect(launches()[2]).toContain(FABLE);
		expect(notices(client, id).at(-1)).toBe('Opus 5.5 refused this message, so orfoni sends it to Fable 5.2.');
		await takeContinue(id, claude, 2);
		await refuse(id, claude, FABLE);
		await untilRealTime(() => launches().length === 4);
		expect(launches()[3]).toContain(OPUS_4_8);
		expect(notices(client, id).at(-1)).toBe('Fable 5.2 refused this message, so orfoni sends it to Opus 4.8.');
		await takeContinue(id, claude, 3);
		expect(failedNotices(client)).toEqual([]);

		await refuse(id, claude, OPUS_4_8);
		await untilRealTime(() => failedNotices(client).length === 1);
		expect(notices(client, id).at(-1)).toBe('Opus 5.6, Opus 5.5, Fable 5.2 and Opus 4.8 refused this message, so orfoni tries no other model.');
		expect(client.session(id)).toMatchObject({ state: 'failed' });
		await vi.advanceTimersByTimeAsync(600_000);
		expect(launches()).toHaveLength(4);
		expect(continues()).toHaveLength(3);
		expect(logs).toEqual([]);
	});

	test('a turn that failed on invalid_request without a refusal starts nothing again and tells the apps the session failed', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, null);
		await untilRealTime(() => failedNotices(client).length === 1);
		expect(notices(client, id)).toEqual([MALFORMED]);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(launches()).toHaveLength(1);
		expect(continues()).toEqual([]);
	});

	test('a message from you after a switch starts the models afresh, so a refusal after it can go back to the model that refused first', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await takeContinue(id, claude, 1);
		await hub.hook(id, body('Stop', claude));
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Now write the summary' }));
		await refuse(id, claude, OPUS_5_5);
		await untilRealTime(() => launches().length === 3);
		await takeContinue(id, claude, 2);
		await refuse(id, claude, FABLE);
		await untilRealTime(() => launches().length === 4);
		await takeContinue(id, claude, 3);
		await refuse(id, claude, OPUS_4_8);
		await untilRealTime(() => launches().length === 5);
		expect(launches()[4]).toContain(OPUS_5_6);
		expect(notices(client, id).at(-1)).toBe('Opus 4.8 refused this message, so orfoni sends it to Opus 5.6.');
	});

	test('Stop while the hub ends Claude Code to start it on another model keeps it from starting again', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		writeStat(1000, '1');
		const running = vi.spyOn(Registry.prototype, 'running');
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => fake.of('killSession').length > 0);
		await client.ok('stopSession', { sessionId: id });
		rmSync(join(dir, 'root/proc/1000'), { recursive: true, force: true });
		// The hub reads /proc for real while it waits for Claude Code to exit. A read that was on its way when the process went still finds it, and once it comes back after the jump in fake time, it finds the deadline passed too. So time jumps only once the hub has seen the process gone.
		await stepUntil(() => running.mock.calls.some(([pid], call) => pid === 1000 && running.mock.settledResults[call]?.type === 'fulfilled' && running.mock.settledResults[call]?.value === false));
		await vi.advanceTimersByTimeAsync(600_000);
		expect(launches()).toHaveLength(1);
		expect(client.session(id)).toMatchObject({ state: 'offline' });
		expect(logs).toEqual([]);
	});

	test('a Claude Code that does not take the continue within 30 s says so in the chat, and nothing more is sent', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await step(31_000);
		await untilRealTime(() => notices(client, id).length === 3);
		expect(notices(client, id).at(-1)).toBe('orfoni could not send this message to Opus 5.5: claude did not confirm the message within 30 s');
		expect(logs).toEqual([`orfoni-hub: moving the refused message of session ${id} to ${OPUS_5_5} failed: claude did not confirm the message within 30 s`]);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(continues()).toHaveLength(1);
		expect(fake.of('submit')).toEqual([]);
		expect(launches()).toHaveLength(2);
	});

	// A phone shows the model only under More, so without a notice the session would go on on another model unnoticed.
	test('a switch of model tells the apps once, as a push by the title of the session, and the session says which model refused and where it went while it runs there', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		expect(pushNotices(client)).toEqual([{ type: 'notice', sessionId: id, kind: 'push', title: 'Write the report', body: 'Opus 5.6 refused a message in proj, so orfoni moved the session to Opus 5.5' }]);
		expect(client.session(id)?.modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		await takeContinue(id, claude, 1);
		reportModel(id, OPUS_5_5);
		await hub.hook(id, body('Stop', claude));
		expect(client.session(id)?.modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		expect(pushNotices(client)).toHaveLength(1);
	});

	test('a second switch tells the apps again, naming both models that refused', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await takeContinue(id, claude, 1);
		await refuse(id, claude, OPUS_5_5);
		await untilRealTime(() => launches().length === 3);
		expect(pushNotices(client).map((notice) => notice.type === 'notice' && notice.body)).toEqual(['Opus 5.6 refused a message in proj, so orfoni moved the session to Opus 5.5', 'Opus 5.6 and Opus 5.5 refused a message in proj, so orfoni moved the session to Fable 5.2']);
		expect(client.session(id)?.modelSwitch).toEqual({ refusedBy: [OPUS_5_6, OPUS_5_5], to: FABLE });
	});

	test('the session no longer says it moved once Claude Code reports another model, such as one picked in the app', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await takeContinue(id, claude, 1);
		reportModel(id, OPUS_5_5);
		reportModel(id, 'claude-sonnet-4-6');
		expect(client.session(id)?.modelSwitch).toBeNull();
	});

	test('a hub restart keeps that the session moved to another model, without telling the apps again', async () => {
		const client = await startHub();
		const { id, claude } = await onOpus(client);
		await refuse(id, claude, OPUS_5_6);
		await untilRealTime(() => launches().length === 2);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && (JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { sessions: { modelSwitch?: unknown }[] }).sessions.some((session) => session.modelSwitch));
		hub.close();

		const after = await startHub(fakeTmux([`orfoni-${id}`]));
		expect(((await after.ok('listSessions', {})) as SessionSummary[])[0]?.modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		reportModel(id, OPUS_5_5);
		expect(after.session(id)?.modelSwitch).toEqual({ refusedBy: [OPUS_5_6], to: OPUS_5_5 });
		expect(pushNotices(after)).toEqual([]);
	});
});

describe('window start', () => {
	const MINUTE = 60_000;
	const HOUR = 60 * MINUTE;
	// The time of day half an hour after the tests' clock starts, in the time zone they run in, as the hub reads it.
	const START_AT = T0 + 30 * MINUTE;
	const startWindowAt = new Date(START_AT).getHours() * 60 + new Date(START_AT).getMinutes();
	const clock = (time: number) => new Date(time).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });
	const automation = async (client: TestClient) => ((await client.ok('hubStatus', {})) as HubStatus).automation;
	const fresh = () => ({ plan: { fiveHour: { resetsAt: Date.now() + 5 * HOUR, usedPercent: 0 }, sevenDay: null }, problem: null, limited: false });

	test('the hub has no exchange with Claude of its own until it is given a start time, and none once that is taken away', async () => {
		const client = await startHub();
		expect(await automation(client)).toEqual({ settings: { continueAfterLimit: true, startWindowAt: null }, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, nextWindowStartAt: null, lastWindowStart: null });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(exchanges).toEqual([]);
		// The start time passed half an hour ago, so a start is due now.
		expect(await client.ok('setPlanSettings', { startWindowAt })).toMatchObject({ settings: { continueAfterLimit: true, startWindowAt }, nextWindowStartAt: Date.now() });
		expect(await client.ok('setPlanSettings', { startWindowAt: null })).toMatchObject({ settings: { startWindowAt: null }, nextWindowStartAt: null });
		await vi.advanceTimersByTimeAsync(HOUR);
		expect(exchanges).toEqual([]);
	});

	test('from the start time on the hub has one short exchange with Claude a day, and shows the window that started and when the next start is', async () => {
		const client = await startHub();
		expect(await client.ok('setPlanSettings', { startWindowAt })).toMatchObject({ nextWindowStartAt: START_AT, lastWindowStart: null });
		await vi.advanceTimersByTimeAsync(29 * MINUTE);
		expect(exchanges).toEqual([]);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(exchanges).toHaveLength(1);
		const ranAt = exchanges[0]!;
		expect(ranAt - START_AT).toBeLessThan(MINUTE);
		expect(await client.ok('hubStatus', {})).toMatchObject({
			plan: { fiveHour: { resetsAt: ranAt + 5 * HOUR, usedPercent: 0 }, sevenDay: null },
			automation: { nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: { at: ranAt, started: true, resetsAt: ranAt + 5 * HOUR, problem: null } },
		});
		expect(logs).toEqual([`orfoni-hub: started a 5-hour window at ${clock(ranAt)}, which resets at ${clock(ranAt + 5 * HOUR)}`]);
		await vi.advanceTimersByTimeAsync(23 * HOUR + 58 * MINUTE);
		expect(exchanges).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(exchanges).toHaveLength(2);
	});

	test('a window that a session reports as running at the start time is waited out, and the hub starts one a minute after it resets', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		const resetsAt = T0 + 50 * MINUTE;
		hub.status(id, statusLine({ rate_limits: { five_hour: { used_percentage: 40, resets_at: resetsAt / 1000 } } }));
		expect(await client.ok('setPlanSettings', { startWindowAt })).toMatchObject({ nextWindowStartAt: resetsAt + MINUTE });
		await vi.advanceTimersByTimeAsync(resetsAt + 30_000 - Date.now());
		expect(exchanges).toEqual([]);
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(exchanges).toHaveLength(1);
		expect(exchanges[0]).toBeGreaterThanOrEqual(resetsAt + MINUTE);
	});

	test('an exchange that lands in a window the hub did not know of is had again a minute after that window resets', async () => {
		const client = await startHub();
		const resetsAt = T0 + 60 * MINUTE;
		exchange = () => (exchanges.length === 1 ? { plan: { fiveHour: { resetsAt, usedPercent: 80 }, sevenDay: null }, problem: null, limited: false } : fresh());
		await client.ok('setPlanSettings', { startWindowAt });
		await vi.advanceTimersByTimeAsync(31 * MINUTE);
		expect(exchanges).toHaveLength(1);
		expect(await automation(client)).toMatchObject({ nextWindowStartAt: resetsAt + MINUTE, lastWindowStart: { at: exchanges[0], started: false, resetsAt, problem: null } });
		expect(logs).toEqual([`orfoni-hub: a 5-hour window was running at ${clock(exchanges[0]!)} and resets at ${clock(resetsAt)}, so orfoni tries again at ${clock(resetsAt + MINUTE)}`]);
		await vi.advanceTimersByTimeAsync(29 * MINUTE);
		expect(exchanges).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(exchanges).toHaveLength(2);
		expect(await automation(client)).toMatchObject({ nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: { at: exchanges[1], started: true, resetsAt: exchanges[1]! + 5 * HOUR } });
	});

	test('an exchange that fails shows why and is tried again a quarter of an hour later', async () => {
		const client = await startHub();
		exchange = () => {
			if (exchanges.length === 1) throw new Error('spawn claude ENOENT');
			return fresh();
		};
		await client.ok('setPlanSettings', { startWindowAt });
		await vi.advanceTimersByTimeAsync(31 * MINUTE);
		const failedAt = exchanges[0]!;
		expect(await client.ok('hubStatus', {})).toMatchObject({ plan: null, automation: { nextWindowStartAt: failedAt + 15 * MINUTE, lastWindowStart: { at: failedAt, started: false, resetsAt: null, problem: 'spawn claude ENOENT' } } });
		expect(logs).toEqual([`orfoni-hub: starting a 5-hour window at ${clock(failedAt)} failed: spawn claude ENOENT, so orfoni tries again at ${clock(failedAt + 15 * MINUTE)}`]);
		await vi.advanceTimersByTimeAsync(16 * MINUTE);
		expect(exchanges).toHaveLength(2);
		expect(await automation(client)).toMatchObject({ lastWindowStart: { problem: null } });
	});

	// On 2026-12-23 the app went on showing the failure of a login that had expired overnight for hours after the login was renewed.
	test('a start that failed is no longer shown once a session reports a window, since what failed it has passed', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		exchange = () => ({ plan: { fiveHour: null, sevenDay: null }, problem: 'Failed to authenticate: this login reached its time limit', limited: false });
		await client.ok('setPlanSettings', { startWindowAt });
		await vi.advanceTimersByTimeAsync(6 * HOUR);
		expect(await automation(client)).toMatchObject({ nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: { resetsAt: null, problem: 'Failed to authenticate: this login reached its time limit' } });
		hub.status(id, statusLine({ rate_limits: { five_hour: { used_percentage: 1, resets_at: (Date.now() + 5 * HOUR) / 1000 } } }));
		expect(await automation(client)).toMatchObject({ nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: null });
	});

	test('a start the plan limit refuses says so and is not tried again that day when the limit names no reset', async () => {
		const client = await startHub();
		exchange = () => ({ plan: { fiveHour: null, sevenDay: null }, problem: "You've hit your weekly limit", limited: true });
		await client.ok('setPlanSettings', { startWindowAt });
		await vi.advanceTimersByTimeAsync(6 * HOUR);
		expect(exchanges).toHaveLength(1);
		expect(await automation(client)).toMatchObject({ nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: { resetsAt: null, problem: "You've hit your weekly limit" } });
	});

	test('a restart keeps the start time and the last start, so the hub starts no second window that day', async () => {
		const client = await startHub();
		await client.ok('setPlanSettings', { startWindowAt });
		await vi.advanceTimersByTimeAsync(31 * MINUTE);
		const ranAt = exchanges[0]!;
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).plan?.lastWindowStart?.at === ranAt);
		hub.close();
		const after = await startHub();
		expect(await automation(after)).toMatchObject({ settings: { startWindowAt }, nextWindowStartAt: START_AT + 24 * HOUR, lastWindowStart: { at: ranAt, started: true, resetsAt: ranAt + 5 * HOUR, problem: null } });
		await vi.advanceTimersByTimeAsync(6 * HOUR);
		expect(exchanges).toHaveLength(1);
	});
});

describe('scheduled messages', () => {
	const TEN_PM = T0 + 9 * 3_600_000;
	const typed = () => fake.of('submit').map(([, text]) => text);
	const waiting = (client: TestClient, id: SessionId): ScheduledMessage[] => client.session(id)?.scheduled ?? [];
	const failedNotices = (client: TestClient) => client.messages.flatMap((message) => (message.type === 'notice' && message.kind === 'failed' ? [message] : []));

	async function schedule(client: TestClient, sessionId: SessionId, text: string, sendAt = TEN_PM, files: Partial<Params<'scheduleMessage'>> = {}): Promise<ScheduledId> {
		const before = new Set(waiting(client, sessionId).map((message) => message.id));
		await client.ok('scheduleMessage', { sessionId, text, images: [], documents: [], sendAt, ...files });
		return waiting(client, sessionId).find((message) => !before.has(message.id))!.id;
	}

	// Moves the clock on without running the hub's checks of every second in between, which would take seconds for the hours here.
	function waitUntil(at: number): void {
		if (at > Date.now()) vi.setSystemTime(at);
	}

	// The hub looks every five seconds for a message that is due, so the clock stops at the moment it goes.
	async function untilTyped(count: number, at = TEN_PM): Promise<void> {
		waitUntil(at);
		await stepUntil(() => typed().length === count, 10_000);
	}

	async function takes(client: TestClient, { id, claude }: { id: SessionId; claude: ClaudeSessionId }, prompt: string, left: number): Promise<void> {
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt }));
		await untilRealTime(() => waiting(client, id).length === left);
	}

	async function restart(saved: string, running: string[] = []): Promise<TestClient> {
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(saved));
		hub.close();
		return startHub(fakeTmux(running));
	}

	test('a message goes at its time, while no app is open, and leaves the schedule once Claude Code has confirmed it', async () => {
		const client = await startHub();
		const session = await ready(client);
		const scheduledId = await schedule(client, session.id, 'Start on part two');
		expect(waiting(client, session.id)).toEqual([{ id: scheduledId, text: 'Start on part two', images: 0, documents: [], sendAt: TEN_PM, problem: null }]);
		client.close();
		waitUntil(TEN_PM - 30_000);
		await step(29_000);
		expect(typed()).toEqual([]);
		await untilTyped(1);
		expect(Date.now()).toBeLessThan(TEN_PM + 6000);
		expect(fake.of('submit')).toEqual([[`orfoni-${session.id}`, 'Start on part two']]);

		const later = new TestClient(hub);
		expect(await later.ok('listSessions', {})).toEqual([expect.objectContaining({ scheduled: [expect.objectContaining({ id: scheduledId })] })]);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'Start on part two' }));
		await untilRealTime(() => later.session(session.id)?.scheduled.length === 0);
		expect(later.session(session.id)).toMatchObject({ state: 'working', turnFrom: 'you' });
		await vi.advanceTimersByTimeAsync(600_000);
		expect(typed()).toHaveLength(1);
		expect(failedNotices(later)).toEqual([]);
		expect(logs).toEqual([]);
	});

	test('a message goes into a turn that is under way, as one sent then would, and a command leaves without a confirmation', async () => {
		const client = await startHub();
		const session = await ready(client);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'hi' }));
		await schedule(client, session.id, 'Also check the logs');
		await untilTyped(1);
		await takes(client, session, 'Also check the logs', 0);
		await schedule(client, session.id, '/compact', Date.now() + 60_000);
		await untilTyped(2, Date.now() + 60_000);
		await untilRealTime(() => waiting(client, session.id).length === 0);
		expect(typed()).toEqual(['Also check the logs', '/compact']);
	});

	test('two messages of a session go in the order of their times, the second once Claude Code has confirmed the first', async () => {
		const client = await startHub();
		const session = await ready(client);
		await schedule(client, session.id, 'second', TEN_PM + 1000);
		await schedule(client, session.id, 'first', TEN_PM);
		expect(waiting(client, session.id).map(({ text }) => text)).toEqual(['first', 'second']);
		await untilTyped(1, TEN_PM + 1000);
		await step(2000);
		expect(typed()).toEqual(['first']);
		await takes(client, session, 'first', 1);
		await stepUntil(() => typed().length === 2);
		expect(typed()).toEqual(['first', 'second']);
		await takes(client, session, 'second', 0);
	});

	test('a message whose time comes while Claude waits for an answer goes once you have given it', async () => {
		const client = await startHub();
		const session = await ready(client);
		await schedule(client, session.id, 'and then this');
		waitUntil(TEN_PM - 10_000);
		void hub.hook(session.id, body('PermissionRequest', session.claude));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(typed()).toEqual([]);
		expect(waiting(client, session.id)).toMatchObject([{ text: 'and then this', problem: null }]);
		const approval = client.chat(session.id).find((item) => item.kind === 'approval');
		if (approval?.kind !== 'approval') throw new Error('expected an approval');
		await client.ok('decide', { requestId: approval.requestId, decision: { type: 'allow' } });
		await stepUntil(() => typed().length === 1, 10_000);
		await takes(client, session, 'and then this', 0);
		expect(failedNotices(client)).toEqual([]);
	});

	test('Claude asking something while the hub waits for Claude Code to take input keeps the message waiting, without a problem', async () => {
		const client = await startHub();
		const session = await start(client);
		await schedule(client, session.id, 'go on', Date.now());
		await hub.hook(session.id, body('SessionStart', session.claude));
		void hub.hook(session.id, body('PermissionRequest', session.claude));
		await step(10_000);
		expect(typed()).toEqual([]);
		expect(waiting(client, session.id)).toMatchObject([{ text: 'go on', problem: null }]);
	});

	test('a message to a session that ended starts it again on the model, effort and mode it ran on, after a hub restart too', async () => {
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		transcripts.set(claude, [entry('user', 'hi'), entry('assistant', [{ type: 'text', text: 'done' }], 'end_turn')]);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi', permission_mode: 'auto' }));
		await hub.hook(id, body('Stop', claude, { permission_mode: 'auto' }));
		hub.status(id, JSON.stringify({ model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' }, effort: { level: 'max' } }));
		await client.ok('stopSession', { sessionId: id });
		await schedule(client, id, 'Start on part two');

		const after = await restart('Start on part two');
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ state: 'offline', scheduled: [expect.objectContaining({ text: 'Start on part two', sendAt: TEN_PM })] })]);
		waitUntil(TEN_PM);
		await stepUntil(() => fake.of('newSession').length === 1, 10_000);
		expect(fake.of('newSession')[0]?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--model', 'claude-opus-5-5', '--effort', 'max', '--permission-mode', 'auto', '--', 'Start on part two']);
		// Claude Code can take longer to start at night than you would wait for at the keyboard.
		await step(50_000);
		await hub.hook(id, body('SessionStart', claude, { source: 'resume' }));
		await takes(after, { id, claude }, 'Start on part two', 0);
		expect(typed()).toEqual([]);
	});

	test('a message whose time passed while the hub was down goes as soon as the hub is back', async () => {
		const client = await startHub();
		const session = await ready(client);
		await schedule(client, session.id, 'Start on part two');
		vi.setSystemTime(TEN_PM + 3_600_000);
		const after = await restart('Start on part two', [`orfoni-${session.id}`]);
		await untilTyped(1);
		expect(Date.now()).toBeLessThan(TEN_PM + 3_606_000);
		await takes(after, session, 'Start on part two', 0);
	});

	test('a message goes into no dialog that Claude Code has shown since before a hub restart, which Enter would answer with Yes', async () => {
		const client = await startHub();
		const session = await ready(client);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'hi' }));
		void hub.hook(session.id, body('PermissionRequest', session.claude));
		const scheduledId = await schedule(client, session.id, 'Start on part two');
		const after = await restart('Start on part two', [`orfoni-${session.id}`]);
		fake.screens.set(`orfoni-${session.id}`, screen('dialog-opens-on-yes'));
		waitUntil(TEN_PM);
		await stepUntil(() => failedNotices(after).length === 1, 10_000);
		expect(typed()).toEqual([]);
		expect(waiting(after, session.id)).toMatchObject([{ id: scheduledId, problem: 'Claude Code waits at a dialog in its terminal from before the hub restarted. Answer it there, then send this message.' }]);
		fake.screens.delete(`orfoni-${session.id}`);
		await after.ok('changeScheduled', { sessionId: session.id, scheduledId, sendAt: Date.now() });
		await stepUntil(() => typed().length === 1);
		await takes(after, session, 'Start on part two', 0);
	});

	test('a message Claude Code does not confirm within a minute stays with the reason, tells the apps once, and goes again only when you send it', async () => {
		const client = await startHub();
		const { id, claude } = await start(client, { title: 'Notes' });
		await hub.hook(id, body('SessionStart', claude));
		const scheduledId = await schedule(client, id, 'Start on part two');
		await untilTyped(1);
		await step(59_000);
		expect(waiting(client, id)).toMatchObject([{ problem: null }]);
		await step(2000);
		const problem = 'Claude Code did not confirm the message within 60 s';
		expect(waiting(client, id)).toEqual([{ id: scheduledId, text: 'Start on part two', images: 0, documents: [], sendAt: TEN_PM, problem }]);
		expect(failedNotices(client)).toEqual([{ type: 'notice', sessionId: id, kind: 'failed', title: 'Notes', body: `orfoni could not send your scheduled message in proj: ${problem}` }]);
		expect(logs).toEqual([`orfoni-hub: sending a scheduled message to session ${id} failed: ${problem}`]);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(typed()).toHaveLength(1);
		expect(failedNotices(client)).toHaveLength(1);

		await client.ok('changeScheduled', { sessionId: id, scheduledId, sendAt: 0 });
		expect(waiting(client, id)).toMatchObject([{ problem: null, sendAt: Date.now() }]);
		await untilRealTime(() => typed().length === 2);
		await takes(client, { id, claude }, 'Start on part two', 0);
	});

	test('a problem, and that the apps heard of it, survives a hub restart', async () => {
		const client = await startHub();
		const session = await ready(client);
		fake.typing.error = new AttachError('Claude Code did not attach the images within 30 s');
		await schedule(client, session.id, 'Start on part two', Date.now());
		await untilRealTime(() => failedNotices(client).length === 1);
		const after = await restart('did not attach the images', [`orfoni-${session.id}`]);
		await vi.advanceTimersByTimeAsync(600_000);
		expect(typed()).toEqual([]);
		expect(failedNotices(after)).toEqual([]);
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ scheduled: [expect.objectContaining({ problem: 'Claude Code did not attach the images within 30 s' })] })]);
	});

	test('Send now answers at once and sends without waiting for the next look at the clock', async () => {
		const client = await startHub();
		const session = await ready(client);
		const scheduledId = await schedule(client, session.id, 'Start on part two');
		const now = Date.now();
		await client.ok('changeScheduled', { sessionId: session.id, scheduledId, sendAt: now });
		await untilRealTime(() => typed().length === 1);
		expect(Date.now()).toBe(now);
		expect(waiting(client, session.id)).toMatchObject([{ text: 'Start on part two', sendAt: now, problem: null }]);
		await takes(client, session, 'Start on part two', 0);
	});

	test('a changed message goes with its new text at its new time, and a deleted one never', async () => {
		const client = await startHub();
		const session = await ready(client);
		const changed = await schedule(client, session.id, 'old words');
		const deleted = await schedule(client, session.id, 'never mind');
		await client.ok('changeScheduled', { sessionId: session.id, scheduledId: changed, text: 'new words', sendAt: TEN_PM + 3_600_000 });
		await client.ok('cancelScheduled', { sessionId: session.id, scheduledId: deleted });
		expect(waiting(client, session.id)).toMatchObject([{ id: changed, text: 'new words', sendAt: TEN_PM + 3_600_000 }]);
		await client.ok('changeScheduled', { sessionId: session.id, scheduledId: changed, text: 'newer words' });
		expect(waiting(client, session.id)).toMatchObject([{ id: changed, text: 'newer words', sendAt: TEN_PM + 3_600_000 }]);
		waitUntil(TEN_PM + 3_590_000);
		await step(9000);
		expect(typed()).toEqual([]);
		await untilTyped(1, TEN_PM + 3_600_000);
		expect(typed()).toEqual(['newer words']);
		await takes(client, session, 'newer words', 0);
	});

	test('a change that leaves nothing to send, and a message the hub does not have, are refused', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		const scheduledId = await schedule(client, id, 'Start on part two');
		expect(await client.request('changeScheduled', { sessionId: id, scheduledId, text: '' })).toMatchObject({ ok: false, error: { code: 'bad_message' } });
		expect(waiting(client, id)).toMatchObject([{ text: 'Start on part two' }]);
		const unknown = randomUUID() as ScheduledId;
		expect(await client.request('changeScheduled', { sessionId: id, scheduledId: unknown, text: 'x' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(await client.request('cancelScheduled', { sessionId: id, scheduledId: unknown })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		const pictured = await schedule(client, id, 'look', TEN_PM, { images: [{ type: 'image/png', data: Buffer.from('x').toString('base64') }] });
		await client.ok('changeScheduled', { sessionId: id, scheduledId: pictured, text: '' });
		expect(waiting(client, id).find((message) => message.id === pictured)).toMatchObject({ text: '', images: 1 });
	});

	test('the message being sent right now can be neither changed nor deleted, and another one can', async () => {
		const client = await startHub();
		const session = await ready(client);
		const going = await schedule(client, session.id, 'going');
		const next = await schedule(client, session.id, 'next', TEN_PM + 3_600_000);
		await untilTyped(1);
		expect(await client.request('changeScheduled', { sessionId: session.id, scheduledId: going, text: 'too late' })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(await client.request('cancelScheduled', { sessionId: session.id, scheduledId: going })).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		await client.ok('cancelScheduled', { sessionId: session.id, scheduledId: next });
		await takes(client, session, 'going', 0);
		expect(typed()).toEqual(['going']);
	});

	test('the files of a message outlast the daily cleanup until it goes, and Claude then has a day to read them', async () => {
		const client = await startHub();
		const session = await ready(client);
		const other = await ready(client);
		const DAY = 24 * 3_600_000;
		const image = { type: 'image/png' as const, data: Buffer.from('a plan').toString('base64') };
		const sendAt = Date.now() + 3 * DAY;
		await schedule(client, session.id, 'What do they say?', sendAt, { images: [image], documents: [{ name: 'Report (final).pdf', data: Buffer.from('%PDF').toString('base64') }] });
		expect(waiting(client, session.id)).toMatchObject([{ images: 1, documents: ['Report_(final).pdf'] }]);
		const uploads = join(dir, 'uploads');
		const held = readdirSync(uploads);
		const age = (names: string[], at: number) => names.forEach((name) => utimesSync(join(uploads, name), new Date(at), new Date(at)));
		const clean = async (text: string) => {
			const count = typed().length;
			const sent = client.request('send', { sessionId: other.id, text, images: [image] });
			await untilRealTime(() => typed().length === count + 1);
			await hub.hook(other.id, body('UserPromptSubmit', other.claude, { prompt: `[Image #1] ${text}` }));
			expect(await sent).toMatchObject({ ok: true });
		};
		age(held, Date.now());
		const deleted = await schedule(client, session.id, 'never mind', sendAt, { images: [image] });
		const dropped = readdirSync(uploads).filter((name) => !held.includes(name));
		age(dropped, Date.now());
		await client.ok('cancelScheduled', { sessionId: session.id, scheduledId: deleted });

		waitUntil(Date.now() + 2 * DAY);
		await clean('clean up');
		expect(readdirSync(uploads)).toEqual(expect.arrayContaining(held));
		expect(readdirSync(uploads)).not.toContain(dropped[0]);

		waitUntil(sendAt);
		await stepUntil(() => typed().length === 2, 10_000);
		const [, text, images] = fake.of('submit')[1] as [string, string, string[]];
		expect(text).toMatch(/^@\S+\/Report_\(final\)\.pdf What do they say\?$/);
		expect(readFileSync(images[0]!, 'utf8')).toBe('a plan');
		await takes(client, session, `[Image #1] ${text}`, 0);
		waitUntil(Date.now() + DAY - 60_000);
		await clean('still there');
		expect(readdirSync(uploads)).toEqual(expect.arrayContaining(held));
		waitUntil(Date.now() + 120_000);
		await clean('a day later');
		for (const name of held) expect(readdirSync(uploads)).not.toContain(name);
	});

	test('a message due together with a continue after a limit goes instead of it', async () => {
		const client = await startHub();
		const session = await ready(client);
		const reset = TEN_PM - 60_000;
		const path = join(dir, 'transcripts', `${session.claude}.jsonl`);
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		writeFileSync(path, `${JSON.stringify({ type: 'assistant', error: 'rate_limit', quotaLimits: { resetsAt: reset / 1000 } })}\n`);
		await hub.hook(session.id, body('UserPromptSubmit', session.claude, { prompt: 'hi' }));
		await hub.hook(session.id, body('StopFailure-docs-example', session.claude, { transcript_path: path }));
		await untilRealTime(() => client.session(session.id)?.limit?.continuesAt === TEN_PM);
		await schedule(client, session.id, 'Start on part two');
		await untilTyped(1);
		await takes(client, session, 'Start on part two', 0);
		await hub.hook(session.id, body('Stop', session.claude));
		await vi.advanceTimersByTimeAsync(600_000);
		expect(typed()).toEqual(['Start on part two']);
		expect(client.session(session.id)?.limit).toBeNull();
	});

	test('a session can start with its first message for later, which Claude Code starts without', async () => {
		const client = await startHub();
		const { id, claude, settings, started } = await start(client, { model: 'opus', scheduled: { text: 'Build the whole thing', sendAt: TEN_PM } });
		expect(started.session.scheduled).toEqual([{ id: expect.stringMatching(UUID), text: 'Build the whole thing', images: 0, documents: [], sendAt: TEN_PM, problem: null }]);
		expect(fake.of('newSession')[0]?.[3]).toEqual(['claude', `--session-id=${claude}`, '--settings', settings, '--model', 'opus']);
		await hub.hook(id, body('SessionStart', claude));
		await untilTyped(1);
		expect(typed()).toEqual(['Build the whole thing']);
		await takes(client, { id, claude }, 'Build the whole thing', 0);
		expect(client.session(id)?.firstPrompt).toBe('Build the whole thing');
	});

	test('/clear and Stop keep a message for later, and removing the session drops it', async () => {
		const client = await startHub();
		const cleared = await ready(client);
		const removed = await ready(client);
		await schedule(client, cleared.id, 'after the clear');
		await schedule(client, removed.id, 'never');
		await hub.hook(cleared.id, body('SessionStart', randomUUID(), { source: 'clear' }));
		await client.ok('stopSession', { sessionId: cleared.id });
		await client.ok('removeSession', { sessionId: removed.id });
		expect(client.session(cleared.id)).toMatchObject({ state: 'offline', scheduled: [{ text: 'after the clear' }] });
		waitUntil(TEN_PM);
		await stepUntil(() => fake.of('newSession').length === 3, 10_000);
		await step(70_000);
		expect(fake.of('newSession')).toHaveLength(3);
		expect((fake.of('newSession')[2]?.[3] as string[]).at(-1)).toBe('after the clear');
		expect(typed()).toEqual([]);
	});
});

describe('restart', () => {
	test('known sessions come back working when their tmux session runs and offline when it does not', async () => {
		const client = await startHub();
		const a = await start(client);
		const b = await start(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(b.id));
		hub.close();
		vi.setSystemTime(T0 + 60_000);

		const after = await startHub(fakeTmux([`orfoni-${a.id}`]));
		expect(await after.ok('listSessions', {})).toEqual([
			{ id: a.id, projectDir: PROJECT, title: null, firstPrompt: null, claudeSessionId: a.claude, state: 'working', stateSince: T0 + 60_000, lastActiveAt: T0, summary: null, tasks: null, memory: null, shells: [], model: null, effort: null, taskList: null, activity: null, permissionMode: null, context: null, turnFrom: null, push: null, limit: null, apiError: null, modelSwitch: null, scheduled: [] },
			{ id: b.id, projectDir: PROJECT, title: null, firstPrompt: null, claudeSessionId: b.claude, state: 'offline', stateSince: T0 + 60_000, lastActiveAt: T0, summary: null, tasks: null, memory: null, shells: [], model: null, effort: null, taskList: null, activity: null, permissionMode: null, context: null, turnFrom: null, push: null, limit: null, apiError: null, modelSwitch: null, scheduled: [] },
		]);
	});

	test('an untitled session goes out named by its first message, which a restart keeps without reading the transcript', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'Fix the login page\nand the logout' }));
		expect(client.session(id)?.firstPrompt).toBe('Fix the login page');
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes('Fix the login page'));
		hub.close();
		history = [];

		const after = await startHub();
		expect(((await after.ok('listSessions', {})) as SessionSummary[]).map((session) => session.firstPrompt)).toEqual(['Fix the login page']);
		expect(history).toEqual([]);
	});

	// Before the hub kept the first prompt, the list named an untitled session only once its chat was open.
	test('an untitled session from before the first prompt was kept is named from its transcript once, and a titled one is not read', async () => {
		const client = await startHub();
		const untitled = await start(client);
		const titled = await start(client, { title: 'Notes' });
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(titled.id));
		hub.close();
		const stamped = (message: SessionMessage) => ({ ...message, timestamp: new Date(T0).toISOString() });
		transcripts.set(untitled.claude, [entry('user', '!ls'), entry('user', 'Fix the login page\nand the logout'), entry('assistant', [{ type: 'text', text: 'On it.' }], 'end_turn')].map(stamped));
		transcripts.set(titled.claude, [stamped(entry('user', 'Tidy the notes'))]);
		history = [];

		const after = await startHub();
		const names = () => after.ok('listSessions', {}).then((sessions) => Object.fromEntries((sessions as SessionSummary[]).map((session) => [session.id, session.firstPrompt])));
		expect(await names()).toEqual({ [untitled.id]: 'Fix the login page', [titled.id]: null });
		expect(history.map((read) => read.claudeSessionId)).toEqual([untitled.claude]);
		await untilRealTime(() => readFileSync(join(dir, 'state.json'), 'utf8').includes('Fix the login page'));
		hub.close();
		history = [];

		await startHub();
		expect(history).toEqual([]);
	});

	// A restart used to stamp every session with the moment the hub came back, so the whole list read "45 min".
	test('the last message survives a restart, and a running session whose transcript moved on while the hub was down takes the newer time', async () => {
		const client = await startHub();
		const quiet = await ready(client);
		const busy = await ready(client);
		const off = await ready(client);
		vi.setSystemTime(T0 + 1000);
		for (const { id, claude } of [quiet, busy, off]) {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
			await hub.hook(id, body('Stop', claude));
		}
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && (JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { sessions: { lastActiveAt: number }[] }).sessions.every((session) => session.lastActiveAt === T0 + 1000));
		hub.close();
		const finished = (at: number) => [entry('user', 'hi'), { ...entry('assistant', [{ type: 'text', text: 'done' }], 'end_turn'), timestamp: new Date(at).toISOString() }];
		transcripts.set(quiet.claude, finished(T0 + 900));
		transcripts.set(busy.claude, finished(T0 + 30_000));
		vi.setSystemTime(T0 + 3_600_000);

		const after = await startHub(fakeTmux([`orfoni-${quiet.id}`, `orfoni-${busy.id}`]));
		const sessions = (await after.ok('listSessions', {})) as SessionSummary[];
		expect(Object.fromEntries(sessions.map((session) => [session.id, [session.lastActiveAt, session.stateSince]]))).toEqual({
			[quiet.id]: [T0 + 1000, T0 + 3_600_000],
			[busy.id]: [T0 + 30_000, T0 + 3_600_000],
			[off.id]: [T0 + 1000, T0 + 3_600_000],
		});
	});

	test('a session that kept running comes back idle when its transcript ends with a finished reply, and working otherwise', async () => {
		const client = await startHub();
		const done = await start(client);
		const busy = await start(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(busy.id));
		hub.close();
		const toolUse = [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }];
		const toolResult = [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }];
		transcripts.set(done.claude, [entry('user', 'list'), entry('assistant', toolUse, 'tool_use'), entry('user', toolResult), entry('assistant', [{ type: 'text', text: 'a.txt' }], 'end_turn'), entry('system', undefined)]);
		transcripts.set(busy.claude, [entry('user', 'list'), entry('assistant', toolUse, 'tool_use'), entry('user', toolResult)]);

		const after = await startHub(fakeTmux([`orfoni-${done.id}`, `orfoni-${busy.id}`]));
		const sessions = (await after.ok('listSessions', {})) as SessionSummary[];
		expect(Object.fromEntries(sessions.map((session) => [session.id, session.state]))).toEqual({ [done.id]: 'idle', [busy.id]: 'working' });
	});

	test('an idle_prompt notification moves a session still marked working to answered, or to idle while a client has it open', async () => {
		const client = await startHub();
		const unread = await start(client);
		const open = await start(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(open.id));
		hub.close();

		const after = await startHub(fakeTmux([`orfoni-${unread.id}`, `orfoni-${open.id}`]));
		await after.ok('openSession', { sessionId: open.id });
		await hub.hook(unread.id, body('Notification', unread.claude));
		await hub.hook(open.id, body('Notification', open.claude));
		expect(after.state(unread.id)).toBe('answered');
		expect(after.state(open.id)).toBe('idle');
	});

	test('an idle_prompt notification leaves a session that is not working alone', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		void hub.hook(id, body('PermissionRequest', claude));
		await hub.hook(id, body('Notification', claude));
		expect(client.state(id)).toBe('needs_approval');
	});

	test('a session that kept running through the restart takes a message without waiting for SessionStart', async () => {
		const client = await startHub();
		const { id, claude } = await start(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		hub.close();

		const after = await startHub(fakeTmux([`orfoni-${id}`]));
		const sent = after.request('send', { sessionId: id, text: 'still there?' });
		await untilRealTime(() => fake.of('submit').length === 1);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'still there?' }));
		expect(await sent).toMatchObject({ ok: true });
	});
});

describe('read state and the state file', () => {
	const finished = () => [entry('user', 'hi'), entry('assistant', [{ type: 'text', text: 'done' }], 'end_turn')];

	async function restart(running: string[]): Promise<TestClient> {
		hub.close();
		vi.setSystemTime(Date.now() + 60_000);
		return startHub(fakeTmux(running));
	}

	async function saved(check: (state: { version: number; sessions: Record<string, unknown>[] }) => boolean): Promise<void> {
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && check(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))));
	}

	test('after a restart a session whose answer nobody opened is answered again, and one that was opened is idle', async () => {
		const client = await startHub();
		const watcher = new TestClient(hub);
		const unread = await ready(client);
		const read = await ready(client);
		const watched = await ready(client);
		await watcher.ok('openSession', { sessionId: watched.id });
		for (const { id, claude } of [unread, read, watched]) {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
			vi.setSystemTime(Date.now() + 1000);
			await hub.hook(id, body('Stop', claude));
		}
		vi.setSystemTime(Date.now() + 1000);
		await client.ok('openSession', { sessionId: read.id });
		client.close();
		for (const { claude } of [unread, read, watched]) transcripts.set(claude, finished());
		await saved((state) => state.sessions.every((session) => session.lastTurnEndedAt !== null));

		const after = await restart([unread, read, watched].map(({ id }) => `orfoni-${id}`));
		const states = Object.fromEntries(((await after.ok('listSessions', {})) as SessionSummary[]).map((session) => [session.id, session.state]));
		expect(states).toEqual({ [unread.id]: 'answered', [read.id]: 'idle', [watched.id]: 'idle' });
	});

	test('a session that waits on a plan limit still does after a restart and gets its continue, unless it moved on while the hub was down, and the setting is kept', async () => {
		const client = await startHub();
		const waiting = await ready(client);
		const moved = await ready(client);
		const reset = Date.now() + 3_600_000;
		const stamped = (type: SessionMessage['type'], content: unknown, at: number, stopReason?: string) => ({ ...entry(type, content, stopReason), timestamp: new Date(at).toISOString() });
		mkdirSync(join(dir, 'transcripts'), { recursive: true });
		for (const { id, claude } of [waiting, moved]) {
			const path = join(dir, 'transcripts', `${claude}.jsonl`);
			writeFileSync(path, `${JSON.stringify({ type: 'assistant', error: 'rate_limit', quotaLimits: { resetsAt: reset / 1000 } })}\n`);
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
			await hub.hook(id, body('StopFailure-docs-example', claude, { transcript_path: path }));
			await untilRealTime(() => client.session(id)?.limit?.resetsAt === reset);
		}
		await client.ok('setPlanSettings', { continueAfterLimit: true });
		await saved((state) => state.sessions.every((session) => (session.limit as { resetsAt: number } | null)?.resetsAt === reset));
		const failed = [stamped('user', 'hi', Date.now() - 2000), stamped('assistant', [{ type: 'text', text: "You've hit your 5-hour limit" }], Date.now() - 1000, 'stop_sequence')];
		transcripts.set(waiting.claude, failed);
		transcripts.set(moved.claude, [...failed, stamped('user', 'Continue', Date.now() + 30_000), stamped('assistant', [{ type: 'text', text: 'done' }], Date.now() + 40_000, 'end_turn')]);

		const after = await restart([waiting, moved].map(({ id }) => `orfoni-${id}`));
		const sessions = Object.fromEntries(((await after.ok('listSessions', {})) as SessionSummary[]).map((session) => [session.id, session]));
		expect(sessions[waiting.id]).toMatchObject({ state: 'failed', limit: { resetsAt: reset, continuesAt: reset + 60_000 } });
		expect(sessions[moved.id]).toMatchObject({ state: 'answered', limit: null });
		expect(await after.ok('hubStatus', {})).toMatchObject({ automation: { settings: { continueAfterLimit: true } } });
		await vi.advanceTimersByTimeAsync(reset + 65_000 - Date.now());
		expect(fake.of('submit')).toEqual([[`orfoni-${waiting.id}`, 'continue']]);
	});

	test('a session that waits on a continue after an API error still gets it after a restart, unless it moved on while the hub was down', async () => {
		const client = await startHub();
		const waiting = await ready(client);
		const moved = await ready(client);
		const stamped = (type: SessionMessage['type'], content: unknown, at: number, stopReason?: string) => ({ ...entry(type, content, stopReason), timestamp: new Date(at).toISOString() });
		for (const { id, claude } of [waiting, moved]) {
			await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
			await hub.hook(id, body('StopFailure-docs-example', claude, { error: 'server_error', last_assistant_message: 'API Error: Connection lost mid-response.' }));
		}
		await saved((state) => state.sessions.every((session) => session.apiError !== null));
		const failed = [stamped('user', 'hi', Date.now() - 2000), stamped('assistant', [{ type: 'text', text: 'API Error: Connection lost mid-response.' }], Date.now() - 1000, 'stop_sequence')];
		transcripts.set(waiting.claude, failed);
		transcripts.set(moved.claude, [...failed, stamped('user', 'Try again', Date.now() + 10_000), stamped('assistant', [{ type: 'text', text: 'done' }], Date.now() + 20_000, 'end_turn')]);

		const after = await restart([waiting, moved].map(({ id }) => `orfoni-${id}`));
		const sessions = Object.fromEntries(((await after.ok('listSessions', {})) as SessionSummary[]).map((session) => [session.id, session]));
		expect(sessions[waiting.id]).toMatchObject({ state: 'failed', apiError: { continuesAt: expect.any(Number) } });
		expect(sessions[moved.id]).toMatchObject({ state: 'answered', apiError: null });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(fake.of('submit')).toEqual([[`orfoni-${waiting.id}`, 'continue']]);
	});

	test('a setting turned off is still off after a restart', async () => {
		const client = await startHub();
		await client.ok('setPlanSettings', { continueAfterLimit: false });
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).plan?.continueAfterLimit === false);
		const after = await restart([]);
		expect(await after.ok('hubStatus', {})).toMatchObject({ automation: { settings: { continueAfterLimit: false } } });
	});

	// The Stop hook of a turn that ends while the hub restarts reaches nobody, so only the transcript knows when that turn ended.
	test('a turn that ended while the hub was down comes back answered, and a turn seen before the restart stays read', async () => {
		const client = await startHub();
		const unseen = await ready(client);
		const seen = await ready(client);
		await hub.hook(unseen.id, body('UserPromptSubmit', unseen.claude, { prompt: 'hi' }));
		await client.ok('openSession', { sessionId: seen.id });
		await hub.hook(seen.id, body('UserPromptSubmit', seen.claude, { prompt: 'hi' }));
		await hub.hook(seen.id, body('Stop', seen.claude));
		await saved((state) => state.sessions.some((session) => session.lastTurnEndedAt !== null));
		// The transcript stamps an entry a moment before its hook reaches the hub.
		const stamped = (at: number) => [entry('user', 'hi'), { ...entry('assistant', [{ type: 'text', text: 'done' }], 'end_turn'), timestamp: new Date(at).toISOString() }];
		transcripts.set(seen.claude, stamped(Date.now() - 1000));
		transcripts.set(unseen.claude, stamped(Date.now() + 30_000));
		client.close();

		const after = await restart([unseen, seen].map(({ id }) => `orfoni-${id}`));
		const states = Object.fromEntries(((await after.ok('listSessions', {})) as SessionSummary[]).map((session) => [session.id, session.state]));
		expect(states).toEqual({ [unseen.id]: 'answered', [seen.id]: 'idle' });
	});

	test('an answered session opened after the restart turns idle and stays read through the next restart', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }));
		await hub.hook(id, body('Stop', claude));
		transcripts.set(claude, finished());
		await saved((state) => state.sessions[0]?.lastTurnEndedAt !== null);
		const after = await restart([`orfoni-${id}`]);
		await after.ok('openSession', { sessionId: id });
		expect(after.state(id)).toBe('idle');
		after.close();
		await saved((state) => state.sessions[0]?.lastViewedAt !== null);
		const again = await restart([`orfoni-${id}`]);
		expect(await again.ok('listSessions', {})).toEqual([expect.objectContaining({ id, state: 'idle' })]);
	});

	test('summaries and the task list survive a restart', async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const { id, claude } = await ready(client);
		await createTask(id, claude, '1', 'Read the notes', 'Reading the notes');
		await createTask(id, claude, '2', 'Write the summary', 'Writing the summary');
		await updateTask(id, claude, { taskId: '1', status: 'in_progress' });
		await hub.hook(id, body('TaskCompleted', claude, { task_id: '2', task_subject: 'Write the summary' }));
		await hub.hook(id, body('Stop', claude));
		await untilRealTime(() => client.session(id)?.summary !== null);
		const { summary } = client.session(id)!;
		await saved((state) => state.sessions[0]?.summary !== null);
		const after = await restart([`orfoni-${id}`]);
		expect(await after.ok('listSessions', {})).toEqual([
			expect.objectContaining({
				id,
				summary,
				taskList: [
					{ id: '1', subject: 'Read the notes', status: 'in_progress', activeForm: 'Reading the notes' },
					{ id: '2', subject: 'Write the summary', status: 'completed', activeForm: 'Writing the summary' },
				],
				tasks: { done: 1, total: 2 },
			}),
		]);
	});

	test('a version 2 state file from before task lists brings back each session with its task progress', async () => {
		writeFileSync(
			join(dir, 'state.json'),
			JSON.stringify({
				version: 2,
				sessions: [{ id: 'v2', projectDir: PROJECT, title: null, claudeSessionId: '9a6c5b1e-0000-4000-8000-00000000000c', createdAt: T0 - 3_600_000, summary: null, tasks: { '1': true, '2': false }, lastTurnEndedAt: null, lastViewedAt: null }],
				summaries: { day: '2026-10-26', requests: 3, spentUsd: 0.001 },
			}),
		);
		const client = await startHub();
		expect(await client.ok('listSessions', {})).toEqual([
			expect.objectContaining({
				id: 'v2',
				state: 'offline',
				taskList: [
					{ id: '1', subject: 'Task #1', status: 'completed', activeForm: null },
					{ id: '2', subject: 'Task #2', status: 'pending', activeForm: null },
				],
				tasks: { done: 1, total: 2 },
			}),
		]);
		expect(readdirSync(dir).filter((name) => name.startsWith('state.json'))).toEqual(['state.json']);
	});

	test("at start each session's task list comes from Claude Code's task files, which name the tasks a version 2 state file only counted", async () => {
		const claudeSessionId = '9a6c5b1e-0000-4000-8000-00000000000c';
		writeFileSync(
			join(dir, 'state.json'),
			JSON.stringify({
				version: 2,
				sessions: [{ id: 'v2', projectDir: PROJECT, title: null, claudeSessionId, createdAt: T0 - 3_600_000, summary: null, tasks: { '1': true, '2': false }, lastTurnEndedAt: null, lastViewedAt: null }],
				summaries: { day: '2026-10-26', requests: 3, spentUsd: 0.001 },
			}),
		);
		writeTasks(claudeSessionId, [
			{ id: '1', subject: 'Read the notes', activeForm: 'Reading the notes', status: 'completed' },
			{ id: '2', subject: 'Write the summary', activeForm: 'Writing the summary', status: 'pending' },
		]);
		const client = await startHub();
		expect(await client.ok('listSessions', {})).toEqual([
			expect.objectContaining({
				id: 'v2',
				taskList: [
					{ id: '1', subject: 'Read the notes', status: 'completed', activeForm: 'Reading the notes' },
					{ id: '2', subject: 'Write the summary', status: 'pending', activeForm: 'Writing the summary' },
				],
				tasks: { done: 1, total: 2 },
			}),
		]);
	});

	test("the day's summary spend survives a restart", async () => {
		apiKey = { key: 'sk-test' };
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('Stop', claude));
		await untilRealTime(() => client.session(id)?.summary !== null);
		const { summaries } = (await client.ok('hubStatus', {})) as { summaries: { spentTodayUsd: number } };
		expect(summaries.spentTodayUsd).toBeGreaterThan(0);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).summaries?.requests === 1);
		const after = await restart([`orfoni-${id}`]);
		expect(await after.ok('hubStatus', {})).toMatchObject({ summaries });
	});

	test('a version 1 state file from milestone 1 brings back every session, read', async () => {
		const running = '9a6c5b1e-0000-4000-8000-00000000000a';
		const stopped = '9a6c5b1e-0000-4000-8000-00000000000b';
		writeFileSync(
			join(dir, 'state.json'),
			JSON.stringify({
				version: 1,
				sessions: [
					{ id: 'm1-running', projectDir: PROJECT, title: 'kept running', claudeSessionId: running, createdAt: T0 - 86_400_000 },
					{ id: 'm1-stopped', projectDir: PROJECT, title: null, claudeSessionId: stopped, createdAt: T0 - 3_600_000 },
				],
			}),
		);
		transcripts.set(running, finished());
		const client = await startHub(fakeTmux(['orfoni-m1-running']));
		expect(await client.ok('listSessions', {})).toEqual([
			expect.objectContaining({ id: 'm1-running', title: 'kept running', claudeSessionId: running, state: 'idle', summary: null, tasks: null }),
			expect.objectContaining({ id: 'm1-stopped', claudeSessionId: stopped, state: 'offline' }),
		]);
		expect(readdirSync(dir).filter((name) => name.startsWith('state.json'))).toEqual(['state.json']);
		await hub.hook('m1-running', body('UserPromptSubmit', running, { prompt: 'hi' }));
		await hub.hook('m1-running', body('Stop', running));
		await saved((state) => state.version === 3 && state.sessions.length === 2);
	});
});

describe('listProjectDirs', () => {
	test('lists ~/code/<repo>, ~/projects/<project>/<repo> and every session folder once, newest session first, then by path', async () => {
		const home = join(dir, 'home');
		const alpha = join(home, 'projects', 'big', 'alpha');
		for (const folder of [alpha, join(home, 'projects', 'gamma', '.git'), join(home, 'code', 'beta')]) mkdirSync(folder, { recursive: true });
		writeFileSync(join(home, 'projects', 'notes.txt'), 'not a folder');
		writeFileSync(join(home, 'projects', 'big', 'notes.txt'), 'not a folder');
		const client = await startHub();
		const first = await start(client, { projectDir: alpha });
		vi.setSystemTime(T0 + 1000);
		await start(client, { projectDir: alpha });
		vi.setSystemTime(T0 + 2000);
		await start(client);
		vi.setSystemTime(T0 + 3000);
		await hub.hook(first.id, body('UserPromptSubmit', first.claude, { prompt: 'hi' }));
		vi.setSystemTime(T0 + 4000);
		await client.ok('stopSession', { sessionId: first.id });
		expect(await client.ok('listProjectDirs', {})).toEqual({
			dirs: [
				{ path: alpha, lastActive: T0 + 3000 },
				{ path: PROJECT, lastActive: T0 + 2000 },
				{ path: join(home, 'code', 'beta'), lastActive: null },
				{ path: join(home, 'projects', 'gamma'), lastActive: null },
			],
		});
	});

	test('a home without ~/projects or ~/code lists only the session folders', async () => {
		const client = await startHub();
		await start(client);
		expect(await client.ok('listProjectDirs', {})).toEqual({ dirs: [{ path: PROJECT, lastActive: T0 }] });
	});
});

describe('listCommands', () => {
	// Rows as the Agent SDK lists them: Claude Code's own commands carry builtin, and a command without aliases has none.
	const listed: ListedCommand[] = [
		{ name: 'clear', description: 'Start a new session with empty context; previous session stays on disk (resumable with /resume)', argumentHint: '[name]', aliases: ['reset', 'new'], builtin: true },
		{ name: 'model', description: 'Set the AI model for Claude Code', argumentHint: '[model]', builtin: true },
		{ name: 'effort', description: 'Set the effort level of the model', argumentHint: '[low|medium|high|xhigh|max]', builtin: true },
		{ name: 'fast', description: 'Toggle fast mode', argumentHint: '[on|off]', builtin: true },
		{ name: 'pstack:poteto-mode', description: "(pstack) poteto's agent style for concise, detailed responses.", argumentHint: '', aliases: ['poteto-mode'] },
		{ name: 'release-notes', description: 'Draft the release notes (project)', argumentHint: '<version>' },
	];
	// Claude Code lists no /btw, which the hub answers itself.
	const btw = { name: 'btw', description: 'Ask Claude a side question about the conversation, answered without tools and kept out of the conversation', argumentHint: '<question>', aliases: [] };
	const commands = [
		{ name: 'clear', description: 'Start a new session with empty context; previous session stays on disk (resumable with /resume)', argumentHint: '[name]', aliases: ['reset', 'new'] },
		{ name: 'pstack:poteto-mode', description: "(pstack) poteto's agent style for concise, detailed responses.", argumentHint: '', aliases: ['poteto-mode'] },
		{ name: 'release-notes', description: 'Draft the release notes (project)', argumentHint: '<version>', aliases: [] },
		btw,
	];

	function trustedFolder(name = 'project'): string {
		const folder = join(dir, 'trusted', name);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { [join(dir, 'trusted')]: { hasTrustDialogAccepted: true } } }));
		return folder;
	}

	// The listing's Claude Code takes about two seconds more to end, which the answer does not wait for.
	test('answers the slash commands of a folder, skills included, without /model, /effort and /fast, which also change the defaults of every new session', async () => {
		const client = await startHub();
		const folder = trustedFolder();
		const answered = client.ok('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 1);
		expect(listings[0]!.projectDir).toBe(folder);
		listings[0]!.answer(listed);
		expect(await answered).toEqual({ commands });
		expect(listings[0]!.signal.aborted).toBe(false);
	});

	test('a name that rows share is listed once, as the command Claude Code runs for it', async () => {
		const client = await startHub();
		const answered = client.ok('listCommands', { projectDir: trustedFolder() });
		await untilRealTime(() => listings.length === 1);
		listings[0]!.answer([
			{ name: 'review', description: 'Review it my way (user)', argumentHint: '' },
			{ name: 'review', description: 'Review a pull request', argumentHint: '[pr]', builtin: true },
			{ name: 'review', description: 'Review it the project way (project)', argumentHint: '' },
		]);
		expect(await answered).toEqual({ commands: [{ name: 'review', description: 'Review a pull request', argumentHint: '[pr]', aliases: [] }, btw] });
	});

	test('a /btw that Claude Code lists itself is listed once, as Claude Code describes it', async () => {
		const client = await startHub();
		const answered = client.ok('listCommands', { projectDir: trustedFolder() });
		await untilRealTime(() => listings.length === 1);
		listings[0]!.answer([{ name: 'btw', description: 'Ask a quick side question', argumentHint: '<question>', builtin: true }]);
		expect(await answered).toEqual({ commands: [{ name: 'btw', description: 'Ask a quick side question', argumentHint: '<question>', aliases: [] }] });
	});

	test('requests for a folder share one listing while it runs, and every client gets it for 10 minutes without another', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const folder = trustedFolder();
		const answers = [client, client, other].map((asking) => asking.ok('listCommands', { projectDir: folder }));
		await untilRealTime(() => listings.length === 1);
		listings[0]!.answer(listed);
		expect(await Promise.all(answers)).toEqual([{ commands }, { commands }, { commands }]);
		vi.setSystemTime(Date.now() + 9 * 60_000);
		expect(await other.ok('listCommands', { projectDir: folder })).toEqual({ commands });
		expect(listings).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2 * 60_000);
		const fresh = client.ok('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 2);
		listings[1]!.answer([]);
		expect(await fresh).toEqual({ commands: [btw] });
	});

	test('each folder is listed on its own', async () => {
		const client = await startHub();
		const [first, second] = [trustedFolder('first'), trustedFolder('second')];
		const answers = [first, second].map((projectDir) => client.ok('listCommands', { projectDir }));
		await untilRealTime(() => listings.length === 2);
		// The folders' trust checks take their own time, so either listing can start first.
		expect(listings.map(({ projectDir }) => projectDir).sort()).toEqual([first, second].sort());
		listings.find(({ projectDir }) => projectDir === first)!.answer(listed);
		listings.find(({ projectDir }) => projectDir === second)!.answer([]);
		expect(await Promise.all(answers)).toEqual([{ commands }, { commands: [btw] }]);
	});

	test('a listing that takes over 20 s fails with an error that says so, is told to end its Claude Code, and the folder lists again only once that Claude Code has ended', async () => {
		const client = await startHub();
		const folder = trustedFolder();
		const answered = client.request('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 1);
		await vi.advanceTimersByTimeAsync(19_000);
		expect(listings[0]!.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await answered).toMatchObject({ ok: false, error: { code: 'internal', message: expect.stringContaining('20 s') } });
		expect(listings[0]!.signal.aborted).toBe(true);
		expect(await client.request('listCommands', { projectDir: folder })).toMatchObject({ ok: false, error: { message: expect.stringContaining('20 s') } });
		expect(listings).toHaveLength(1);
		listings[0]!.end();
		await new Promise((resolve) => setImmediate(resolve));
		void client.request('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 2);
	});

	test('a listing that fails answers why, and the folder lists again once its Claude Code has ended', async () => {
		const client = await startHub();
		const folder = trustedFolder();
		const answered = client.request('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 1);
		listings[0]!.fail(new Error('Claude Code process exited with code 1'));
		expect(await answered).toMatchObject({ ok: false, error: { code: 'internal', message: 'Claude Code process exited with code 1' } });
		listings[0]!.end();
		await new Promise((resolve) => setImmediate(resolve));
		void client.request('listCommands', { projectDir: folder });
		await untilRealTime(() => listings.length === 2);
	});

	test('a folder that does not exist, or that Claude Code does not trust, is refused with an error that says why, without starting Claude Code, until it is trusted', async () => {
		const client = await startHub();
		trustedFolder();
		const missing = join(dir, 'trusted', 'missing');
		expect(await client.request('listCommands', { projectDir: missing })).toMatchObject({ ok: false, error: { code: 'not_found', message: expect.stringContaining(missing) } });
		const untrusted = join(dir, 'untrusted');
		mkdirSync(untrusted);
		expect(await client.request('listCommands', { projectDir: untrusted })).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining(`does not trust ${untrusted}`) } });
		expect(listings).toEqual([]);
		writeFileSync(join(dir, 'claude.json'), JSON.stringify({ projects: { [untrusted]: { hasTrustDialogAccepted: true } } }));
		void client.request('listCommands', { projectDir: untrusted });
		await untilRealTime(() => listings.length === 1);
	});

	test('a git repository in a folder Claude Code trusts is refused without starting Claude Code, since Claude Code asks for trust again there', async () => {
		const client = await startHub();
		const repo = trustedFolder('repo');
		mkdirSync(join(repo, '.git'));
		expect(await client.request('listCommands', { projectDir: repo })).toMatchObject({ ok: false, error: { code: 'not_ready', message: expect.stringContaining(`does not trust ${repo}`) } });
		expect(listings).toEqual([]);
	});
});

describe('listModels', () => {
	// Rows as Claude Code 2.1.341 lists them on 2026-12-10, shortened. Its picker folds the rows with overflow behind More models.
	const listed = [
		{ value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks', supportsEffort: true },
		{ value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Best for everyday, complex tasks', supportsEffort: true },
		{ value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers', supportsEffort: true },
		{ value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: 'Fastest for quick answers', overflow: true },
		{ value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', description: 'Best for everyday, complex tasks', overflow: true, supportsEffort: true },
	];
	const models = [
		{ value: 'opus', id: 'claude-opus-5-5', name: 'Opus 5.5', more: false },
		{ value: 'haiku', id: 'claude-haiku-5-5', name: 'Haiku 5.5', more: false },
		{ value: 'claude-haiku-4-5-20251001', id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', more: true },
		{ value: 'claude-opus-4-8', id: 'claude-opus-4-8', name: 'Opus 4.8', more: true },
	];

	test("answers the models of Claude Code's /model picker in its order, the ones it folds behind More models marked, without its recommended default, which another row offers", async () => {
		const client = await startHub();
		const answered = client.ok('listModels', {});
		await untilRealTime(() => modelListings.length === 1);
		modelListings[0]!.answer(listed);
		expect(await answered).toEqual({ models });
	});

	test('requests share one listing while it runs, and every client gets it for 10 minutes without another', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const answers = [client, other].map((asking) => asking.ok('listModels', {}));
		await untilRealTime(() => modelListings.length === 1);
		modelListings[0]!.answer(listed);
		expect(await Promise.all(answers)).toEqual([{ models }, { models }]);
		vi.setSystemTime(Date.now() + 9 * 60_000);
		expect(await other.ok('listModels', {})).toEqual({ models });
		expect(modelListings).toHaveLength(1);
		vi.setSystemTime(Date.now() + 2 * 60_000);
		const fresh = client.ok('listModels', {});
		await untilRealTime(() => modelListings.length === 2);
		modelListings[1]!.answer(listed.slice(1, 2));
		expect(await fresh).toEqual({ models: models.slice(0, 1) });
	});

	test('a listing that takes over 20 s fails with an error that says so, is told to end its Claude Code, and lists again only once that Claude Code has ended', async () => {
		const client = await startHub();
		const answered = client.request('listModels', {});
		await untilRealTime(() => modelListings.length === 1);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await answered).toMatchObject({ ok: false, error: { code: 'internal', message: 'Claude Code took over 20 s to list the models' } });
		expect(modelListings[0]!.signal.aborted).toBe(true);
		expect(await client.request('listModels', {})).toMatchObject({ ok: false });
		expect(modelListings).toHaveLength(1);
		modelListings[0]!.end();
		await new Promise((resolve) => setImmediate(resolve));
		void client.request('listModels', {});
		await untilRealTime(() => modelListings.length === 2);
	});
});

describe('removeSession', () => {
	test('ends the session and its shells, tells every client, and forgets it in listSessions, state.json, and its settings file', async () => {
		const client = await startHub();
		const other = new TestClient(hub);
		const { id, claude, settings } = await ready(client);
		const kept = await start(client);
		await client.ok('openShell', { sessionId: id });
		const held = hub.hook(id, body('PermissionRequest', claude));
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(kept.id));

		expect(await client.ok('removeSession', { sessionId: id })).toEqual({});
		expect(fake.of('killSession').flat().sort()).toEqual([`orfoni-${id}`, `orfoni-${id}-sh1`]);
		expect(fake.live.has(`orfoni-${kept.id}`)).toBe(true);
		expect(await held).toEqual({});
		for (const observer of [client, other]) expect(observer.messages.at(-1)).toEqual({ type: 'sessionRemoved', sessionId: id });
		expect(await other.ok('listSessions', {})).toEqual([expect.objectContaining({ id: kept.id })]);
		expect(existsSync(settings)).toBe(false);
		expect(existsSync(kept.settings)).toBe(true);
		await untilRealTime(() => !readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sessions).toEqual([expect.objectContaining({ id: kept.id })]);
	});

	test('a removed session is not_found for every later request and its hooks are dropped', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await client.ok('removeSession', { sessionId: id });
		expect(await client.request('removeSession', { sessionId: id })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		expect(await client.request('send', { sessionId: id, text: 'hi' })).toMatchObject({ ok: false, error: { code: 'not_found' } });
		const before = client.messages.length;
		expect(await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'hi' }))).toEqual({});
		expect(client.messages.length).toBe(before);
	});

	test('a session removed while a client has it open stays gone after the client disconnects', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		await client.ok('openSession', { sessionId: id });
		await client.ok('removeSession', { sessionId: id });
		client.close();
		const after = new TestClient(hub);
		expect(await after.ok('listSessions', {})).toEqual([]);
	});
});

describe('session control', () => {
	test('interrupt sends Escape and moves the session to idle, because Claude Code fires no Stop after an interrupt', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		await hub.hook(id, body('UserPromptSubmit', claude, { prompt: 'a long task' }));
		expect(client.state(id)).toBe('working');
		await client.ok('interrupt', { sessionId: id });
		expect(fake.of('sendKeys')).toEqual([[`orfoni-${id}`, 'Escape']]);
		expect(client.state(id)).toBe('idle');
	});

	test('interrupt during an approval withdraws the card', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const held = hub.hook(id, body('PermissionRequest', claude));
		await client.ok('interrupt', { sessionId: id });
		expect(await held).toEqual({});
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'approval', status: 'withdrawn' });
		expect(client.state(id)).toBe('idle');
	});

	test('openShell starts numbered login shells in the session folder', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		expect(await client.ok('openShell', { sessionId: id })).toEqual({ target: `=orfoni-${id}-sh1` });
		expect(await client.ok('openShell', { sessionId: id })).toEqual({ target: `=orfoni-${id}-sh2` });
		expect(fake.of('newSession').slice(1)).toEqual([
			[`orfoni-${id}-sh1`, PROJECT, {}, ['/bin/zsh', '-l']],
			[`orfoni-${id}-sh2`, PROJECT, {}, ['/bin/zsh', '-l']],
		]);
	});

	test('the session reports its running shells at once, drops one that exits within 5 s, and numbers the next one after the highest still running', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		const other = await ready(client);
		await client.ok('openShell', { sessionId: id });
		expect(client.session(id)?.shells).toEqual([`=orfoni-${id}-sh1`]);
		await client.ok('openShell', { sessionId: id });
		expect(client.session(id)?.shells).toEqual([`=orfoni-${id}-sh1`, `=orfoni-${id}-sh2`]);
		expect(client.session(other.id)?.shells).toEqual([]);

		fake.live.delete(`orfoni-${id}-sh1`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.session(id)?.shells).toEqual([`=orfoni-${id}-sh2`]);
		expect(await client.ok('openShell', { sessionId: id })).toEqual({ target: `=orfoni-${id}-sh3` });
		expect(client.session(id)?.shells).toEqual([`=orfoni-${id}-sh2`, `=orfoni-${id}-sh3`]);
		expect(await client.ok('listSessions', {})).toEqual(expect.arrayContaining([expect.objectContaining({ id, shells: [`=orfoni-${id}-sh2`, `=orfoni-${id}-sh3`] })]));

		await client.ok('stopSession', { sessionId: id });
		expect(client.session(id)?.shells).toEqual([]);
	});

	test('a hub that starts while a session has shells running reports them', async () => {
		const client = await startHub();
		const { id } = await ready(client);
		await untilRealTime(() => existsSync(join(dir, 'state.json')) && readFileSync(join(dir, 'state.json'), 'utf8').includes(id));
		hub.close();
		const after = await startHub(fakeTmux([`orfoni-${id}`, `orfoni-${id}-sh4`, `orfoni-${id}-sh2`, `orfoni-${id}-shell`]));
		expect(await after.ok('listSessions', {})).toEqual([expect.objectContaining({ id, shells: [`=orfoni-${id}-sh2`, `=orfoni-${id}-sh4`] })]);
	});

	test('claude that exits before SessionStart takes the session offline within 5 s, and the next message starts it again', async () => {
		const client = await startHub();
		const { id } = await start(client);
		fake.live.delete(`orfoni-${id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(id)).toBe('offline');
		void client.request('send', { sessionId: id, text: 'hello' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		expect((fake.of('newSession')[1]?.[3] as string[]).slice(-2)).toEqual(['--', 'hello']);
	});

	test('a resume that exits before SessionStart leaves the session offline and ready for the next message', async () => {
		transcript = recordedConversation();
		const client = await startHub();
		const { id, claude, settings } = await ready(client);
		await hub.hook(id, body('SessionEnd', claude, { reason: 'prompt_input_exit' }));
		fake.live.delete(`orfoni-${id}`);
		const first = client.request('send', { sessionId: id, text: 'continue' });
		await untilRealTime(() => fake.of('newSession').length === 2);
		fake.live.delete(`orfoni-${id}`);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await first).toMatchObject({ ok: false, error: { code: 'not_delivered' } });
		expect(client.state(id)).toBe('offline');
		void client.request('send', { sessionId: id, text: 'again' });
		await untilRealTime(() => fake.of('newSession').length === 3);
		expect(fake.of('newSession')[2]?.[3]).toEqual(['claude', `--resume=${claude}`, '--settings', settings, '--', 'again']);
	});

	test('stopSession while claude is still starting leaves the session ready for the next message', async () => {
		const client = await startHub();
		const { id } = await start(client);
		await client.ok('stopSession', { sessionId: id });
		expect(client.state(id)).toBe('offline');
		void client.request('send', { sessionId: id, text: 'hello' });
		await untilRealTime(() => fake.of('newSession').length === 2);
	});

	test('stopSession ends the session and its shells, withdraws its requests, and leaves it offline', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const { id: otherId } = await start(client);
		await client.ok('openShell', { sessionId: id });
		const held = hub.hook(id, body('PermissionRequest', claude));
		await client.ok('stopSession', { sessionId: id });
		expect(fake.of('killSession').flat().sort()).toEqual([`orfoni-${id}`, `orfoni-${id}-sh1`]);
		expect(fake.live.has(`orfoni-${otherId}`)).toBe(true);
		expect(await held).toEqual({});
		expect(client.state(id)).toBe('offline');
		expect(await client.request('stopSession', { sessionId: id })).toMatchObject({ ok: true });
	});

	test('a pane that exits without SessionEnd takes the session offline within 5 s', async () => {
		const client = await startHub();
		const { id, claude } = await ready(client);
		const held = hub.hook(id, body('PermissionRequest', claude));
		fake.live.delete(`orfoni-${id}`);
		await vi.advanceTimersByTimeAsync(5000);
		expect(client.state(id)).toBe('offline');
		expect(await held).toEqual({});
		expect(client.chat(id).at(-1)).toMatchObject({ kind: 'approval', status: 'withdrawn' });
	});
});
