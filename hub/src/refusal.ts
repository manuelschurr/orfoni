import { plainModel } from '@orfoni/protocol';

// The models orfoni moves a message to when one refuses it, best first (Manuel, 2026-12-07). Opus 4.8 has no alias for --model, so they go by their IDs.
const RING: readonly string[] = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-4-8'];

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
