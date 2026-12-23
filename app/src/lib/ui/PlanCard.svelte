<script lang="ts">
	import type { ChatItem, Decision } from '@orfoni/protocol';
	import type { HubClient } from '../hub-client.svelte';
	import Markdown from './Markdown.svelte';

	let { client, item }: { client: HubClient; item: Extract<ChatItem, { kind: 'plan' }> } = $props();
	let rejecting = $state(false);
	let feedback = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);
	// A plan up for comments takes several of them and stays open, where the plan of plan mode takes one answer.
	const words = $derived(
		item.review
			? { approve: 'Start', reject: 'Comment', send: 'Send comment', outcome: { pending: '', approved: 'Started', rejected: 'Rejected', withdrawn: 'Revised' } }
			: { approve: 'Approve plan', reject: 'Reject', send: 'Reject plan', outcome: { pending: '', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' } },
	);

	async function decide(decision: Decision): Promise<void> {
		busy = true;
		error = null;
		try {
			await client.decide(item.requestId, decision);
			rejecting = false;
			feedback = '';
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}
</script>

<article class="request" data-pending={item.status === 'pending'} aria-label="Plan from Claude">
	<p class="request-head">
		<span>Claude's plan</span>
		{#if item.status !== 'pending'}<span class="outcome" data-outcome={item.status}>{words.outcome[item.status]}</span>{/if}
	</p>
	<div class="plan"><Markdown text={item.plan} /></div>
	{#if item.status === 'pending' && rejecting}
		<label class="feedback">
			<span>What should change?</span>
			<textarea class="field" rows="3" bind:value={feedback}></textarea>
		</label>
		<div class="request-actions">
			<button class="btn {item.review ? 'btn-primary' : 'btn-danger'}" disabled={busy || (item.review && feedback.trim() === '')} onclick={() => decide({ type: 'reject_plan', feedback: feedback.trim() || undefined })}>{words.send}</button>
			<button class="btn btn-quiet" disabled={busy} onclick={() => (rejecting = false)}>Cancel</button>
		</div>
	{:else if item.status === 'pending'}
		<div class="request-actions">
			<button class="btn btn-primary" disabled={busy} onclick={() => decide({ type: 'approve_plan' })}>{words.approve}</button>
			<button class="btn" disabled={busy} onclick={() => (rejecting = true)}>{words.reject}</button>
		</div>
	{/if}
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</article>

<style>
	.plan {
		position: relative;
		max-height: 36rem;
		overflow: auto;
		padding: 0.8rem 1rem;
		border-radius: var(--radius-control);
		background: var(--surface-sunk);
		font-family: var(--font-reply);
		font-size: 1rem;
		line-height: 1.6;
	}

	.feedback {
		display: grid;
		gap: 0.35rem;
		font-size: 0.875rem;
	}
</style>
