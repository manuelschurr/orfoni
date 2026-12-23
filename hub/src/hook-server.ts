import { createServer, type Server } from 'node:http';
import { holdsResponse } from './hooks/events.js';
import type { Hub } from './hub.js';
import { listenOnHeldSocket, listenOnSocket } from './socket.js';

// The hub reads the transcripts of the running sessions as it starts, which can take a minute. What Claude Code reports meanwhile waits here, in order, while Claude Code goes on.
export async function listenHooks(starting: Promise<Pick<Hub, 'hook' | 'status'>>, path: string, log: (line: string) => void, held: number | null = null): Promise<Server> {
	const server = createServer((request, response) => {
		const route = request.method === 'POST' ? request.url : undefined;
		if (route !== '/hook' && route !== '/status') {
			response.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			const at = Date.now();
			const text = Buffer.concat(chunks).toString('utf8');
			const header = request.headers['x-orfoni-session'];
			const session = typeof header === 'string' ? header : undefined;
			if (route === '/status') {
				response.end();
				starting.then((hub) => hub.status(session, text)).catch((error: Error) => log(`orfoni-hub: handling a status line failed: ${error.stack}`));
				return;
			}
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				log('orfoni-hub: dropped a hook whose body is not JSON');
				response.end();
				return;
			}
			const holds = holdsResponse(body);
			const closed = new AbortController();
			response.on('close', () => {
				if (!response.writableFinished) closed.abort();
			});
			// Claude Code waits for every hook to return, and MessageDisplay holds back the terminal's text until it does.
			if (!holds) response.end();
			starting.then((hub) => hub.hook(session, body, closed.signal, at)).then(
				(answer) => {
					if (holds) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
				},
				(error: Error) => {
					log(`orfoni-hub: handling a hook failed: ${error.stack}`);
					if (holds) response.end();
				},
			);
		});
	});
	if (held === null) await listenOnSocket(server, path);
	else await listenOnHeldSocket(server, held);
	return server;
}
