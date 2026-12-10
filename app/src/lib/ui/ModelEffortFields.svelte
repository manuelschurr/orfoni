<script lang="ts">
	import { Effort, type ClaudeModel } from '@orfoni/protocol';
	import { lastModel } from '../last-model';
	import { effortLabel, modelRows } from './format';

	let { model = $bindable(), effort = $bindable(), models }: { model: string; effort: Effort | ''; models: readonly ClaudeModel[] | null } = $props();
	const rows = $derived(modelRows(models));
	const main = $derived(rows.filter((row) => !row.more));
	const more = $derived(rows.filter((row) => row.more));
	let picked = false;

	// Until you pick one, the select shows the model you last started a session with on this device, while Claude Code still offers it, or else the first one Claude Code lists. A session always starts on a model you can see.
	$effect.pre(() => {
		if (picked && rows.some((row) => row.value === model)) return;
		const remembered = lastModel();
		model = (rows.find((row) => row.value === remembered) ?? rows[0])?.value ?? '';
	});
</script>

<div class="pair">
	<label class="row">
		<span>Model</span>
		<select class="field" bind:value={model} onchange={() => (picked = true)}>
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
