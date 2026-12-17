<script lang="ts">
	let { value = $bindable() }: { value: string } = $props();
	const id = $props.id();
</script>

<div class="row">
	<label for="{id}-time">Send at</label>
	<input id="{id}-time" class="field" type="datetime-local" bind:value />
</div>

<style>
	.field {
		max-width: 16rem;
	}
</style>
