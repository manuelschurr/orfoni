import { minutesOfDay, timeOfDay } from './ui/format';

const KEY = 'orfoni.lastSendTime';
// Late enough that the work runs overnight.
const FIRST = 22 * 60;

// The time of day you last scheduled a message for on this device, in minutes after midnight. Storage the app cannot use remembers none.
function lastSendTime(): number {
	try {
		return minutesOfDay(localStorage.getItem(KEY) ?? '') ?? FIRST;
	} catch {
		return FIRST;
	}
}

export function rememberSendTime(sendAt: number): void {
	const at = new Date(sendAt);
	try {
		localStorage.setItem(KEY, timeOfDay(at.getHours() * 60 + at.getMinutes()));
	} catch {
		// The next message then starts from 22:00.
	}
}

// When the clock next shows that time of day, which the dialogs suggest first.
export function nextSendTime(now: number): number {
	const minutes = lastSendTime();
	const at = new Date(now);
	at.setHours(0, minutes, 0, 0);
	if (at.getTime() <= now) at.setDate(at.getDate() + 1);
	return at.getTime();
}

// A time as a datetime-local field holds it, 2026-12-17T22:00 in the device's time zone, and back, or null while the field holds no whole time.
export function toField(time: number): string {
	const at = new Date(time);
	const two = (value: number) => String(value).padStart(2, '0');
	return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

export function fromField(value: string): number | null {
	const time = new Date(value).getTime();
	return value === '' || Number.isNaN(time) ? null : time;
}

// Why a message cannot go at the time a field holds, or null when it can.
export function sendTimeProblem(sendAt: number | null, now: number): string | null {
	if (sendAt === null) return 'Enter the day and the time to send the message at.';
	return sendAt <= now ? 'That time has passed. Pick a later one.' : null;
}
