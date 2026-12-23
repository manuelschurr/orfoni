<script lang="ts" module>
	interface Modes {
		applicationCursorKeys: boolean;
		ctrl: boolean;
	}

	interface Key {
		label: string;
		name: string;
		sends: (modes: Modes) => string;
	}

	// An arrow sends what xterm sends for it: the application form once a full-screen program has switched the cursor keys mode on, and with Ctrl the modifier form.
	function arrow(final: string): Key['sends'] {
		return ({ applicationCursorKeys, ctrl }) => (ctrl ? `\x1b[1;5${final}` : `\x1b${applicationCursorKeys ? 'O' : '['}${final}`);
	}

	// The keys a phone keyboard lacks. xterm sends the same for Esc and the Tabs with Ctrl as without.
	const keys: Key[] = [
		{ label: 'Esc', name: 'Esc', sends: () => '\x1b' },
		{ label: 'Tab', name: 'Tab', sends: () => '\t' },
		{ label: '⇧Tab', name: 'Shift+Tab', sends: () => '\x1b[Z' },
		{ label: '←', name: 'Left', sends: arrow('D') },
		{ label: '↑', name: 'Up', sends: arrow('A') },
		{ label: '↓', name: 'Down', sends: arrow('B') },
		{ label: '→', name: 'Right', sends: arrow('C') },
	];

	// What xterm sends for Ctrl with a key: a letter or one of @[\]^_ gives its caret code, space gives NUL, and 3 to 8 give ESC to DEL as on a VT220. A capital counts as its letter, since a phone keyboard may capitalize on its own.
	const controls = new Map<string, string>([
		...[...'@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_'].map((char, code): [string, string] => [char, String.fromCharCode(code)]),
		...[...'abcdefghijklmnopqrstuvwxyz'].map((char, index): [string, string] => [char, String.fromCharCode(index + 1)]),
		[' ', '\x00'],
		['3', '\x1b'],
		['4', '\x1c'],
		['5', '\x1d'],
		['6', '\x1e'],
		['7', '\x1f'],
		['8', '\x7f'],
	]);

	// The clipboard keys of Windows Terminal, which xterm would send to the program as control characters: Ctrl+C copies while text is selected and is the interrupt otherwise, Ctrl+Shift+C copies, and Ctrl+V and Ctrl+Shift+V paste.
	export function clipboardKey(event: KeyboardEvent, selected: boolean): 'copy' | 'paste' | null {
		if (event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return null;
		const key = event.key.toLowerCase();
		if (key === 'c' && (event.shiftKey || selected)) return 'copy';
		if (key === 'v') return 'paste';
		return null;
	}

	// What hub/tmux.conf binds to a line up and a line down in what tmux kept of a shell, and to leaving that for the prompt.
	const SCROLL = { up: '\x1b[5;30~', down: '\x1b[6;30~', leave: '\x1b[7;30~' };
	const FONT_SIZE = 14;
	const LINE_HEIGHT = 1.15;
</script>

<script lang="ts">
	import { FitAddon } from '@xterm/addon-fit';
	import { Unicode11Addon } from '@xterm/addon-unicode11';
	import { WebglAddon } from '@xterm/addon-webgl';
	import { Terminal } from '@xterm/xterm';
	import '@xterm/xterm/css/xterm.css';
	import { onMount } from 'svelte';
	import type { TerminalStream, TerminalTransport } from '../transport';

	let {
		transport,
		target,
		label = target,
		touch = false,
	}: { transport: TerminalTransport; target: string; label?: string; touch?: boolean } = $props();
	let container: HTMLDivElement;
	let phase = $state<'opening' | 'open' | 'closed' | 'failed'>('opening');
	let error = $state<string | null>(null);
	// Whether Ctrl from the row of keys applies to the next key.
	let ctrl = $state(false);
	let focusTerminal = () => {};
	let reconnect = () => {};
	let press = (_key: Key) => {};

	onMount(() => {
		const term = new Terminal({
			allowProposedApi: true,
			cursorBlink: true,
			fontFamily: getComputedStyle(container).getPropertyValue('--font-mono') || 'monospace',
			fontSize: FONT_SIZE,
			lineHeight: LINE_HEIGHT,
			scrollback: 5000,
			theme: { background: '#1c1b1a', foreground: '#ece9e1', cursor: '#d97757', selectionBackground: '#5a4a3f' },
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.loadAddon(new Unicode11Addon());
		term.unicode.activeVersion = '11';
		term.open(container);
		try {
			const webgl = new WebglAddon();
			webgl.onContextLoss(() => webgl.dispose());
			term.loadAddon(webgl);
		} catch {
			// Without WebGL the DOM renderer draws the terminal.
		}
		focusTerminal = () => term.focus();
		const copy = () => {
			if (!term.hasSelection()) return;
			void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
			term.clearSelection();
		};
		term.attachCustomKeyEventHandler((event) => {
			const action = clipboardKey(event, term.hasSelection());
			if (action === 'copy') {
				event.preventDefault();
				copy();
			}
			// A paste is left to the browser, which pastes into xterm's text area, and xterm sends that on as a paste, so no permission to read the clipboard is needed.
			return action === null;
		});
		// Claude Code takes the mouse, selects what you drag over, and copies it when you let go, which tmux passes on as OSC 52 and xterm.js would drop. What a program copies goes to the clipboard, and a request to read the clipboard gets nothing, so no program on the server sees what you copied.
		term.parser.registerOscHandler(52, (data) => {
			const payload = data.slice(data.indexOf(';') + 1);
			if (payload === '' || payload === '?') return true;
			try {
				const text = new TextDecoder().decode(Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)));
				void navigator.clipboard.writeText(text).catch(() => {});
			} catch {
				// Not base64, so nothing to copy.
			}
			return true;
		});
		// A right click on selected text copies it, as in Windows Terminal, and otherwise opens the menu it always did.
		const rightClick = (event: MouseEvent) => {
			if (!term.hasSelection()) return;
			event.preventDefault();
			copy();
		};
		container.addEventListener('contextmenu', rightClick);
		// Through xterm's own input, so a key from the row scrolls to the prompt and reaches the stream as a typed one does.
		press = (key) => {
			const sends = key.sends({ applicationCursorKeys: term.modes.applicationCursorKeysMode, ctrl });
			ctrl = false;
			term.input(sends);
		};

		const visible = () => container.offsetWidth > 0 && container.offsetHeight > 0;
		const resizer = new ResizeObserver(() => {
			if (visible()) fit.fit();
		});
		resizer.observe(container);

		let stream: TerminalStream | null = null;
		let disposed = false;
		const encoder = new TextEncoder();
		const input = term.onData((data) => {
			const focusReport = data === '\x1b[I' || data === '\x1b[O';
			// An armed Ctrl takes the next character typed and leaves alone what starts with a control character, such as the focus reports the terminal sends by itself.
			if (ctrl && /^[^\x00-\x1f\x7f]/.test(data)) {
				ctrl = false;
				data = (controls.get(data[0]!) ?? data[0]) + data.slice(1);
			}
			if (scrolledBack && !focusReport) {
				scrolledBack = false;
				data = SCROLL.leave + data;
			}
			stream?.write(encoder.encode(data));
		});
		const lineHeight = () => container.clientHeight / term.rows || FONT_SIZE * LINE_HEIGHT;
		let scrolledBack = false;
		// The part of a line the wheel has turned past the last whole one.
		let turned = 0;
		// A program that takes the mouse, as Claude Code does, gets the wheel and scrolls by itself. For any other, xterm would turn the wheel into arrow keys, because tmux draws on the alternate screen, and what scrolled off is in tmux.
		term.attachCustomWheelEventHandler((event) => {
			if (term.modes.mouseTrackingMode !== 'none') return true;
			event.preventDefault();
			const linesPerStep: Record<number, number> = { [WheelEvent.DOM_DELTA_PIXEL]: 1 / lineHeight(), [WheelEvent.DOM_DELTA_LINE]: 1, [WheelEvent.DOM_DELTA_PAGE]: term.rows };
			turned += event.deltaY * (linesPerStep[event.deltaMode] ?? 1);
			const lines = Math.trunc(turned);
			turned -= lines;
			if (lines === 0) return false;
			if (lines < 0) scrolledBack = true;
			stream?.write(encoder.encode((lines < 0 ? SCROLL.up : SCROLL.down).repeat(Math.abs(lines))));
			return false;
		});
		// xterm scrolls on the wheel alone, so a finger that moves up or down turns the wheel under it by a line for each line it moves.
		let finger: { id: number; y: number } | null = null;
		const fingerDown = (event: PointerEvent) => {
			finger = event.pointerType === 'touch' ? { id: event.pointerId, y: event.clientY } : null;
		};
		const fingerMove = (event: PointerEvent) => {
			if (finger === null || event.pointerId !== finger.id) return;
			const lines = Math.trunc((finger.y - event.clientY) / lineHeight());
			finger.y -= lines * lineHeight();
			const { clientX, clientY } = event;
			for (let line = 0; line < Math.abs(lines); line++) term.element?.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.sign(lines), deltaMode: WheelEvent.DOM_DELTA_LINE, clientX, clientY, bubbles: true, cancelable: true }));
		};
		container.addEventListener('pointerdown', fingerDown);
		container.addEventListener('pointermove', fingerMove);
		const binary = term.onBinary((data) => stream?.write(Uint8Array.from(data, (char) => char.charCodeAt(0))));
		const resize = term.onResize(({ cols, rows }) => stream?.resize(cols, rows));

		function connect(): void {
			phase = 'opening';
			error = null;
			// tmux draws at the attaching client's size, so the size is measured before the stream opens.
			fit.fit();
			transport.open(target, term.cols, term.rows).then(
				(opened) => {
					if (disposed) {
						opened.close();
						return;
					}
					stream = opened;
					phase = 'open';
					opened.onData((data) => term.write(data));
					opened.onExit(() => {
						if (stream === opened) stream = null;
						phase = 'closed';
					});
					// On a touch screen the focus would open the phone's keyboard, which a tap on the terminal opens when wanted.
					if (!touch) term.focus();
				},
				(e: unknown) => {
					phase = 'failed';
					error = e instanceof Error ? e.message : String(e);
				},
			);
		}

		connect();
		reconnect = () => {
			term.reset();
			connect();
		};

		return () => {
			disposed = true;
			container.removeEventListener('contextmenu', rightClick);
			container.removeEventListener('pointerdown', fingerDown);
			container.removeEventListener('pointermove', fingerMove);
			resizer.disconnect();
			input.dispose();
			binary.dispose();
			resize.dispose();
			stream?.close();
			term.dispose();
		};
	});

	export function focus(): void {
		focusTerminal();
	}
</script>

<section class="terminal" class:touch aria-label="Terminal {label}">
	<div class="screen" bind:this={container}></div>
	{#if touch}
		<!-- A key that took the focus from the terminal would close the phone's keyboard and open it again. -->
		<div class="keys" role="group" aria-label="Terminal keys">
			<button aria-pressed={ctrl} onpointerdown={(event) => event.preventDefault()} onclick={() => (ctrl = !ctrl)}>Ctrl</button>
			{#each keys as key (key.name)}
				<button aria-label={key.name} onpointerdown={(event) => event.preventDefault()} onclick={() => press(key)}>{key.label}</button>
			{/each}
		</div>
	{/if}
	{#if phase !== 'open'}
		<div class="overlay" role="status">
			{#if phase === 'opening'}
				<p>Attaching to {target}</p>
			{:else}
				<p>{phase === 'closed' ? 'The terminal closed.' : `The terminal could not open: ${error}`}</p>
				<button class="btn" onclick={() => reconnect()}>Reconnect</button>
			{/if}
		</div>
	{/if}
</section>

<style>
	/* At a fractional pixel ratio xterm rounds its canvas up to whole device pixels, which would widen the panel a little with every fit. */
	.terminal {
		position: relative;
		display: flex;
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 0.5rem 0 0.25rem 0.6rem;
		background: #1c1b1a;
	}

	/* The fit add-on measures this element's height, padding included, so the padding sits on the parent. A finger that moves here scrolls the terminal, which the browser would otherwise take for a scroll of the page. */
	.screen {
		touch-action: none;
		flex: 1;
		min-width: 0;
		min-height: 0;
	}

	/* The keys run the full width of the panel under the terminal, so the inset the panel gives the terminal moves onto the screen. */
	.terminal.touch {
		flex-direction: column;
		padding: 0.5rem 0 0;
	}

	.touch .screen {
		margin: 0 0 0.25rem 0.6rem;
	}

	.keys {
		display: grid;
		flex: none;
		grid-template-columns: repeat(8, minmax(0, 1fr));
		border-top: 1px solid #3e3d39;
		background: #262523;
	}

	.keys button {
		min-height: 2.75rem;
		padding: 0;
		border: 0;
		background: none;
		color: #ece9e1;
		font-size: 0.9375rem;
		touch-action: manipulation;
		user-select: none;
		-webkit-tap-highlight-color: transparent;
	}

	.keys button:active {
		background: rgb(255 255 255 / 0.1);
	}

	.keys [aria-pressed='true'] {
		background: #d97757;
		color: #1f1e1d;
		font-weight: 600;
	}

	.overlay {
		position: absolute;
		inset: auto 0 0 0;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.6rem 1rem;
		background: rgb(28 27 26 / 0.92);
		color: #ece9e1;
		font-size: 0.875rem;
	}

	.overlay p {
		margin: 0;
	}

	.overlay .btn {
		border-color: #55534d;
	}
</style>
