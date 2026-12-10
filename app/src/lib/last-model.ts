const KEY = 'orfoni.lastModel';

// The model you last started a session with on this device, from any dialog that starts one. Storage the app cannot use remembers none.
export function lastModel(): string | null {
	try {
		return localStorage.getItem(KEY);
	} catch {
		return null;
	}
}

export function rememberModel(model: string): void {
	try {
		localStorage.setItem(KEY, model);
	} catch {
		// The dialogs then pick the first model Claude Code lists.
	}
}
