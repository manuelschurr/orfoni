<script lang="ts">
	import type { Update } from '../updates';

	// The app looks when it starts and each time hints counts up, as it does when the app connects to the hub and when the hub says a release is out.
	let { find, hints = 0 }: { find: () => Promise<Update | null>; hints?: number } = $props();
	let update = $state<Update | null>(null);
	let step = $state<{ kind: 'offered' } | { kind: 'installing' } | { kind: 'failed'; reason: string }>({ kind: 'offered' });

	$effect(() => {
		void hints;
		void find().then((found) => {
			if (found && step.kind !== 'installing') update = found;
		});
	});

	// A successful install never returns here: on Windows the installer closes orfoni and starts the new version, and on Linux orfoni starts itself again once the package is in.
	async function install(): Promise<void> {
		if (!update) return;
		step = { kind: 'installing' };
		try {
			await update.install();
		} catch (error) {
			step = { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
		}
	}
</script>

{#if update}
	<button
		class="update"
		disabled={step.kind === 'installing'}
		title={step.kind === 'failed' ? step.reason : `Downloads orfoni ${update.version}, installs it and starts it again`}
		onclick={install}
	>
		{#if step.kind === 'installing'}Updating to {update.version}{:else if step.kind === 'failed'}Update to {update.version} failed, try again{:else}Update to {update.version}{/if}
	</button>
{/if}

<style>
	.update {
		display: block;
		width: calc(100% - 1.6rem);
		margin: 0 0.8rem 0.5rem;
		padding: 0.45rem 0.7rem;
		border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
		border-radius: var(--radius-control);
		background: color-mix(in srgb, var(--accent) 10%, transparent);
		color: var(--text);
		font: inherit;
		font-size: 0.82rem;
		font-weight: 550;
		text-align: left;
		cursor: pointer;
	}

	.update:hover:not(:disabled) {
		background: color-mix(in srgb, var(--accent) 18%, transparent);
	}

	.update:disabled {
		color: var(--muted);
		cursor: progress;
	}
</style>
