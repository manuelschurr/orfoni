<script lang="ts">
	import { Effort, type ClaudeModel } from '@orfoni/protocol';
	import { effortLabel, modelRows } from './format';

	let { model = $bindable(), effort = $bindable(), models }: { model: string; effort: Effort | ''; models: readonly ClaudeModel[] | null } = $props();
	const rows = $derived(modelRows(models));
	const main = $derived(rows.filter((row) => !row.more));
	const more = $derived(rows.filter((row) => row.more));
</script>

<div class="pair">
	<label class="row">
		<span>Model</span>
		<select class="field" bind:value={model}>
			<option value="">Claude Code's default</option>
			{#each main as row (row.value)}<option value={row.value}>{row.name}</option>{/each}
			{#if more.length > 0}
				<optgroup label="More models">
					{#each more as row (row.value)}<option value={row.value}>{row.name}</option>{/each}
				</optgroup>
			{/if}
		</select>
	</label>
	<label class="row">
		<span>Effort</span>
		<select class="field" bind:value={effort}>
			<option value="">Claude Code's default</option>
			{#each Effort.options as level (level)}<option value={level}>{effortLabel[level]}</option>{/each}
		</select>
	</label>
</div>

<style>
	.pair {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 0.8rem;
	}

	:global(.narrow) .pair {
		grid-template-columns: minmax(0, 1fr);
	}
</style>
