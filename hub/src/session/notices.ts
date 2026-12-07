import type { NoticeKind } from '@orfoni/protocol';
import type { SessionModel } from './reduce.js';

const said: Record<Exclude<NoticeKind, 'push'>, string> = {
	approval: 'Claude needs your approval',
	question: 'Claude is waiting for your answer',
	answered: 'Claude has answered',
	failed: 'Claude stopped with an error',
};

// orfoni goes on by itself from a failure it plans a continue or a switch of model for, or is sending one.
function goesOn(model: SessionModel): boolean {
	return model.continuing || (model.apiError?.continueAt ?? null) !== null || model.refusal?.step === 'reading' || model.refusal?.step === 'switching';
}

function stateNews(before: SessionModel, after: SessionModel): Exclude<NoticeKind, 'push'> | null {
	// A failure that orfoni goes on from needs nothing from you until orfoni gives up, which it may do after the failure, once it has read the transcript.
	if (after.state === 'failed') return !goesOn(after) && (before.state !== 'failed' || goesOn(before)) ? 'failed' : null;
	if (before.state === after.state) return null;
	switch (after.state) {
		case 'needs_approval':
			return 'approval';
		case 'needs_answer':
			return 'question';
		// Claude Code's own signal that you should hear about a turn a background task started is a push, so its end is not news by itself.
		case 'idle':
		case 'answered':
			return before.state === 'working' && after.turnFrom !== 'task' ? 'answered' : null;
		default:
			return null;
	}
}

// What a step of a session tells a person following it: a session that waits on them, has answered, or failed, and what Claude pushed to them.
export function noticesOf(before: SessionModel, after: SessionModel, folder: string): { kind: NoticeKind; body: string }[] {
	const kind = stateNews(before, after);
	const pushed = after.push !== null && after.push !== before.push ? [{ kind: 'push' as const, body: after.push.message }] : [];
	return [...(kind ? [{ kind, body: `${said[kind]} in ${folder}` }] : []), ...pushed];
}

// The name the session list shows: the title, or else the first message that is not a command.
export function titleOf(title: string | null, firstPrompt: string | null): string {
	return title || firstPrompt || 'Untitled session';
}
