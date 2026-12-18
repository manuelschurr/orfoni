import { invoke } from '@tauri-apps/api/core';
import { check } from '@tauri-apps/plugin-updater';

export interface Update {
	version: string;
	install(): Promise<void>;
}

// Only the desktop app carries the updater; the phone updates through Obtainium, so the check fails there, as it does without a network, and finds nothing.
export async function findUpdate(): Promise<Update | null> {
	const update = await check().catch((error: unknown) => {
		console.warn('update check', error);
		return null;
	});
	return (
		update && {
			version: update.version,
			// On Windows the installer ends orfoni and starts the new version, so this restart only runs on Linux, where the package is installed under the running app.
			install: async () => {
				await update.downloadAndInstall();
				await invoke('restart');
			}
		}
	);
}
