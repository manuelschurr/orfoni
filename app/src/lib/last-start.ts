import { Effort } from '@orfoni/protocol';

const MODEL_KEY = 'orfoni.lastModel';
const EFFORT_KEY = 'orfoni.lastEffort';

// The model and effort you last started a session with on this device, from any dialog that starts one, which those dialogs show first. Storage the app cannot use remembers none.
function read(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

export function lastModel(): string | null {
	return read(MODEL_KEY);
}

// High, the middle level, until a session has started on another.
export function lastEffort(): Effort {
	const stored = Effort.safeParse(read(EFFORT_KEY));
	return stored.success ? stored.data : 'high';
}

export function rememberStart(model: string, effort: Effort): void {
	try {
		localStorage.setItem(MODEL_KEY, model);
		localStorage.setItem(EFFORT_KEY, effort);
	} catch {
		// The dialogs then start from the first model Claude Code lists and High.
	}
}
