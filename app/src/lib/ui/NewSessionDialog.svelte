<script lang="ts">
	import type { Effort, PermissionMode, ProjectDir, SessionId } from '@orfoni/protocol';
	import type { HubClient, Result } from '../hub-client.svelte';
	import { lastEffort, rememberStart } from '../last-start';
	import { fromField, nextSendTime, rememberSendTime, sendTimeProblem, toField } from '../send-time';
	import FolderField from './FolderField.svelte';
	import { folderName, titleFrom } from './format';
	import ModelEffortFields from './ModelEffortFields.svelte';
	import PermissionModeField from './PermissionModeField.svelte';
	import SendTimeField from './SendTimeField.svelte';

	let {
		client,
		open = $bindable(false),
		onstarted,
		onearlier,
	}: { client: HubClient; open: boolean; onstarted: (started: Result<'startSession'>) => void; onearlier?: (dir: string) => void } = $props();
	let dialog: HTMLDialogElement | undefined = $state();
	let dirs = $state<ProjectDir[]>([]);
	let folder = $state('');
	let prompt = $state('');
	let later = $state(false);
	let time = $state('');
	let model = $state('');
	let effort = $state<Effort>(lastEffort());
	let permissionMode = $state<PermissionMode>('auto');
	let busy = $state(false);
	let error = $state<string | null>(null);
	const recent = $derived(dirs.filter((dir) => dir.lastActive !== null).slice(0, 5));

	$effect(() => {
		if (!dialog) return;
		if (open && !dialog.open) {
			dialog.showModal();
			error = null;
			client.listProjectDirs().then(
				(result) => (dirs = result),
				(e: Error) => (error = `Listing the project folders failed: ${e.message}`),
			);
		} else if (!open && dialog.open) dialog.close();
	});

	function chosenFolder(): string | null {
		const projectDir = folder.trim().replace(/\/+$/, '');
		if (projectDir.startsWith('/')) return projectDir;
		error = 'Pick a folder from the list or type an absolute path, such as /root/projects/orfoni.';
		return null;
	}

	function showEarlier(): void {
		const projectDir = chosenFolder();
		if (projectDir === null) return;
		open = false;
		onearlier?.(projectDir);
	}

	// A hub from before scheduled messages starts the session and drops the message, so it goes into the message box of the new session.
	function keepForLater(sessionId: SessionId, message: string): void {
		client.drafts.setText(sessionId, message);
		client.problem = 'The hub on the VPS is older than this app and cannot schedule messages, so your first message waits in the message box of the new session. Run hub/scripts/install.sh there to update it.';
	}

	async function start(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const projectDir = chosenFolder();
		if (projectDir === null) return;
		const message = prompt.trim();
		const sendAt = later ? fromField(time) : null;
		error = !later ? null : message === '' ? 'Write the first message, which the session gets at that time.' : sendTimeProblem(sendAt, Date.now());
		if (error !== null) return;
		busy = true;
		try {
			const started = await client.startSession({
				projectDir,
				...(sendAt === null ? { prompt: message || undefined } : { scheduled: { text: message, sendAt } }),
				title: titleFrom(prompt),
				model,
				effort,
				permissionMode,
			});
			rememberStart(model, effort);
			if (sendAt !== null) {
				rememberSendTime(sendAt);
				if (started.session.scheduled.length === 0) keepForLater(started.session.id, message);
			}
			prompt = '';
			later = false;
			open = false;
			onstarted(started);
		} catch (e) {
			error = (e as Error).message;
		} finally {
			busy = false;
		}
	}
</script>

<dialog bind:this={dialog} class="dialog" aria-labelledby="new-session-title" onclose={() => (open = false)}>
	<form onsubmit={start}>
		<h2 id="new-session-title">New session</h2>
		<FolderField {dirs} bind:value={folder} />
		{#if recent.length > 0}
			<div class="recent" role="group" aria-label="Recent folders">
				{#each recent as dir (dir.path)}
					<button type="button" class="btn chip" aria-pressed={folder === dir.path} title={dir.path} onclick={() => (folder = dir.path)}>{folderName(dir.path)}</button>
				{/each}
			</div>
		{/if}
		{#if onearlier}
			<button type="button" class="earlier" onclick={showEarlier}>
				<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8a6 6 0 1 0 6-6 6.5 6.5 0 0 0-4.5 1.8L2 5.3" /><path d="M2 2v3.3h3.3" /><path d="M8 4.7V8l2.7 1.3" /></svg>
				Continue an earlier conversation in this folder
			</button>
		{/if}
		<label class="row">
			<span>First message</span>
			<textarea class="field" rows="4" bind:value={prompt} placeholder="What should Claude do?"></textarea>
		</label>
		<label class="check">
			<input type="checkbox" bind:checked={later} onchange={() => (time = toField(nextSendTime(Date.now())))} aria-describedby={later ? 'new-session-later-hint' : undefined} />
			<span>Send the first message later</span>
		</label>
		{#if later}
			<span id="new-session-later-hint" class="hint">The session starts now and gets the message at that time, also while no app is open.</span>
			<SendTimeField bind:value={time} />
		{/if}
		<ModelEffortFields bind:model bind:effort models={client.models} />
		<PermissionModeField bind:value={permissionMode} />
		{#if error}<p class="error" role="alert">{error}</p>{/if}
		<div class="buttons">
			<button type="button" class="btn" onclick={() => (open = false)}>Cancel</button>
			<button type="submit" class="btn btn-primary" disabled={busy}>{busy ? 'Starting' : 'Start session'}</button>
		</div>
	</form>
</dialog>

<style>
	.row textarea {
		resize: vertical;
		font-weight: 400;
	}

	.recent {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
		margin-top: -0.4rem;
	}

	.chip {
		padding: 0.2rem 0.65rem;
		border-radius: 999px;
		font-size: 0.8125rem;
	}

	.earlier {
		display: inline-flex;
		align-items: center;
		justify-self: start;
		gap: 0.4rem;
		margin-top: -0.4rem;
		padding: 0.15rem 0;
		border: 0;
		background: none;
		color: var(--accent);
		font-size: 0.8125rem;
		font-weight: 500;
		cursor: pointer;
	}

	.earlier:hover {
		text-decoration: underline;
	}

	.earlier svg {
		width: 0.95rem;
		height: 0.95rem;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	:global(.narrow) .earlier {
		min-height: 2.5rem;
	}

	:global(.narrow) .check {
		min-height: 2.5rem;
	}

	.chip[aria-pressed='true'] {
		border-color: var(--accent);
		background: color-mix(in srgb, var(--accent) 14%, transparent);
	}
</style>
