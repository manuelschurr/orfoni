import { spawn, type ChildProcess } from 'node:child_process';
import { query, type Query } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeSessionId, Effort } from '@orfoni/protocol';
import { ended } from './commands.js';

const TIMEOUT_MS = 3 * 60_000;
const EXIT_GRACE_MS = 5_000;

export interface AsideRequest {
	projectDir: string;
	// The conversation the question is about, or null when the session has none yet.
	conversation: ClaudeSessionId | null;
	model?: string;
	effort?: Effort;
	question: string;
}

// The side question of /btw, which the Agent SDK 0.3.310 offers on a running query and leaves out of its types. A synthetic response is one Claude Code wrote itself instead of Claude, such as an API error.
type SideQuestions = { askSideQuestion(question: string): Promise<{ response: string; synthetic: boolean } | null> };

export type AsideAnswer = { status: 'answered' | 'failed'; text: string };

const ASIDE = /^\/btw(?:\s+([\s\S]*))?$/;

// The question of a message that asks one with /btw, as Claude Code's terminal takes it, or null for any other message.
export function asideQuestion(text: string): string | null {
	const match = ASIDE.exec(text.trim());
	return match ? (match[1] ?? '').trim() : null;
}

function rejectsOnAbort(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(`Claude Code took over ${TIMEOUT_MS / 60_000} minutes to answer`)), { once: true }));
}

// Claude Code answers a side question from the conversation it holds, without tools, and keeps both out of the conversation, as /btw does in its terminal. The query resumes the session's conversation as a fork it never writes down, so the session's own Claude Code and transcript stay as they are, and it runs while that Claude Code works or waits on you. It took 5 s on 2026-12-10 for a short conversation on Haiku, most of it Claude Code starting. Its request matched the one /btw sends in the session's terminal byte for byte, so the conversation came from the prompt cache that the session keeps warm: on Haiku 5.5 and on Opus 5.5 at xhigh, with Remote Control on and with tool calls in the conversation, asked first, it read from the cache what the terminal's /btw reads when asked first, and wrote what that writes, which is at most what the conversation added since the session last wrote the cache.
export async function askAside({ projectDir, conversation, model, effort, question }: AsideRequest): Promise<AsideAnswer> {
	const done = new AbortController();
	const prompt = {
		async *[Symbol.asyncIterator]() {
			await new Promise((resolve) => done.signal.addEventListener('abort', resolve, { once: true }));
		},
	};
	let child: ChildProcess | undefined;
	const session: Query = query({
		prompt,
		options: {
			cwd: projectDir,
			...(conversation ? { resume: conversation, forkSession: true } : {}),
			persistSession: false,
			model,
			effort,
			// Claude Code's own prompt with the folder's CLAUDE.md, as the session has.
			systemPrompt: { type: 'preset', preset: 'claude_code' },
			abortController: done,
			// The claude that runs orfoni's sessions, on the same login.
			pathToClaudeCodeExecutable: 'claude',
			// A process group of its own, so that a kill also ends the processes it started.
			spawnClaudeCodeProcess: ({ command, args, cwd, env }) => (child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })),
		},
	});
	// Nothing the query says besides the answer matters here, and the reading ends when the query does.
	void (async () => {
		for await (const _ of session);
	})().catch(() => {});
	const timer = setTimeout(() => done.abort(), TIMEOUT_MS);
	try {
		const answer = await Promise.race([(session as unknown as SideQuestions).askSideQuestion(question), rejectsOnAbort(done.signal)]);
		if (answer === null) return { status: 'failed', text: 'Claude Code gave no answer.' };
		return { status: answer.synthetic ? 'failed' : 'answered', text: answer.response };
	} catch (error) {
		return { status: 'failed', text: (error as Error).message };
	} finally {
		clearTimeout(timer);
		done.abort();
		session.close();
		// Claude Code takes about two seconds to end, which the answer does not wait for.
		const pid = (child as ChildProcess | undefined)?.pid;
		if (pid !== undefined) void ended(pid, EXIT_GRACE_MS).catch(() => {});
	}
}
