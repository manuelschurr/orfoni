<script lang="ts">
	import type { ScheduledMessage, SessionSummary } from '@orfoni/protocol';
	import { scheduleFailure, type HubClient } from '../hub-client.svelte';
	import { scheduledFiles, scheduledNote } from './format';
	import ScheduleDialog from './ScheduleDialog.svelte';

	let { client, session }: { client: HubClient; session: SessionSummary } = $props();
	let now = $state(Date.now());
	let editing = $state.raw<ScheduledMessage | null>(null);
	let busy = $state<ScheduledMessage['id'] | null>(null);
	let failure = $state<{ id: ScheduledMessage['id']; reason: string } | null>(null);

	// Says Sending on the second the time comes, and at once when a change from the hub brings it.
	$effect(() => {
		if (session.scheduled.length === 0) return;
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});

	async function act(message: ScheduledMessage, work: () => Promise<void>): Promise<void> {
		busy = message.id;
		failure = null;
		try {
			await work();
		} catch (error) {
			failure = { id: message.id, reason: scheduleFailure(error) };
		} finally {
			busy = null;
		}
	}
</script>

{#if session.scheduled.length > 0}
	<!-- The list scrolls once it is taller than its share of the window, and a scrolling region needs focus so the keyboard can scroll it. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<section class="scheduled" aria-label="Scheduled messages" tabindex="0">
		<ul>
			{#each session.scheduled as message (message.id)}
				{@const files = scheduledFiles(message)}
				<li class:failed={message.problem !== null}>
					<div class="message">
						<p class="when">{scheduledNote(message, session.state, now)}</p>
						{#if message.text}<p class="text" title={message.text}>{message.text}</p>{/if}
						{#if files}<p class="files">{files}</p>{/if}
						{#if failure?.id === message.id}<p class="error" role="alert">{failure.reason}</p>{/if}
					</div>
					<div class="actions">
						<!-- One whose time has come is on its way, or waits for your answer, which sending it now would not change. -->
						{#if message.problem !== null || message.sendAt > now}
							<button class="btn" disabled={busy === message.id} onclick={() => act(message, () => client.changeScheduled(session.id, message.id, { sendAt: 0 }))}>Send now</button>
						{/if}
						<button class="btn" disabled={busy === message.id} onclick={() => (editing = message)}>Edit</button>
						<button class="btn btn-danger" disabled={busy === message.id} onclick={() => act(message, () => client.cancelScheduled(session.id, message.id))}>Delete</button>
					</div>
				</li>
			{/each}
		</ul>
	</section>
{/if}
{#if editing}
	{@const { id, text, sendAt, images, documents } = editing}
	<ScheduleDialog message={{ text, sendAt, files: images + documents.length > 0 }} onsubmit={(at, changed) => client.changeScheduled(session.id, id, { text: changed, sendAt: at })} onclose={() => (editing = null)} />
{/if}

<style>
	.scheduled {
		position: relative;
		flex: none;
		width: 100%;
		max-width: var(--chat-width);
		max-height: 35vh;
		margin: 0 auto;
		padding: 0 1.5rem 0.6rem;
		overflow-y: auto;
	}

	ul {
		display: grid;
		gap: 0.4rem;
		margin: 0;
		padding: 0;
		list-style: none;
	}

	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 1rem;
		padding: 0.55rem 0.6rem 0.55rem 0.9rem;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-card);
		background: var(--surface);
	}

	.message {
		flex: 1 1 16rem;
		min-width: 0;
	}

	.message p {
		margin: 0;
	}

	.when,
	.files {
		color: var(--muted);
		font-size: 0.8125rem;
		font-variant-numeric: tabular-nums;
		overflow-wrap: anywhere;
	}

	.failed .when {
		color: var(--danger);
	}

	.text {
		display: -webkit-box;
		overflow: hidden;
		font-size: 0.9375rem;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}

	.actions {
		display: flex;
		flex: none;
		gap: 0.4rem;
	}

	.actions .btn {
		padding: 0.25rem 0.65rem;
		font-size: 0.8125rem;
	}

	:global(.narrow) .scheduled {
		padding: 0 0.5rem 0.4rem;
	}
</style>
