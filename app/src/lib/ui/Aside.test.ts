import { render, screen } from '@testing-library/svelte';
import { expect, test } from 'vitest';
import Aside from './Aside.svelte';

const asked = { kind: 'aside', id: 'aside-1', question: 'what does the parser return?', text: '', at: 1 } as const;

test('a side question shows while Claude answers it, and then its answer as Markdown under the question', async () => {
	const card = render(Aside, { item: { ...asked, status: 'asking' } });
	const aside = screen.getByRole('article', { name: 'Side question' });
	expect(aside.getAttribute('aria-busy')).toBe('true');
	expect(aside.textContent).toContain('what does the parser return?');
	expect(aside.textContent).toContain('Claude is answering from the conversation so far');
	await card.rerender({ item: { ...asked, status: 'answered', text: 'A **tree** of nodes.' } });
	expect(aside.getAttribute('aria-busy')).toBe('false');
	expect(aside.querySelector('strong')?.textContent).toBe('tree');
	expect(aside.textContent).not.toContain('Claude is answering');
});

test('a side question without an answer says why', () => {
	render(Aside, { item: { ...asked, status: 'failed', text: 'API Error: 529 Overloaded' } });
	expect(screen.getByRole('alert').textContent).toBe('No answer: API Error: 529 Overloaded');
});
