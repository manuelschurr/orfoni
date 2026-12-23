import { RequestId, type ChatItem, type ClaudeSessionId } from '@orfoni/protocol';
import { z } from 'zod';

// Claude Code 2.1.357 has some models, such as Opus 5.6, put a plan up for comments without its plan mode: Claude writes the plan to a file of the conversation, and the terminal shows it in a card with Start. No request reaches the hub for it, so the hub follows the file in Claude's tool calls. Start and a comment reach Claude as the messages below.
export const START_PLAN = 'Start the plan';
const PLAN_COMMENT = 'On the plan: ';
const PLAN_FILE = /\/plans\/[^/]+-drafts\/plan-for-review\.md$/;

type PlanCard = Extract<ChatItem, { kind: 'plan' }>;

// The last plan Claude put up, and whether you have written since, after which a change to the plan is a new card and a change to another file means that Claude has started on it.
export interface PlanReview {
	card: PlanCard;
	answered: boolean;
}

const WrittenFile = z.object({ file_path: z.string(), content: z.string() });
const EditedFile = z.object({ file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() });
const EditOutput = z.object({ originalFile: z.string() });

export function planComment(text: string): string {
	return `${PLAN_COMMENT}${text}`;
}

// What you typed, when Claude Code took it for a comment because its card was open for one.
export function withoutPlanComment(prompt: string): string {
	return prompt.startsWith(PLAN_COMMENT) ? prompt.slice(PLAN_COMMENT.length) : prompt;
}

function isReviewCard(item: ChatItem): item is PlanCard {
	return item.kind === 'plan' && item.review === true;
}

// The path of the file a finished call changed and what it holds since, which is null when the hub cannot tell.
function changedFile(item: ChatItem, known: string | null): { path: string; text: string | null } | null {
	if (item.kind !== 'tool' || item.status !== 'done') return null;
	if (item.name === 'Write') {
		const written = WrittenFile.safeParse(item.input);
		return written.success ? { path: written.data.file_path, text: written.data.content } : null;
	}
	if (item.name !== 'Edit') return null;
	const edited = EditedFile.safeParse(item.input);
	if (!edited.success) return null;
	const { file_path: path, old_string: from, new_string: to, replace_all: all } = edited.data;
	const before = EditOutput.safeParse(item.output).data?.originalFile ?? known;
	return { path, text: before === null ? null : all ? before.replaceAll(from, () => to) : before.replace(from, () => to) };
}

// The review after an item of the chat, and the cards that item adds or changes.
export function followPlan(review: PlanReview | null, item: ChatItem, claudeSessionId: ClaudeSessionId): { review: PlanReview | null; cards: PlanCard[] } {
	const open = review?.card.status === 'pending' ? review : null;
	const started = (card: PlanCard) => {
		const approved: PlanCard = { ...card, status: 'approved' };
		return { review: { card: approved, answered: true }, cards: [approved] };
	};
	if (item.kind === 'user') {
		if (open === null) return { review, cards: [] };
		return withoutPlanComment(item.text).trim() === START_PLAN ? started(open.card) : { review: { ...open, answered: true }, cards: [] };
	}
	const file = changedFile(item, review?.card.plan ?? null);
	if (item.kind !== 'tool' || file === null) return { review, cards: [] };
	if (!PLAN_FILE.test(file.path)) return open?.answered ? started(open.card) : { review, cards: [] };
	if (file.text === null) return { review, cards: [] };
	if (open !== null && !open.answered) {
		const card = { ...open.card, plan: file.text };
		return { review: { card, answered: false }, cards: [card] };
	}
	const card: PlanCard = { kind: 'plan', requestId: RequestId.parse(`plan-${claudeSessionId}-${item.toolUseId}`), plan: file.text, status: 'pending', review: true };
	return { review: { card, answered: false }, cards: open === null ? [card] : [{ ...open.card, status: 'withdrawn' }, card] };
}

export function putCards(chat: ChatItem[], cards: PlanCard[]): ChatItem[] {
	return cards.reduce((items, card) => {
		const index = items.findIndex((item) => item.kind === 'plan' && item.requestId === card.requestId);
		return index === -1 ? [...items, card] : items.with(index, card);
	}, chat);
}

// The whole chat with its plan cards, whatever cards it held, since those of the live part miss what came before.
export function withPlanReview(chat: ChatItem[], claudeSessionId: ClaudeSessionId): { chat: ChatItem[]; review: PlanReview | null } {
	let review: PlanReview | null = null;
	const shown: ChatItem[] = [];
	const at = new Map<RequestId, number>();
	for (const item of chat) {
		if (isReviewCard(item)) continue;
		shown.push(item);
		const next = followPlan(review, item, claudeSessionId);
		review = next.review;
		for (const card of next.cards) {
			const index = at.get(card.requestId) ?? shown.length;
			at.set(card.requestId, index);
			shown[index] = card;
		}
	}
	return { chat: shown, review };
}
