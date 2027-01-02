import { describe, expect, test } from 'vitest';
import { nextModel } from './refusal.js';

const OPUS_5_6 = 'claude-opus-5-6';
const OPUS_5_5 = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const OPUS_4_8 = 'claude-opus-4-8';

// The models a message goes through when each one it goes to refuses it too.
function ring(first: string): string[] {
	const tried = [first];
	for (let next = nextModel(tried); next !== null && tried.length < 10; next = nextModel(tried)) tried.push(next);
	return tried;
}

describe('nextModel', () => {
	test('goes down the ring from the model that refused first, wraps to the top, and tries each model once', () => {
		expect(ring(OPUS_5_6)).toEqual([OPUS_5_6, OPUS_5_5, FABLE, OPUS_4_8]);
		expect(ring(OPUS_5_5)).toEqual([OPUS_5_5, FABLE, OPUS_4_8, OPUS_5_6]);
		expect(ring(FABLE)).toEqual([FABLE, OPUS_4_8, OPUS_5_6, OPUS_5_5]);
		expect(ring(OPUS_4_8)).toEqual([OPUS_4_8, OPUS_5_6, OPUS_5_5, FABLE]);
	});

	test('a message a model outside the ring refused goes through the whole ring from the top', () => {
		expect(ring('claude-sonnet-4-6')).toEqual(['claude-sonnet-4-6', OPUS_5_6, OPUS_5_5, FABLE, OPUS_4_8]);
		expect(ring('claude-haiku-4-5-20251001')).toEqual(['claude-haiku-4-5-20251001', OPUS_5_6, OPUS_5_5, FABLE, OPUS_4_8]);
	});

	test('a model with a million-token context counts as the same model, and the next one goes by its plain ID', () => {
		expect(nextModel([`${OPUS_5_6}[1m]`])).toBe(OPUS_5_5);
		expect(nextModel([OPUS_5_6, `${OPUS_5_5}[1m]`])).toBe(FABLE);
		expect(nextModel([`${FABLE}[1m]`, OPUS_4_8, OPUS_5_6, OPUS_5_5])).toBeNull();
	});

	test('once every model of the ring has had the message there is none left', () => {
		expect(nextModel([OPUS_5_5, FABLE, OPUS_4_8, OPUS_5_6])).toBeNull();
		expect(nextModel(['claude-sonnet-4-6', OPUS_5_6, OPUS_5_5, FABLE, OPUS_4_8])).toBeNull();
	});
});
