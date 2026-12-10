<script lang="ts">
	import type { ChatItem } from '@orfoni/protocol';
	import Markdown from './Markdown.svelte';

	let { item }: { item: Extract<ChatItem, { kind: 'aside' }> } = $props();
</script>

<!-- A side question stays out of the conversation, so it sits in the chat as one quiet card: your question as its heading and Claude's answer under it, rather than as a message from you and a reply. -->
<article class="aside" aria-label="Side question" aria-busy={item.status === 'asking'}>
	<header>
		<span class="tag">/btw</span>
		<p class="question">{item.question}</p>
	</header>
	{#if item.status === 'asking'}
		<p class="waiting">Claude is answering from the conversation so far<span class="caret" aria-hidden="true"></span></p>
	{:else if item.status === 'failed'}
		<p class="failed" role="alert">No answer: {item.text}</p>
	{:else}
		<div class="answer"><Markdown text={item.text} /></div>
	{/if}
</article>

<style>
	.aside {
		padding: 0.75rem 1.1rem 0.85rem;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-card);
		background: var(--surface-sunk);
	}

	header {
		display: flex;
		align-items: baseline;
		gap: 0.6rem;
	}

	.tag {
		flex: none;
		color: var(--accent);
		font-family: var(--font-mono);
		font-size: 0.8125rem;
	}

	.question {
		min-width: 0;
		margin: 0;
		font-weight: 600;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.answer {
		margin-top: 0.5rem;
		font-family: var(--font-reply);
		font-size: 1.0625rem;
		line-height: 1.65;
	}

	.waiting,
	.failed {
		margin: 0.45rem 0 0;
		color: var(--muted);
		font-size: 0.875rem;
	}

	.failed {
		color: var(--danger);
		white-space: pre-wrap;
	}

	.caret {
		display: inline-block;
		width: 0.45em;
		height: 0.9em;
		margin-left: 0.35em;
		vertical-align: -0.1em;
		border-radius: 2px;
		background: var(--accent);
		animation: pulse 1s ease-in-out infinite;
	}

	:global(.narrow) .aside {
		padding: 0.65rem 0.9rem 0.75rem;
	}
</style>
