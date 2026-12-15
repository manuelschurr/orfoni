<script lang="ts">
	import type { SessionSummary } from '@orfoni/protocol';
	import { tick } from 'svelte';
	import type { HubClient } from '../hub-client.svelte';

	let { client, session, x, y, onclose }: { client: HubClient; session: SessionSummary; x: number; y: number; onclose: () => void } = $props();
	let menu = $state<HTMLElement>();
	let error = $state<string | null>(null);
	let busy = $state(false);
	// Only a session that is done can be marked unread, since one that works, waits on you or failed shows in the list anyway.
	const done = $derived(session.state === 'idle');
	// Kept inside the window, so a click near its right or bottom edge still shows the whole menu.
	let left = $state(0);
	let top = $state(0);

	$effect(() => {
		if (!menu) return;
		const { width, height } = menu.getBoundingClientRect();
		left = Math.max(0, Math.min(x, window.innerWidth - width));
		top = Math.max(0, Math.min(y, window.innerHeight - height));
		void tick().then(() => menu?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus());
	});

	$effect(() => {
		const outside = (event: Event) => {
			if (!menu?.contains(event.target as Node)) onclose();
		};
		const key = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				onclose();
			}
		};
		document.addEventListener('pointerdown', outside, true);
		document.addEventListener('contextmenu', outside, true);
		document.addEventListener('keydown', key);
		window.addEventListener('blur', onclose);
		window.addEventListener('resize', onclose);
		return () => {
			document.removeEventListener('pointerdown', outside, true);
			document.removeEventListener('contextmenu', outside, true);
			document.removeEventListener('keydown', key);
			window.removeEventListener('blur', onclose);
			window.removeEventListener('resize', onclose);
		};
	});

	async function markUnread(): Promise<void> {
		busy = true;
		error = null;
		try {
			await client.markUnread(session.id);
			onclose();
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}
</script>

<div class="menu" role="menu" aria-label="Session" bind:this={menu} style:left="{left}px" style:top="{top}px">
	<button role="menuitem" disabled={!done || busy} title={done ? 'Shows the session as unread in the list until you open it again.' : 'Only a session that is done can be marked unread.'} onclick={() => void markUnread()}>Mark unread</button>
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</div>

<style>
	.menu {
		position: fixed;
		z-index: 50;
		min-width: 10rem;
		max-width: 18rem;
		padding: 0.25rem;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--surface);
		box-shadow: 0 6px 20px rgb(0 0 0 / 0.16);
	}

	button {
		display: block;
		width: 100%;
		padding: 0.4rem 0.6rem;
		border: 0;
		border-radius: calc(var(--radius-control) - 2px);
		background: none;
		color: var(--text);
		font-size: 0.9rem;
		text-align: left;
		cursor: pointer;
	}

	button:hover:not(:disabled),
	button:focus-visible {
		background: var(--hover);
		outline: none;
	}

	button:disabled {
		color: var(--faint);
		cursor: default;
	}

	.error {
		margin: 0.25rem 0.6rem;
		color: var(--danger);
		font-size: 0.8rem;
	}
</style>
