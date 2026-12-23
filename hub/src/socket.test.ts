import { expect, test } from 'vitest';
import { heldSocket } from './socket.js';

test('takes the socket systemd hands over, which it names by the process it is for', () => {
	expect(heldSocket({ LISTEN_FDS: '1', LISTEN_PID: '42' }, 42)).toBe(3);
});

test.each([{}, { LISTEN_FDS: '1' }, { LISTEN_FDS: '1', LISTEN_PID: '41' }, { LISTEN_FDS: '0', LISTEN_PID: '42' }])('finds none in %j', (env) => {
	expect(heldSocket(env, 42)).toBeNull();
});
