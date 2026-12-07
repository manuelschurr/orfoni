// The models orfoni moves a message to when one refuses it, best first (Manuel, 2026-12-07). Opus 4.8 has no alias for --model, so they go by their IDs.
const RING: readonly string[] = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-4-8'];

// Claude Code names a model with a context window of a million tokens by its ID with [1m] after it.
export function plainModel(id: string): string {
	return id.replace(/\[1m\]$/, '');
}

// The model a refused message goes to next, given the models it has been on, the first that refused it leading. A higher model usually refuses what a lower one did, so it goes down the ring from that first one, wraps to the top, and is on each model once. A message a model outside the ring refused starts at the top. null once it has been on every model of the ring.
export function nextModel(tried: readonly string[]): string | null {
	const been = new Set(tried.map(plainModel));
	const start = RING.indexOf(plainModel(tried[0] ?? '')) + 1;
	for (let step = 0; step < RING.length; step++) {
		const model = RING[(start + step) % RING.length];
		if (model !== undefined && !been.has(model)) return model;
	}
	return null;
}

// How the chat names a model: claude-opus-4-8 is Opus 4.8. An ID of any other shape stays as it is.
export function modelName(id: string): string {
	return plainModel(id).replace(/^claude-([a-z])([a-z]*)-(\d+)-(\d+)(?:-\d{8})?$/, (_, initial: string, rest: string, major: string, minor: string) => `${initial.toUpperCase()}${rest} ${major}.${minor}`);
}
