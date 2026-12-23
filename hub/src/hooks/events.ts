import { ClaudeSessionId } from '@orfoni/protocol';
import { z } from 'zod';
import { SEND_USER_FILE } from '../send-user-file.js';

type Event<T extends string, F> = { type: T; claudeSessionId: ClaudeSessionId } & F;

export type HookEvent =
	| Event<'session_start', { source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork' }>
	| Event<'session_end', { reason: string }>
	| Event<'prompt', { text: string }>
	| Event<'assistant_text', { messageId: string; index: number; final: boolean; delta: string }>
	| Event<'tool_start', { toolUseId: string; name: string; input: unknown; agentId?: string }>
	| Event<'tool_end', { toolUseId: string; name: string; input: unknown; output: unknown; cwd: string | null; agentId?: string }>
	| Event<'tool_failed', { toolUseId: string; name: string; error: string; interrupted: boolean; agentId?: string }>
	| Event<'permission_request', { name: string; input: unknown; suggestions: unknown[] }>
	| Event<'task_created', { taskId: string; subject: string }>
	| Event<'task_completed', { taskId: string; subject: string }>
	| Event<'stop', { lastAssistantMessage: string | null; transcriptPath: string | null }>
	| Event<'stop_failure', { error: string; lastAssistantMessage: string | null; transcriptPath: string | null }>
	| Event<'notification', { kind: string }>;

export class HookParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'HookParseError';
	}
}

function hook<S extends z.ZodRawShape, E extends HookEvent>(
	shape: S,
	toEvent: (body: z.output<z.ZodObject<S & { session_id: typeof ClaudeSessionId }>>) => E,
) {
	return z.object({ ...shape, session_id: ClaudeSessionId }).transform(toEvent);
}

const lastAssistantMessage = z.string().nullish().transform((text) => text ?? null);
const agentId = z.string().optional();

const schemas = {
	SessionStart: hook({ source: z.enum(['startup', 'resume', 'clear', 'compact', 'fork']) }, (b) => ({
		type: 'session_start',
		claudeSessionId: b.session_id,
		source: b.source,
	})),
	SessionEnd: hook({ reason: z.string() }, (b) => ({ type: 'session_end', claudeSessionId: b.session_id, reason: b.reason })),
	UserPromptSubmit: hook({ prompt: z.string() }, (b) => ({ type: 'prompt', claudeSessionId: b.session_id, text: b.prompt })),
	MessageDisplay: hook(
		{ message_id: z.string(), index: z.number().int(), final: z.boolean(), delta: z.string() },
		(b) => ({
			type: 'assistant_text',
			claudeSessionId: b.session_id,
			messageId: b.message_id,
			index: b.index,
			final: b.final,
			delta: b.delta,
		}),
	),
	PreToolUse: hook({ tool_use_id: z.string(), tool_name: z.string(), tool_input: z.unknown(), agent_id: agentId }, (b) => ({
		type: 'tool_start',
		claudeSessionId: b.session_id,
		toolUseId: b.tool_use_id,
		name: b.tool_name,
		input: b.tool_input,
		agentId: b.agent_id,
	})),
	PostToolUse: hook({ tool_use_id: z.string(), tool_name: z.string(), tool_input: z.unknown(), tool_response: z.unknown(), cwd: z.string().optional(), agent_id: agentId }, (b) => ({
		type: 'tool_end',
		claudeSessionId: b.session_id,
		toolUseId: b.tool_use_id,
		name: b.tool_name,
		input: b.tool_input,
		output: b.tool_response,
		cwd: b.cwd ?? null,
		agentId: b.agent_id,
	})),
	PostToolUseFailure: hook(
		{ tool_use_id: z.string(), tool_name: z.string(), error: z.string(), is_interrupt: z.boolean().default(false), agent_id: agentId },
		(b) => ({
			type: 'tool_failed',
			claudeSessionId: b.session_id,
			toolUseId: b.tool_use_id,
			name: b.tool_name,
			error: b.error,
			interrupted: b.is_interrupt,
			agentId: b.agent_id,
		}),
	),
	PermissionRequest: hook(
		{ tool_name: z.string(), tool_input: z.unknown(), permission_suggestions: z.array(z.unknown()).default([]) },
		(b) => ({
			type: 'permission_request',
			claudeSessionId: b.session_id,
			name: b.tool_name,
			input: b.tool_input,
			suggestions: b.permission_suggestions,
		}),
	),
	TaskCreated: hook({ task_id: z.string(), task_subject: z.string() }, (b) => ({
		type: 'task_created',
		claudeSessionId: b.session_id,
		taskId: b.task_id,
		subject: b.task_subject,
	})),
	Notification: hook({ notification_type: z.string() }, (b) => ({ type: 'notification', claudeSessionId: b.session_id, kind: b.notification_type })),
	TaskCompleted: hook({ task_id: z.string(), task_subject: z.string() }, (b) => ({
		type: 'task_completed',
		claudeSessionId: b.session_id,
		taskId: b.task_id,
		subject: b.task_subject,
	})),
	Stop: hook({ last_assistant_message: lastAssistantMessage, transcript_path: z.string().optional() }, (b) => ({
		type: 'stop',
		claudeSessionId: b.session_id,
		lastAssistantMessage: b.last_assistant_message,
		transcriptPath: b.transcript_path ?? null,
	})),
	StopFailure: hook({ error: z.string(), last_assistant_message: lastAssistantMessage, transcript_path: z.string().optional() }, (b) => ({
		type: 'stop_failure',
		claudeSessionId: b.session_id,
		error: b.error,
		lastAssistantMessage: b.last_assistant_message,
		transcriptPath: b.transcript_path ?? null,
	})),
};

type HookName = keyof typeof schemas;

function isHookName(name: string): name is HookName {
	return Object.hasOwn(schemas, name);
}

export function hookName(body: unknown): string {
	return typeof body === 'object' && body !== null && 'hook_event_name' in body && typeof body.hook_event_name === 'string' ? body.hook_event_name : '';
}

const MainSendUserFileEnd = z.object({ hook_event_name: z.literal('PostToolUse'), tool_name: z.literal(SEND_USER_FILE), agent_id: z.never().optional() });

// Claude Code waits for a hook's answer before it goes on, so holding the main conversation's SendUserFile PostToolUse until the hub has its copies keeps Claude from changing a file first.
export function holdsResponse(body: unknown): boolean {
	return hookName(body) === 'PermissionRequest' || MainSendUserFileEnd.safeParse(body).success;
}

export function parseHookEvent(hookName: string, body: unknown): HookEvent {
	if (!isHookName(hookName)) throw new HookParseError(`unknown hook ${hookName}`);
	const result = schemas[hookName].safeParse(body);
	if (!result.success) throw new HookParseError(`${hookName}: ${z.prettifyError(result.error)}`);
	return result.data;
}
