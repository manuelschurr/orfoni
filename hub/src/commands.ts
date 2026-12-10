import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { query, type ModelInfo, type Query, type SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import { privateDir } from './files.js';

const EXIT_GRACE_MS = 5_000;
const KILL_WAIT_MS = 2_000;
const EXIT_CHECK_INTERVAL_MS = 25;

function rejectsOnAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		signal.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
}

// Claude Code answers supportedCommands() and supportedModels() as it starts, without calling the API, so the prompt never yields and only ends once the listing is done.
function listing<T>(cwd: string, signal: AbortSignal, read: (session: Query) => Promise<T>): { listed: Promise<T>; ended: Promise<void> } {
	const done = new AbortController();
	const prompt = {
		async *[Symbol.asyncIterator]() {
			await new Promise((resolve) => done.signal.addEventListener('abort', resolve, { once: true }));
		},
	};
	let child: ChildProcess | undefined;
	const session = query({
		prompt,
		options: {
			cwd,
			abortController: done,
			persistSession: false,
			// The claude that runs orfoni's sessions rather than the one bundled with the SDK, so the listing is what those sessions take.
			pathToClaudeCodeExecutable: 'claude',
			// A process group of its own, so that a kill also ends the processes it started.
			spawnClaudeCodeProcess: ({ command, args, cwd, env }) => (child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })),
		},
	});
	const answer = read(session);
	answer.catch(() => {});
	const listed = Promise.race([answer, rejectsOnAbort(signal)]);
	// Claude Code takes about two seconds to end, which the answer does not wait for.
	const exited = listed
		.catch(() => {})
		.then(async () => {
			done.abort();
			session.close();
			if (child?.pid !== undefined) await ended(child.pid, EXIT_GRACE_MS);
		});
	return { listed, ended: exited };
}

export function listCommands(projectDir: string, signal: AbortSignal): { commands: Promise<SlashCommand[]>; ended: Promise<void> } {
	const { listed, ended } = listing(projectDir, signal, (session) => session.supportedCommands());
	return { commands: listed, ended };
}

// The models are those of the login and the user's settings, so Claude Code lists them in a folder of its own, where no project settings or hooks apply.
export function listModels(dir: string, signal: AbortSignal): { models: Promise<ModelInfo[]>; ended: Promise<void> } {
	const started = privateDir(dir).then(() => listing(dir, signal, (session) => session.supportedModels()));
	return { models: started.then(({ listed }) => listed), ended: started.then(({ ended }) => ended, () => {}) };
}

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-group, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
		throw error;
	}
}

// close() returns before Claude Code exits, and the SDK can signal only Claude Code itself, not the processes it started.
export async function ended(group: number, graceMs: number): Promise<void> {
	const killAt = Date.now() + graceMs;
	while (signalGroup(group, 0) && Date.now() < killAt + KILL_WAIT_MS) {
		if (Date.now() >= killAt) signalGroup(group, 'SIGKILL');
		await delay(EXIT_CHECK_INTERVAL_MS);
	}
}
