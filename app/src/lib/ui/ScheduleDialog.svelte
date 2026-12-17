<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { scheduleFailure } from '../hub-client.svelte';
	import { fromField, nextSendTime, rememberSendTime, sendTimeProblem, toField } from '../send-time';
	import SendTimeField from './SendTimeField.svelte';

	// Asks when to send a message, and for its text too when it gets one: a message that is scheduled already, with its time, or a new one that the message box does not hold. A message with files can go without text.
	let { message, stopped = false, onsubmit, onclose }: { message?: { text: string; sendAt?: number; files: boolean }; stopped?: boolean; onsubmit: (sendAt: number, text: string) => Promise<void>; onclose: () => void } = $props();
	let dialog: HTMLDialogElement | undefined = $state();
	const id = $props.id();
	const now = Date.now();
	const before = untrack(() => message);
	const changes = before?.sendAt !== undefined;
	let text = $state(before?.text ?? '');
	let time = $state(toField(before?.sendAt !== undefined && before.sendAt > now ? before.sendAt : nextSendTime(now)));
	let saving = $state(false);
	let problem = $state<string | null>(null);

	onMount(() => dialog?.showModal());

	async function submit(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const sendAt = fromField(time);
		problem = before && !before.files && text.trim() === '' ? 'Write the message to send.' : sendTimeProblem(sendAt, Date.now());
		if (problem !== null || sendAt === null) return;
		saving = true;
		try {
			await onsubmit(sendAt, text.trim() === '' ? '' : text);
			rememberSendTime(sendAt);
			dialog?.close();
		} catch (error) {
			problem = scheduleFailure(error);
		} finally {
			saving = false;
		}
	}
</script>

<dialog bind:this={dialog} class="dialog" aria-labelledby="{id}-title" {onclose}>
	<form onsubmit={submit} novalidate>
		<h2 id="{id}-title">{changes ? 'Edit scheduled message' : 'Send later'}</h2>
		{#if before}
			<label class="row">
				<span>Message</span>
				<textarea class="field" rows="5" bind:value={text}></textarea>
			</label>
		{/if}
		<SendTimeField bind:value={time} />
		<span class="hint">{stopped ? 'orfoni starts the stopped session again at that time and sends the message, also while no app is open.' : 'orfoni sends it from the VPS, so no app needs to be open then.'}</span>
		{#if problem}<p class="error" role="alert">{problem}</p>{/if}
		<div class="buttons">
			<button type="button" class="btn" onclick={() => dialog?.close()}>Cancel</button>
			<button type="submit" class="btn btn-primary" disabled={saving}>{changes ? 'Save' : 'Schedule'}</button>
		</div>
	</form>
</dialog>

<style>
	textarea {
		resize: vertical;
		font-weight: 400;
	}
</style>
