import { rm } from 'node:fs/promises';
import { connect, type Server } from 'node:net';
import { dirname } from 'node:path';
import { privateDir } from './files.js';

// The first descriptor systemd passes, which it uses for the one socket of orfoni-hub.socket.
const FIRST_HELD_FD = 3;

// The listening socket that systemd holds open for the hub, or null for a hub that systemd did not start that way. Processes the hub starts inherit the variables, and LISTEN_PID tells them the socket is not theirs.
export function heldSocket(env: NodeJS.ProcessEnv, pid: number): number | null {
	return env.LISTEN_PID === String(pid) && Number(env.LISTEN_FDS) > 0 ? FIRST_HELD_FD : null;
}

export async function listenOnHeldSocket(server: Server, fd: number): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen({ fd }, resolve);
	});
}

export async function listenOnSocket(server: Server, path: string): Promise<void> {
	await privateDir(dirname(path));
	if (await answers(path)) throw new Error(`another orfoni-hub is already listening on ${path}`);
	await rm(path, { force: true });
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(path, resolve);
	});
}

function answers(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = connect(path);
		probe.once('connect', () => {
			probe.destroy();
			resolve(true);
		});
		probe.once('error', () => resolve(false));
	});
}
