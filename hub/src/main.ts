import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { askAside } from './aside.js';
import { listenClients } from './client-server.js';
import { listCommands, listModels } from './commands.js';
import { listenHooks } from './hook-server.js';
import { Hub } from './hub.js';
import { heldSocket } from './socket.js';
import { claudeClient, readApiKey, SUMMARY_MODEL } from './summaries.js';
import { createTmux, runTmux } from './tmux.js';
import { startWindow } from './window-start.js';

// A permission request is held until you answer, so a stopping hub gives the hooks it already took this long and no longer.
const STOP_WAIT_MS = 1000;

function runtimePath(name: string): string {
	return join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`, 'orfoni', name);
}

async function daemon(): Promise<void> {
	const log = (line: string) => console.error(line);
	const hookSocket = runtimePath('hooks.sock');
	const stateDir = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'orfoni');
	const starting = Hub.start({
		tmux: createTmux(runTmux(process.env.ORFONI_TMUX_SOCKET ?? 'orfoni')),
		hookSocket,
		stateDir,
		claudeConfigPath: join(homedir(), '.claude.json'),
		home: homedir(),
		shell: process.env.SHELL ?? '/bin/bash',
		readHistory: (claudeSessionId, projectDir) => getSessionMessages(claudeSessionId, { dir: projectDir, includeSystemMessages: true }),
		summaries: {
			model: process.env.ORFONI_SUMMARY_MODEL || SUMMARY_MODEL,
			apiKey: () => readApiKey(join(homedir(), '.config/orfoni/anthropic-api-key')),
			client: (apiKey) => claudeClient(apiKey),
		},
		systemRoot: '/',
		claudeSessionsDir: join(homedir(), '.claude/sessions'),
		claudeTasksDir: join(homedir(), '.claude/tasks'),
		kill: (pid, signal) => process.kill(pid, signal),
		listCommands,
		listModels: (signal) => listModels(join(stateDir, 'model-list'), signal),
		askAside,
		// orfoni shows a git worktree as a folder of its own, and claude --resume leaves out the conversations the Agent SDK, claude -p or a background session ran.
		listConversations: (projectDir) => listSessions({ dir: projectDir, includeWorktrees: false, includeProgrammatic: false }),
		startWindow: () => startWindow(join(stateDir, 'window-start')),
		taskTools: process.env.ORFONI_TASK_TOOLS !== '0',
		log,
	});
	const hooks = await listenHooks(starting, hookSocket, log, heldSocket(process.env, process.pid));
	const hub = await starting;
	const clientSocket = runtimePath('hub.sock');
	await listenClients(hub, clientSocket);
	log(`orfoni-hub: hooks on ${hookSocket}, clients on ${clientSocket}`);
	const stop = async () => {
		await Promise.race([new Promise((resolve) => hooks.close(resolve)), delay(STOP_WAIT_MS)]);
		await hub.saved();
		process.exit(0);
	};
	for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void stop());
}

function bridge(): void {
	const socket = connect(runtimePath('hub.sock'));
	socket.on('connect', () => {
		process.stdin.pipe(socket);
		socket.pipe(process.stdout);
	});
	socket.on('error', (error) => {
		console.error(`orfoni-hub connect: ${error.message}`);
		process.exit(1);
	});
	socket.on('close', () => process.exit(0));
	process.stdout.on('error', () => process.exit(0));
}

const command = process.argv[2];
if (command === 'daemon') await daemon();
else if (command === 'connect') bridge();
else {
	console.error('usage: orfoni-hub daemon | orfoni-hub connect');
	process.exit(2);
}
