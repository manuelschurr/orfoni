import { randomUUID } from 'node:crypto';
import { modelName, modelNames, plainModel, withUploadNames, type ChatItem, type ClaudeSessionId, type PermissionMode, type RequestId, type RequestOutcome, type ScheduledId, type SessionStateKind, type TaskItem } from '@orfoni/protocol';
import { z } from 'zod';
import type { Activity } from '../activity.js';
import type { AsideAnswer } from '../aside.js';
import type { HookEvent } from '../hooks/events.js';
import type { PaneMemory } from '../memory.js';
import type { StatusLine } from '../status-line.js';
import type { Summary } from '../summaries.js';
import { continueAfterError, passes } from '../limit.js';
import { peerMessages } from '../peer-message.js';
import { followPlan, putCards, started, type PlanReview } from '../plan-review.js';
import { nextModel } from '../refusal.js';
import { inOrder, type Scheduled } from '../scheduled.js';
import { taskNotice } from '../task-notification.js';
import { sameTaskList, trackTasks, type PendingTaskCall } from './tasks.js';

export interface SessionModel {
	state: SessionStateKind;
	stateSince: number;
	claudeSessionId: ClaudeSessionId;
	chat: ChatItem[];
	// The batches of text that came so far of each message that misses some, by message ID.
	arriving: ReadonlyMap<string, Batches>;
	// The last turn's reply, when none of its batches had come by the end of the turn, and the message they belong to once one has.
	early: { reply: string; messageId: string | null } | null;
	// The last plan Claude put up for your comments in this conversation, as far as the hub has read it.
	review: PlanReview | null;
	// What names the session while it has no title, which a restart keeps, unlike the chat.
	firstPrompt: string | null;
	openRequests: RequestId[];
	viewing: boolean;
	chatStartedAt: number | null;
	summary: Summary | null;
	taskList: TaskItem[];
	pendingTaskCalls: PendingTaskCall[];
	memory: PaneMemory | null;
	// The numbers of the shells opened from the session that still run, in order, as the hub last read them from tmux. Closing a shell's tab in the app leaves it running, so this is how the app finds it again.
	shells: number[];
	statusLine: StatusLine | null;
	// The model ID and effort Claude Code last reported, kept after it has exited and across a hub restart, so the session starts again on what it ran on.
	ranOn: { model: string; effort: string | null } | null;
	activity: Activity | null;
	// The mode Claude Code last reported in a hook, so a relaunch or a fork keeps it, which a hub restart keeps too.
	permissionMode: PermissionMode | null;
	turnFrom: 'you' | 'task' | null;
	push: { message: string; at: number } | null;
	lastTurnEndedAt: number | null;
	lastViewedAt: number | null;
	// When a message last passed between you and Claude: a message to Claude, a reply, a request, or the end of a turn. A hub restart keeps it, unlike stateSince.
	lastActiveAt: number;
	// The plan limit the last turn ran into, for as long as the session stands where that left it: when the turn failed, when the limit resets, once the hub has read that from the transcript, and when the hub sends continue, if it does.
	limit: { at: number; resetsAt: number | null; continueAt: number | null } | null;
	// The API error the last turn ended on, when a continue gets past it, for as long as the session stands where that left it: when the turn failed, and when the hub sends continue, if it does.
	apiError: { at: number; continueAt: number | null } | null;
	// The continues the hub sent after a limit or an API error without Claude getting anywhere since.
	continues: number;
	// The message a model refused, while the hub moves it to another model. A restart forgets it, which costs at most one more round of the models.
	refusal: Refusal | null;
	// The models that refused a message and the model orfoni moved the session to, while it runs on that one, which a restart keeps.
	modelSwitch: { refusedBy: string[]; to: string } | null;
	// The hub is sending continue, so the next message is its own and not one from you.
	continuing: boolean;
	// Your messages for later, in the order they go. They belong to the session and not to its conversation, so /clear keeps them, and so do Stop and a hub restart.
	scheduled: Scheduled[];
}

// Claude Code hands over a message in batches of lines and numbers them. It runs their hooks at the same time, so they arrive in any order. last is the number of the final one, once that has come.
interface Batches {
	deltas: ReadonlyMap<number, string>;
	last: number | null;
}

// A message that a model refused, from the turn that failed on it until Claude gets somewhere with it on another model. tried holds the models it has been on, the first that refused it leading.
export type Refusal =
	// The turn failed on invalid_request, and the hub reads the transcript to learn whether a model refused the message.
	| { step: 'reading'; tried: string[] }
	// The hub starts Claude Code again on the model the message goes to and sends continue.
	| { step: 'switching'; tried: string[]; to: string }
	// The continue went out on the last model in tried, so a further refusal moves on from there.
	| { step: 'sent'; tried: string[] };

export type SessionInput =
	// Claude Code noted that Claude has gone on from the plan.
	| { kind: 'plan_started'; requestId: RequestId; at: number }
	// The hub read the conversation's transcript, which holds what came before the hub started.
	| { kind: 'plan_read'; claudeSessionId: ClaudeSessionId; review: PlanReview | null; at: number }
	| { kind: 'hook'; event: HookEvent; at: number }
	| { kind: 'request_opened'; requestId: RequestId; item: ChatItem; at: number }
	| { kind: 'request_closed'; requestId: RequestId; outcome: RequestOutcome | 'withdrawn'; at: number }
	| { kind: 'request_cancelled'; requestId: RequestId; at: number }
	| { kind: 'request_kept_to_terminal'; requestId: RequestId; at: number }
	| { kind: 'view_changed'; viewing: boolean; at: number }
	| { kind: 'marked_unread'; at: number }
	| { kind: 'interrupted'; at: number }
	| { kind: 'pane_exited'; at: number }
	| { kind: 'stopped'; at: number }
	| { kind: 'summarized'; summary: Summary; at: number }
	| { kind: 'memory_read'; memory: PaneMemory | null; at: number }
	| { kind: 'shells_listed'; shells: number[]; at: number }
	| { kind: 'status_line'; statusLine: StatusLine; at: number }
	| { kind: 'activity'; activity: Activity | null; at: number }
	| { kind: 'task_files'; claudeSessionId: ClaudeSessionId; taskList: TaskItem[]; at: number }
	| { kind: 'permission_mode'; mode: PermissionMode; at: number }
	| { kind: 'limit_planned'; resetsAt: number | null; continueAt: number | null; note?: string; at: number }
	| { kind: 'refusal_read'; model: string | null; at: number }
	| { kind: 'continuing'; at: number }
	| { kind: 'continue_dropped'; note: string; at: number }
	| { kind: 'message_scheduled'; message: Scheduled; at: number }
	| { kind: 'scheduled_changed'; id: ScheduledId; text: string; sendAt: number; at: number }
	| { kind: 'scheduled_failed'; id: ScheduledId; problem: string; at: number }
	// Claude Code confirmed the message, or you deleted it.
	| { kind: 'scheduled_done'; id: ScheduledId; at: number }
	| { kind: 'aside_asked'; id: string; question: string; at: number }
	| { kind: 'aside_answered'; id: string; answer: AsideAnswer; at: number };

type ToolItem = Extract<ChatItem, { kind: 'tool' }>;
type AssistantItem = Extract<ChatItem, { kind: 'assistant' }>;
type AssistantText = Extract<HookEvent, { type: 'assistant_text' }>;

export function waitsOnYou(state: SessionStateKind): boolean {
	return state === 'needs_approval' || state === 'needs_answer';
}

export function inTurn(state: SessionStateKind): boolean {
	return state === 'working' || waitsOnYou(state);
}

export function endsSession(event: HookEvent): boolean {
	return event.type === 'session_end' && event.reason !== 'clear' && event.reason !== 'resume';
}

export function emptySession(at: number, claudeSessionId: ClaudeSessionId): SessionModel {
	return { state: 'idle', stateSince: at, claudeSessionId, chat: [], arriving: new Map(), early: null, review: null, firstPrompt: null, openRequests: [], viewing: false, chatStartedAt: null, summary: null, taskList: [], pendingTaskCalls: [], memory: null, shells: [], statusLine: null, ranOn: null, activity: null, permissionMode: null, turnFrom: null, push: null, lastTurnEndedAt: null, lastViewedAt: null, lastActiveAt: at, limit: null, apiError: null, continues: 0, refusal: null, modelSwitch: null, continuing: false, scheduled: [] };
}

export function unread({ lastTurnEndedAt, lastViewedAt }: Pick<SessionModel, 'lastTurnEndedAt' | 'lastViewedAt'>): boolean {
	return lastTurnEndedAt !== null && lastTurnEndedAt > (lastViewedAt ?? -Infinity);
}

// A turn that a background task started is not news by itself, since Claude tells you what is through PushNotification, so it leaves the session read or unread as it was.
function endTurn(model: SessionModel, at: number): SessionModel {
	if (model.turnFrom === 'task') return enter(model, !model.viewing && unread(model) ? 'answered' : 'idle', at);
	return enter({ ...model, lastTurnEndedAt: at, lastViewedAt: model.viewing ? at : model.lastViewedAt }, model.viewing ? 'idle' : 'answered', at);
}

const PushInput = z.object({ message: z.string().min(1) });

// No Claude Code runs to report a model or effort for a session that is offline.
function goOffline(model: SessionModel, at: number): SessionModel {
	return enter({ ...model, statusLine: null }, 'offline', at);
}

const MEMORY_STEP_BYTES = 50 * 1024 * 1024;

function memoryChanged(before: PaneMemory | null, after: PaneMemory | null): boolean {
	if (before === null || after === null) return before !== after;
	const step = Math.abs(after.currentBytes - before.currentBytes);
	return step > MEMORY_STEP_BYTES || step > before.currentBytes * 0.1 || after.maxBytes !== before.maxBytes || after.oomKills !== before.oomKills;
}

function readMemory(model: SessionModel, memory: PaneMemory | null, at: number): SessionModel {
	if (!memoryChanged(model.memory, memory)) return model;
	const kills = model.memory && memory ? memory.oomKills - model.memory.oomKills : 0;
	if (kills <= 0) return { ...model, memory };
	const text = kills === 1 ? 'A process in this session ran out of memory and was killed.' : `${kills} processes in this session ran out of memory and were killed.`;
	return { ...model, memory, chat: [...model.chat, { kind: 'notice', id: `notice-${randomUUID()}`, text, at }] };
}

function readStatusLine(model: SessionModel, statusLine: StatusLine): SessionModel {
	const kept = model.statusLine;
	// The plan usage is the account's, which the hub keeps apart, so it alone changes no session.
	const same = kept !== null && kept.model.id === statusLine.model.id && kept.model.name === statusLine.model.name && kept.effort === statusLine.effort && kept.context === statusLine.context;
	return same ? model : { ...model, statusLine, ranOn: ranOnAfter(model.ranOn, statusLine) };
}

// The hub saves its state when this changes, which the context does with every reply and the model and effort seldom do.
function ranOnAfter(before: SessionModel['ranOn'], { model, effort }: StatusLine): SessionModel['ranOn'] {
	return before !== null && before.model === model.id && before.effort === effort ? before : { model: model.id, effort };
}

// The session runs on another model than orfoni moved it to once you pick one, type /model, or Claude Code falls back to one by itself.
function leftSwitch(model: SessionModel, statusLine: StatusLine): SessionModel {
	return model.modelSwitch !== null && plainModel(statusLine.model.id) !== model.modelSwitch.to ? { ...model, modelSwitch: null } : model;
}

function active(model: SessionModel, at: number): SessionModel {
	return { ...model, lastActiveAt: at };
}

function enter(model: SessionModel, state: SessionStateKind, at: number): SessionModel {
	return model.state === state ? model : { ...model, state, stateSince: at };
}

function noticed(model: SessionModel, text: string, at: number): SessionModel {
	return { ...model, chat: [...model.chat, { kind: 'notice', id: `notice-${randomUUID()}`, text, at }] };
}

// Claude Code reports a plan limit as a rate limit, and the hub then reads from the transcript when it resets. It reports a refusal as invalid_request, which covers other errors too, so the hub reads there whether a model refused the message. An API error that passes needs nothing read, so its continue is planned here.
function failedOn(model: SessionModel, error: string, at: number): SessionModel {
	const limit = error === 'rate_limit' ? { at, resetsAt: null, continueAt: null } : null;
	const refusal: Refusal | null = error === 'invalid_request' ? { step: 'reading', tried: model.refusal?.tried ?? [] } : model.refusal;
	if (!passes(error)) return { ...model, limit, apiError: null, refusal };
	const continueAt = continueAfterError(model.continues, at);
	const planned = { ...model, limit, apiError: { at, continueAt } };
	return continueAt === null ? noticed(planned, `The API failed on ${model.continues} continues in a row, so orfoni sends no more. A message from you starts it again.`, at) : planned;
}

// Only a reply from the model calls a tool or ends a turn, so either shows that a continue got Claude somewhere.
function gotSomewhere(model: SessionModel): SessionModel {
	return model.continues === 0 ? model : { ...model, continues: 0 };
}

// Background agents keep working after the turn on the main thread failed, so only the main thread shows that the model the message went to got somewhere with it.
function tookMessage(model: SessionModel): SessionModel {
	return model.refusal?.step === 'sent' ? { ...model, refusal: null } : model;
}

function readRefusal(model: SessionModel, refuser: string | null, at: number): SessionModel {
	const { refusal } = model;
	if (refusal?.step !== 'reading') return model;
	if (refuser === null) return { ...model, refusal: null };
	const plain = plainModel(refuser);
	const tried = refusal.tried.includes(plain) ? refusal.tried : [...refusal.tried, plain];
	const to = nextModel(tried);
	if (to === null) return noticed({ ...model, refusal: null }, `${modelNames(tried)} refused this message, so orfoni tries no other model.`, at);
	return noticed({ ...model, refusal: { step: 'switching', tried, to } }, `${modelName(plain)} refused this message, so orfoni sends it to ${modelName(to)}.`, at);
}

function upsert<T extends ChatItem>(chat: ChatItem[], matches: (item: ChatItem) => item is T, update: (existing: T | undefined) => T): ChatItem[] {
	const index = chat.findIndex(matches);
	return index === -1 ? [...chat, update(undefined)] : chat.with(index, update(chat[index] as T));
}

function isTool(toolUseId: string) {
	return (item: ChatItem): item is ToolItem => item.kind === 'tool' && item.toolUseId === toolUseId;
}

function isAssistant(messageId: string) {
	return (item: ChatItem): item is AssistantItem => item.kind === 'assistant' && item.id === messageId;
}

function inBatchOrder({ deltas }: Batches): [number, string][] {
	return [...deltas].sort(([a], [b]) => a - b);
}

// Whether the batches that came can be parts of the reply: the first one at its start, and the others after it in their order.
function partsOf(reply: string, batches: Batches): boolean {
	let from = 0;
	return inBatchOrder(batches).every(([index, delta]) => {
		const at = reply.indexOf(delta.trimEnd(), from);
		from = at + delta.trimEnd().length;
		return index === 0 ? at === 0 : at !== -1;
	});
}

function readText(model: SessionModel, { messageId, index, delta, final }: AssistantText, at: number): SessionModel {
	const { early } = model;
	if (early?.messageId === messageId || model.chat.find(isAssistant(messageId))?.done) return model;
	const before = model.arriving.get(messageId);
	const batches: Batches = { deltas: new Map(before?.deltas).set(index, delta), last: final ? index : (before?.last ?? null) };
	if (early !== null && early.messageId === null && partsOf(early.reply, batches)) return { ...model, early: { ...early, messageId } };
	const done = batches.last !== null && batches.deltas.size === batches.last + 1;
	const arriving = new Map(model.arriving);
	if (done) arriving.delete(messageId);
	else arriving.set(messageId, batches);
	const text = inBatchOrder(batches).map(([, part]) => part).join('');
	return { ...(final ? active(model, at) : model), arriving, chat: upsert(model.chat, isAssistant(messageId), () => ({ kind: 'assistant', id: messageId, text, done })) };
}

// Stop can overtake the last batches of the reply, and those whose hook Claude Code cut off never come, but it carries the whole reply itself.
function completeReply(before: SessionModel, reply: string | null): SessionModel {
	const model = before.early === null ? before : { ...before, early: null };
	if (reply === null || reply.trim() === '') return model;
	const prompt = model.chat.findLastIndex((item) => item.kind === 'user');
	const shown = model.chat.findLast((item, index): item is AssistantItem => {
		if (item.kind !== 'assistant') return false;
		const batches = model.arriving.get(item.id);
		return batches ? partsOf(reply, batches) : index > prompt && item.text.trim() === reply.trim();
	});
	if (shown?.done) return model;
	if (!shown) return { ...model, early: { reply, messageId: null }, chat: [...model.chat, { kind: 'assistant', id: `reply-${randomUUID()}`, text: reply, done: true }] };
	const arriving = new Map(model.arriving);
	arriving.delete(shown.id);
	return { ...model, arriving, chat: upsert(model.chat, isAssistant(shown.id), () => ({ ...shown, text: reply, done: true })) };
}

function followPlans(model: SessionModel, items: ChatItem[]): SessionModel {
	return items.reduce((followed, item) => {
		const { review, cards } = followPlan(followed.review, item, followed.claudeSessionId);
		return review === followed.review ? followed : { ...followed, review, chat: putCards(followed.chat, cards) };
	}, model);
}

function closeRequest(model: SessionModel, requestId: RequestId, outcome: RequestOutcome | 'withdrawn', after: SessionStateKind, at: number): SessionModel {
	const openRequests = model.openRequests.filter((id) => id !== requestId);
	const next = {
		...model,
		openRequests,
		chat: model.chat.map((item) => ('requestId' in item && item.requestId === requestId ? ({ ...item, status: outcome } as ChatItem) : item)),
	};
	return waitsOnYou(model.state) && openRequests.length === 0 ? enter(next, after, at) : next;
}

function withTasks(model: SessionModel, event: HookEvent): SessionModel {
	const { taskList, pendingTaskCalls } = trackTasks(model, event);
	return taskList === model.taskList && pendingTaskCalls === model.pendingTaskCalls ? model : { ...model, taskList, pendingTaskCalls };
}

// Claude Code shows the line only while it works, and the hub reads it only while a client views the session.
function liveActivity(model: SessionModel): SessionModel {
	return model.activity !== null && !(model.state === 'working' && model.viewing) ? { ...model, activity: null } : model;
}

const FIRST_PROMPT_CHARS = 200;

// The first line of the first message you sent that is not a command, with the names of uploads in place of their paths, and cut short, since it goes out with every update of the session.
export function namingPrompt(chat: ChatItem[]): string | null {
	const prompt = chat.find((item) => item.kind === 'user' && !/^[/!]/.test(item.text.trim()));
	if (prompt?.kind !== 'user') return null;
	const line = withUploadNames(prompt.text.trim().split('\n', 1)[0] ?? '');
	return [...line].slice(0, FIRST_PROMPT_CHARS).join('') || null;
}

// Claude Code sends Claude a background task's notice, a subagent's report and another session's message through the prompt, the way it sends what you type.
function promptItems(text: string, at: number): ChatItem[] {
	const notice = taskNotice(text);
	if (notice !== null) return [{ kind: 'notice', id: `notice-${randomUUID()}`, text: notice, at }];
	const peers = peerMessages(text, `peer-${randomUUID()}`, at);
	return peers.length > 0 ? peers : [{ kind: 'user', id: `user-${randomUUID()}`, text, at }];
}

export function reduce(model: SessionModel, input: SessionInput): SessionModel {
	const stepped = step(model, input);
	const live = liveActivity(input.kind === 'hook' ? withTasks(stepped, input.event) : stepped);
	// A limit or an API error stands only while the session stands where the failed turn left it.
	const next = (live.limit !== null || live.apiError !== null) && live.state !== 'failed' ? { ...live, limit: null, apiError: null } : live;
	if (next.chat === model.chat) return next;
	const chatStartedAt = next.chat.length === 0 ? null : model.chat.length === 0 ? input.at : model.chatStartedAt;
	return { ...next, chatStartedAt };
}

function step(model: SessionModel, input: SessionInput): SessionModel {
	const { at } = input;
	switch (input.kind) {
		case 'hook': {
			const { event } = input;
			switch (event.type) {
				case 'session_start': {
					const fresh = event.source === 'clear' || event.claudeSessionId !== model.claudeSessionId;
					const next = fresh ? { ...model, claudeSessionId: event.claudeSessionId, chat: [], arriving: new Map(), early: null, review: null, firstPrompt: null, summary: null, taskList: [], pendingTaskCalls: [], continues: 0, refusal: null, modelSwitch: null } : model;
					return event.source === 'compact' ? next : enter(next, 'idle', at);
				}
				case 'prompt': {
					const items = promptItems(event.text, at);
					const yours = items[0]?.kind === 'user';
					// A message from you starts the count of continues and the models a refused message went to afresh, and the hub's own continue does not.
					const fromYou = yours && !model.continuing;
					// Claude Code also hands Claude a report that comes in while it works, and the turn stays with whoever started it.
					const turnFrom = yours ? 'you' : inTurn(model.state) ? model.turnFrom : 'task';
					return enter({ ...followPlans({ ...model, chat: [...model.chat, ...items] }, items), firstPrompt: model.firstPrompt ?? namingPrompt(items), turnFrom, lastActiveAt: at, continues: fromYou ? 0 : model.continues, refusal: fromYou ? null : model.refusal, continuing: false }, 'working', at);
				}
				case 'assistant_text':
					return readText(model, event, at);
				case 'tool_start': {
					const push = event.name === 'PushNotification' ? PushInput.safeParse(event.input) : undefined;
					const pushed = gotSomewhere(push?.success ? { ...model, push: { message: push.data.message, at } } : model);
					if (event.agentId !== undefined) return pushed;
					return {
						...tookMessage(pushed),
						chat: upsert(model.chat, isTool(event.toolUseId), () => ({
							kind: 'tool',
							toolUseId: event.toolUseId,
							name: event.name,
							input: event.input,
							status: 'running',
						})),
					};
				}
				case 'tool_end': {
					if (event.agentId !== undefined) return model;
					const chat = upsert(model.chat, isTool(event.toolUseId), (existing) => ({
						kind: 'tool',
						toolUseId: event.toolUseId,
						name: event.name,
						input: existing?.input ?? event.input,
						status: 'done',
						output: event.output,
					}));
					return followPlans({ ...model, chat }, chat.filter(isTool(event.toolUseId)));
				}
				case 'tool_failed':
					if (event.agentId !== undefined) return model;
					return {
						...model,
						chat: upsert(model.chat, isTool(event.toolUseId), (existing) => ({
							kind: 'tool',
							toolUseId: event.toolUseId,
							name: event.name,
							input: existing?.input,
							status: 'failed',
							output: event.error,
						})),
					};
				case 'stop':
					return endTurn(completeReply(tookMessage(gotSomewhere(active(model, at))), event.lastAssistantMessage), at);
				case 'stop_failure':
					return enter(failedOn(noticed(active(model, at), event.lastAssistantMessage ?? event.error, at), event.error, at), 'failed', at);
				case 'session_end':
					return endsSession(event) ? goOffline(model, at) : model;
				case 'notification':
					return event.kind === 'idle_prompt' && model.state === 'working' ? endTurn(model, at) : model;
				case 'task_created':
				case 'task_completed':
				case 'permission_request':
					return model;
			}
		}
		case 'request_opened': {
			const waiting = input.item.kind === 'question' || input.item.kind === 'plan' ? 'needs_answer' : 'needs_approval';
			return enter(
				{ ...active(model, at), chat: [...model.chat, input.item], openRequests: [...model.openRequests, input.requestId] },
				waiting,
				at,
			);
		}
		case 'request_closed':
			return closeRequest(model, input.requestId, input.outcome, 'working', at);
		case 'request_cancelled':
			return closeRequest(model, input.requestId, 'withdrawn', 'idle', at);
		case 'request_kept_to_terminal':
			return { ...model, chat: model.chat.map((item) => (item.kind === 'approval' && item.requestId === input.requestId && item.status === 'pending' ? { ...item, terminalOnly: true } : item)) };
		// A session only stays answered while a client views it when you marked it unread there, and leaving it then keeps it unread.
		case 'view_changed':
			return enter({ ...model, viewing: input.viewing, lastViewedAt: input.viewing || model.state !== 'answered' ? at : model.lastViewedAt }, input.viewing && model.state === 'answered' ? 'idle' : model.state, at);
		// You mark a session unread to come back to it later. One that works, waits on you or failed shows in the list anyway, and an offline one has no state for it.
		case 'marked_unread':
			return model.state === 'idle' ? enter({ ...model, lastTurnEndedAt: model.lastTurnEndedAt ?? at, lastViewedAt: null }, 'answered', at) : model;
		case 'interrupted':
			return model.state === 'offline' ? model : enter({ ...model, refusal: null }, 'idle', at);
		case 'pane_exited':
			return goOffline(model, at);
		// Claude Code ends both when you stop it and when the hub starts it again on another model, and only Stop ends the switch.
		case 'stopped':
			return model.refusal === null ? model : { ...model, refusal: null };
		case 'plan_started': {
			if (model.review?.card.requestId !== input.requestId || model.review.card.status !== 'pending') return model;
			const review = started(model.review);
			return { ...model, review, chat: putCards(model.chat, [review.card]) };
		}
		// What the hub followed live is newer than the transcript it read.
		case 'plan_read':
			return input.review === null || model.review !== null || input.claudeSessionId !== model.claudeSessionId ? model : { ...model, review: input.review };
		case 'summarized':
			return { ...model, summary: input.summary };
		case 'memory_read':
			return readMemory(model, input.memory, at);
		case 'shells_listed':
			return input.shells.join() === model.shells.join() ? model : { ...model, shells: input.shells };
		case 'status_line':
			return leftSwitch(readStatusLine(model, input.statusLine), input.statusLine);
		case 'activity':
			return JSON.stringify(input.activity) === JSON.stringify(model.activity) ? model : { ...model, activity: input.activity };
		// A read that started before /clear names the conversation that ended.
		case 'task_files':
			return input.claudeSessionId !== model.claudeSessionId || sameTaskList(input.taskList, model.taskList) ? model : { ...model, taskList: input.taskList };
		case 'permission_mode':
			return input.mode === model.permissionMode ? model : { ...model, permissionMode: input.mode };
		case 'limit_planned': {
			if (model.limit === null) return model;
			const planned = { ...model, limit: { ...model.limit, resetsAt: input.resetsAt, continueAt: input.continueAt } };
			return input.note === undefined ? planned : noticed(planned, input.note, at);
		}
		case 'refusal_read':
			return readRefusal(model, input.model, at);
		case 'continuing': {
			const { refusal } = model;
			// A switch of model is no continue after a limit or an API error, so it counts toward neither. The old Claude Code has ended by now, so no status line of its own can end the switch.
			if (refusal?.step === 'switching') return { ...model, continuing: true, refusal: { step: 'sent', tried: [...refusal.tried, refusal.to] }, modelSwitch: { refusedBy: refusal.tried, to: refusal.to } };
			const counted = { ...model, continues: model.continues + 1, continuing: true };
			if (model.limit !== null) return noticed({ ...counted, limit: { ...model.limit, continueAt: null } }, 'The limit has reset, so orfoni sends continue.', at);
			if (model.apiError !== null) return noticed({ ...counted, apiError: { ...model.apiError, continueAt: null } }, 'orfoni sends continue after the API error.', at);
			return model;
		}
		case 'continue_dropped':
			return noticed({ ...model, continuing: false, refusal: null }, input.note, at);
		case 'message_scheduled':
			return { ...model, scheduled: inOrder([...model.scheduled, input.message]) };
		case 'scheduled_changed':
			return { ...model, scheduled: inOrder(model.scheduled.map((message) => (message.id === input.id ? { ...message, text: input.text, sendAt: input.sendAt, problem: null } : message))) };
		case 'scheduled_failed':
			return { ...model, scheduled: model.scheduled.map((message) => (message.id === input.id ? { ...message, problem: input.problem } : message)) };
		case 'scheduled_done':
			return { ...model, scheduled: model.scheduled.filter((message) => message.id !== input.id) };
		// A side question changes nothing about the session, since Claude Code keeps it out of the conversation.
		case 'aside_asked':
			return { ...model, chat: [...model.chat, { kind: 'aside', id: input.id, question: input.question, status: 'asking', text: '', at }] };
		// The answer to a question asked before a /clear has no place in the conversation that followed.
		case 'aside_answered': {
			const index = model.chat.findIndex((item) => item.kind === 'aside' && item.id === input.id);
			const asked = model.chat[index];
			return asked?.kind === 'aside' ? { ...model, chat: model.chat.with(index, { ...asked, ...input.answer }) } : model;
		}
	}
}
