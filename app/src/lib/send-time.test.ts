import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { fromField, nextSendTime, rememberSendTime, sendTimeProblem, toField } from './send-time';

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

// Times on 2026-11-09 and the day after, in the time zone the tests run in.
const at = (hour: number, minute = 0, day = 9) => new Date(2026, 10, day, hour, minute).getTime();

test('the first suggestion is 22:00, today until then and tomorrow from then on', () => {
	expect(nextSendTime(at(9, 30))).toBe(at(22));
	expect(nextSendTime(at(22))).toBe(at(22, 0, 10));
	expect(nextSendTime(at(23, 59))).toBe(at(22, 0, 10));
});

test('the next suggestion is the time of day last used, whatever the day', () => {
	rememberSendTime(at(1, 45, 20));
	expect(nextSendTime(at(1))).toBe(at(1, 45));
	expect(nextSendTime(at(9))).toBe(at(1, 45, 10));
});

test('what storage holds that is no time of day, and storage that throws, leave 22:00', () => {
	localStorage.setItem('orfoni.lastSendTime', 'soon');
	expect(nextSendTime(at(9))).toBe(at(22));
	vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
		throw new Error('denied');
	});
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
		throw new Error('denied');
	});
	expect(() => rememberSendTime(at(8))).not.toThrow();
	expect(nextSendTime(at(9))).toBe(at(22));
});

test('a time goes into a datetime-local field and comes back out of it', () => {
	expect(toField(at(7, 5))).toBe('2026-11-09T07:05');
	expect(fromField('2026-11-09T07:05')).toBe(at(7, 5));
	for (const value of ['', 'tomorrow', '2026-11-09T']) expect(fromField(value)).toBeNull();
});

test('a message needs a time, and one that is still to come', () => {
	expect(sendTimeProblem(null, at(9))).toBe('Enter the day and the time to send the message at.');
	expect(sendTimeProblem(at(9), at(9))).toBe('That time has passed. Pick a later one.');
	expect(sendTimeProblem(at(9, 1), at(9))).toBeNull();
});
