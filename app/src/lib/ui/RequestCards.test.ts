import { RequestId } from '@orfoni/protocol';
import { fireEvent, render, screen } from '@testing-library/svelte';
import { expect, test } from 'vitest';
import { connectedClient, summary } from '../testing';
import ApprovalCard from './ApprovalCard.svelte';
import PlanCard from './PlanCard.svelte';
import QuestionCard from './QuestionCard.svelte';

const requestId = RequestId.parse('r1');
const question = { question: 'Which color do you prefer?', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] };

test('a pending approval offers Allow, Always allow, and Deny, and Allow answers the hub', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'needs_approval')]);
	render(ApprovalCard, { client, item: { kind: 'approval', requestId, toolName: 'Write', input: { file_path: '/root/a.txt' }, status: 'pending' } });
	expect(screen.getAllByRole('button', { name: /^(Allow|Always allow|Deny)$/ }).map((b) => b.textContent?.trim())).toEqual(['Allow', 'Always allow', 'Deny']);
	await fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
	expect(transport.requests('decide')).toMatchObject([{ requestId: 'r1', decision: { type: 'allow' } }]);
});

test('an approval Claude Code takes only in its terminal offers no Allow or Deny, only a button that opens the terminal', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'needs_approval')]);
	let opened = 0;
	const item = { kind: 'approval', requestId, toolName: 'mcp__claude-artifacts__delete_artifact', input: { slug: '9e43d5f3', artifact_title: 'Swarm run pages' }, status: 'pending', terminalOnly: true } as const;
	const card = render(ApprovalCard, { client, item, onterminal: () => opened++ });
	expect(screen.getByText('Claude Code takes this answer only in its terminal.')).toBeTruthy();
	expect(document.body.textContent).toContain('Swarm run pages');
	expect(screen.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual(['Open terminal']);
	await fireEvent.click(screen.getByRole('button', { name: 'Open terminal' }));
	expect(opened).toBe(1);
	expect(transport.requests('decide')).toEqual([]);
	card.unmount();

	render(ApprovalCard, { client, item });
	expect(screen.getByText('Claude Code takes this answer only in its terminal.')).toBeTruthy();
	expect(screen.queryAllByRole('button')).toEqual([]);
});

test('an approval for a long command or file shows the whole input on demand before you decide', async () => {
	const { client } = await connectedClient([summary('a1', 'needs_approval')]);
	const command = Array.from({ length: 450 }, (_, i) => `echo line ${i + 1}`).join('\n');
	const bash = render(ApprovalCard, { client, item: { kind: 'approval', requestId, toolName: 'Bash', input: { command }, status: 'pending' } });
	expect(document.body.textContent).toContain('echo line 200');
	expect(document.body.textContent).not.toContain('echo line 201');
	expect(screen.getByText('250 more lines not shown')).toBeTruthy();
	await fireEvent.click(screen.getByRole('button', { name: 'Show the whole command' }));
	expect(document.body.textContent).toContain('echo line 450');
	expect(screen.queryByText(/not shown/)).toBeNull();
	bash.unmount();

	const content = 'y'.repeat(300_000);
	render(ApprovalCard, { client, item: { kind: 'approval', requestId, toolName: 'Write', input: { file_path: '/root/big.txt', content }, status: 'pending' } });
	expect(screen.getByText('280,000 more characters not shown')).toBeTruthy();
	await fireEvent.click(screen.getByRole('button', { name: 'Show the whole input' }));
	expect(screen.getByText('Input').closest('figure')?.querySelector('pre')?.textContent).toBe(content);
});

test('a pending question answers the hub with the option you pick', async () => {
	const { client, transport } = await connectedClient([summary('a1', 'needs_answer')]);
	render(QuestionCard, { client, item: { kind: 'question', requestId, questions: [question], status: 'pending' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Blue' }));
	expect(transport.requests('decide')).toMatchObject([{ requestId: 'r1', decision: { type: 'answer', answers: { 'Which color do you prefer?': 'Blue' } } }]);
});

test('cards that are no longer pending show their outcome and no buttons', async () => {
	const { client } = await connectedClient([summary('a1')]);
	const approval = render(ApprovalCard, { client, item: { kind: 'approval', requestId, toolName: 'Write', input: { file_path: '/root/a.txt' }, status: 'allowed' } });
	expect(screen.getByText('Allowed')).toBeTruthy();
	expect(screen.queryAllByRole('button', { name: /Allow|Deny/ })).toEqual([]);
	approval.unmount();

	const answered = render(QuestionCard, { client, item: { kind: 'question', requestId, questions: [question], status: 'answered', answers: { 'Which color do you prefer?': 'Blue' } } });
	expect(screen.getByText('Answered')).toBeTruthy();
	expect(screen.getByText('Blue')).toBeTruthy();
	expect(screen.queryAllByRole('button')).toEqual([]);
	answered.unmount();

	render(PlanCard, { client, item: { kind: 'plan', requestId, plan: '1. Write c.txt', status: 'withdrawn' } });
	expect(screen.getByText('Withdrawn')).toBeTruthy();
	expect(screen.queryAllByRole('button', { name: /Approve|Reject/ })).toEqual([]);
});

test('a plan up for your comments takes one, keeps the form closed for the next, and starts', async () => {
	const { client, transport } = await connectedClient([summary('a1')]);
	render(PlanCard, { client, item: { kind: 'plan', requestId, plan: '1. Write c.txt', status: 'pending', review: true } });
	await fireEvent.click(screen.getByRole('button', { name: 'Comment' }));
	expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send comment' }).disabled).toBe(true);
	await fireEvent.input(screen.getByLabelText('What should change?'), { target: { value: ' shorter ' } });
	await fireEvent.click(screen.getByRole('button', { name: 'Send comment' }));
	expect(transport.requests('decide')).toMatchObject([{ requestId: 'r1', decision: { type: 'reject_plan', feedback: 'shorter' } }]);
	transport.respond('decide', { outcome: 'rejected' });
	await fireEvent.click(await screen.findByRole('button', { name: 'Comment' }));
	expect(screen.getByLabelText<HTMLTextAreaElement>('What should change?').value).toBe('');
	await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
	await fireEvent.click(screen.getByRole('button', { name: 'Start' }));
	expect(transport.requests('decide').at(-1)).toMatchObject({ requestId: 'r1', decision: { type: 'approve_plan' } });
});

test.each([['approved', 'Started'], ['withdrawn', 'Revised']] as const)('a plan that was up for your comments and is %s says %s', async (status, says) => {
	const { client } = await connectedClient([summary('a1')]);
	render(PlanCard, { client, item: { kind: 'plan', requestId, plan: '1. Write c.txt', status, review: true } });
	expect(screen.getByText(says)).toBeTruthy();
	expect(screen.queryAllByRole('button')).toEqual([]);
});
