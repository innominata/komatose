<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { renderSafeMarkdown } from '$lib/safeMarkdown';

	type Model = { id: string; name: string; group: string; paid: boolean; vision: boolean };
	type Conversation = { id: string; title: string; modelId: string; system: string; updatedAt: number };
	type Image = { id: string; mime: string };
	type Message = {
		id: number; role: 'user' | 'assistant'; content: string; reasoning: string;
		images: Image[]; modelId: string; error: string; stats: string;
		/** Not yet saved: shown while a reply streams. */
		pending?: boolean;
	};

	let { data } = $props();

	let models = $state<Model[]>([]);
	let conversations = $state<Conversation[]>([]);
	let activeId = $state<string | null>(null);
	let messages = $state<Message[]>([]);
	let modelId = $state('');
	let system = $state('');
	let showSystem = $state(false);
	let draft = $state('');
	let attachments = $state<{ url: string; name: string }[]>([]);
	let busy = $state(false);
	let observedReplyId = $state('');
	let observationVersion = 0;
	const externalBusy = $derived(!!observedReplyId);
	let error = $state('');
	let loadingModels = $state(true);
	let sidebarOpen = $state(true);
	let dragging = $state(false);
	let editing = $state<number | null>(null);
	let editText = $state('');
	let abort: AbortController | null = null;
	let scroller: HTMLDivElement | undefined = $state();
	let input: HTMLTextAreaElement | undefined = $state();
	let fileInput: HTMLInputElement | undefined = $state();
	let stickToBottom = true;

	const model = $derived(models.find((m) => m.id === modelId));
	const groups = $derived(
		[...new Set(models.map((m) => m.group))].map((group) => ({ group, items: models.filter((m) => m.group === group) }))
	);
	const canSend = $derived(!busy && !externalBusy && !!model && (draft.trim().length > 0 || attachments.length > 0));

	async function api(path: string, init?: RequestInit) {
		const res = await fetch(path, init);
		const body = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
		return body;
	}

	onMount(() => {
		const saved = localStorage.getItem('chat:model') || '';
		sidebarOpen = window.innerWidth > 800;
		(async () => {
			try {
				models = (await api('/api/chat/models')).models;
				modelId = models.some((m) => m.id === saved) ? saved : '';
				conversations = (await api('/api/chat/conversations')).conversations;
				if (!modelId && models.length) modelId = models[0].id;
				const requested = new URL(window.location.href).searchParams.get('conversation');
				if (requested) await openChat(requested);
			} catch (e) {
				error = (e as Error).message;
			} finally {
				loadingModels = false;
			}
		})();
		input?.focus();
	});

	$effect(() => {
		if (modelId) localStorage.setItem('chat:model', modelId);
		// A model that cannot see images drops any pasted ones.
		if (model && !model.vision && attachments.length) attachments = [];
	});

	type ChatSnapshot = {
		messages: Message[];
		liveReply?: { id: string; modelId: string; content: string; reasoning: string; stats: string };
	};
	function applySnapshot(body: ChatSnapshot) {
		messages = body.messages;
		observedReplyId = body.liveReply?.id || '';
		if (body.liveReply) messages.push({ ...body.liveReply, id: -2, role: 'assistant', images: [], error: '', pending: true });
		scrollDown();
	}
	$effect(() => {
		const id = activeId;
		if (!id) return;
		const events = new EventSource(`/api/chat/conversations/${id}/events`);
		events.onmessage = message => {
			if (activeId !== id) return;
			observationVersion++;
			// The initiating tab already consumes its POST stream; other tabs observe here.
			if (busy) return;
			let event: any;
			try { event = JSON.parse(message.data); } catch { return; }
			if (event.type === 'snapshot') {
				if (!event.conversation) { events.close(); observedReplyId = ''; return; }
				applySnapshot(event);
				const c = conversations.find(c => c.id === id);
				if (c) { c.title = event.conversation.title; c.updatedAt = event.conversation.updatedAt; }
			} else if (event.type === 'chunk' && event.replyId === observedReplyId) {
				const reply = messages.find(m => m.id === -2);
				if (!reply) return;
				if (event.event.type === 'delta') reply.content += event.event.text;
				else if (event.event.type === 'reasoning') reply.reasoning += event.event.text;
				else if (event.event.type === 'stats') reply.stats = event.event.text;
				scrollDown();
			}
		};
		return () => events.close();
	});

	function scrollDown(force = false) {
		tick().then(() => {
			if (scroller && (force || stickToBottom)) scroller.scrollTop = scroller.scrollHeight;
		});
	}

	function onScroll() {
		if (!scroller) return;
		stickToBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
	}

	function newChat() {
		if (busy) return;
		activeId = null;
		observedReplyId = '';
		messages = [];
		system = '';
		error = '';
		draft = '';
		attachments = [];
		input?.focus();
	}

	let openChatSeq = 0;
	$effect(() => () => {
		abort?.abort();
	});

	async function openChat(id: string) {
		if (busy || id === activeId) return;
		const seq = ++openChatSeq;
		try {
			const body = await api(`/api/chat/conversations/${id}`);
			if (seq !== openChatSeq || busy) return;
			activeId = id;
			applySnapshot(body);
			system = body.conversation.system;
			if (models.some((m) => m.id === body.conversation.modelId)) modelId = body.conversation.modelId;
			error = '';
			editing = null;
			stickToBottom = true;
			scrollDown(true);
		} catch (e) {
			if (seq === openChatSeq) error = (e as Error).message;
		}
	}

	async function removeChat(id: string) {
		if (!confirm('Delete this conversation?')) return;
		try {
			await api(`/api/chat/conversations/${id}`, { method: 'DELETE' });
			conversations = conversations.filter((c) => c.id !== id);
			if (activeId === id) newChat();
		} catch (e) {
			error = (e as Error).message;
		}
	}

	async function renameChat(c: Conversation) {
		const title = prompt('Rename conversation', c.title);
		if (!title?.trim()) return;
		try {
			await api(`/api/chat/conversations/${c.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
			c.title = title.trim();
		} catch (e) {
			error = (e as Error).message;
		}
	}

	async function saveSystem() {
		if (activeId)
			await api(`/api/chat/conversations/${activeId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ system }) }).catch((e) => (error = e.message));
	}

	/** Shrink big pictures before they go up; phones and screenshots are far larger than a model reads. */
	async function toDataUrl(file: File): Promise<string> {
		const raw = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result));
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(file);
		});
		if (file.size < 3 * 1024 * 1024 || file.type === 'image/gif') return raw;
		const bitmap = await createImageBitmap(file).catch(() => null);
		if (!bitmap) return raw;
		try {
			const scale = Math.min(1, 2400 / Math.max(bitmap.width, bitmap.height));
			const canvas = document.createElement('canvas');
			canvas.width = Math.round(bitmap.width * scale);
			canvas.height = Math.round(bitmap.height * scale);
			canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			return canvas.toDataURL('image/jpeg', 0.9);
		} finally {
			bitmap.close();
		}
	}

	async function attach(files: Iterable<File>) {
		const list = [...files].filter((f) => /^image\/(png|jpeg|webp|gif)$/.test(f.type));
		if (!list.length) return;
		if (!model?.vision) {
			error = `${model?.name ?? 'This model'} cannot see images. Pick a model marked with the eye icon.`;
			return;
		}
		error = '';
		for (const file of list) {
			if (attachments.length >= 6) { error = 'At most 6 images per message.'; break; }
			try {
				attachments = [...attachments, { url: await toDataUrl(file), name: file.name || 'pasted image' }];
			} catch (e) {
				error = e instanceof Error ? e.message : 'Could not read attached image.';
			}
		}
	}

	function onPaste(e: ClipboardEvent) {
		const files = [...(e.clipboardData?.files ?? [])];
		if (files.some((f) => f.type.startsWith('image/'))) {
			e.preventDefault();
			attach(files);
		}
	}

	function onDrop(e: DragEvent) {
		e.preventDefault();
		dragging = false;
		attach(e.dataTransfer?.files ?? []);
	}

	function resize() {
		if (!input) return;
		input.style.height = 'auto';
		input.style.height = Math.min(input.scrollHeight, 240) + 'px';
	}

	/** Send, or answer again: `fromMessageId` first drops that message and all after it. */
	async function run(opts: { content?: string; images?: string[]; fromMessageId?: number }) {
		if (busy || externalBusy || !model) return;
		busy = true;
		error = '';
		stickToBottom = true;
		try {
			if (!activeId) {
				const made = await api('/api/chat/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelId }) });
				activeId = made.conversation.id;
				if (system.trim()) await saveSystem();
				conversations = [made.conversation, ...conversations];
			}
			if (opts.fromMessageId != null) {
				const at = messages.findIndex((m) => m.id === opts.fromMessageId);
				if (at >= 0) messages = messages.slice(0, at);
			}
			if (opts.content || opts.images?.length)
				messages.push({ id: -1, role: 'user', content: opts.content ?? '', reasoning: '', images: [], modelId, error: '', stats: '', pending: true });
			const reply: Message = $state({ id: -2, role: 'assistant', content: '', reasoning: '', images: [], modelId, error: '', stats: '', pending: true });
			messages.push(reply);
			scrollDown(true);
			abort = new AbortController();
			const res = await fetch(`/api/chat/conversations/${activeId}/messages`, {
				method: 'POST', signal: abort.signal, headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ modelId, content: opts.content, images: opts.images, fromMessageId: opts.fromMessageId })
			});
			if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error || `Request failed (${res.status})`);
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let nl: number;
				while ((nl = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (!line) continue;
					const event = JSON.parse(line);
					if (event.type === 'delta') reply.content += event.text;
					else if (event.type === 'reasoning') reply.reasoning += event.text;
					else if (event.type === 'stats') reply.stats = event.text;
					else if (event.type === 'start') {
						const user = messages.findLast((m) => m.id === -1);
						if (user) user.id = event.userMessageId;
						const c = conversations.find((x) => x.id === activeId);
						if (c && event.title) c.title = event.title;
					} else if (event.type === 'done') reply.id = event.messageId;
					else if (event.type === 'error') { reply.id = event.messageId; reply.error = event.error; }
					scrollDown();
				}
			}
			reply.pending = false;
		} catch (e) {
			if ((e as Error).name !== 'AbortError') error = (e as Error).message;
		} finally {
			busy = false;
			abort = null;
			// Reload so ids, attached images and stored text match what was saved.
			if (activeId) {
				const id = activeId;
				const version = observationVersion;
				api(`/api/chat/conversations/${id}`).then((body) => {
					if (activeId === id && !busy && observationVersion === version) applySnapshot(body);
				}).catch(() => {});
				api('/api/chat/conversations').then((b) => (conversations = b.conversations)).catch(() => {});
			}
			input?.focus();
		}
	}

	function send() {
		if (!canSend) return;
		const content = draft.trim();
		const images = attachments.map((a) => a.url);
		draft = '';
		attachments = [];
		tick().then(resize);
		run({ content, images });
	}

	function stop() {
		abort?.abort();
	}

	function regenerate(m: Message) {
		const at = messages.findIndex((x) => x.id === m.id);
		if (at > 0) run({ fromMessageId: m.id });
	}

	function startEdit(m: Message) {
		editing = m.id;
		editText = m.content;
	}

	function saveEdit(m: Message) {
		const content = editText.trim();
		editing = null;
		if (content) run({ content, fromMessageId: m.id });
	}

	function onKey(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			send();
		}
	}

	async function copy(text: string) {
		await navigator.clipboard?.writeText(text).catch(() => {});
	}

	/** Copy buttons on code blocks, wired by delegation since the HTML is rendered markdown. */
	function onBodyClick(e: MouseEvent) {
		const pre = (e.target as HTMLElement).closest('pre');
		if (pre && (e.target as HTMLElement).closest('.copy-code')) copy(pre.querySelector('code')?.textContent ?? pre.textContent ?? '');
	}

	function codeBlocks(html: string) {
		return html.replace(/<pre>/g, '<pre><button type="button" class="copy-code" title="Copy code">Copy</button>');
	}
</script>

<svelte:head><title>Chat</title></svelte:head>

<div class="chat" class:dragging ondragover={(e) => { e.preventDefault(); dragging = true; }} ondragleave={(e) => { if (e.currentTarget === e.target) dragging = false; }} ondrop={onDrop} role="presentation">
	<aside class="side" class:open={sidebarOpen}>
		<button class="btn-hud new" type="button" onclick={newChat} disabled={busy}><i class="bi bi-plus-lg"></i> New chat</button>
		<div class="convs">
			{#each conversations as c (c.id)}
				<div class="conv" class:active={c.id === activeId}>
					<button type="button" class="conv-open" onclick={() => openChat(c.id)} title={c.title}>{c.title || 'New chat'}</button>
					<button type="button" class="icon" title="Rename" onclick={() => renameChat(c)}><i class="bi bi-pencil"></i></button>
					<button type="button" class="icon" title="Delete" onclick={() => removeChat(c.id)}><i class="bi bi-trash"></i></button>
				</div>
			{:else}
				<p class="empty-hint">No conversations yet.</p>
			{/each}
		</div>
	</aside>

	<section class="main">
		<header class="bar">
			<button type="button" class="icon" title="Conversations" onclick={() => (sidebarOpen = !sidebarOpen)}><i class="bi bi-layout-sidebar"></i></button>
			<select class="model-select" bind:value={modelId} disabled={busy || externalBusy || !models.length} aria-label="Model">
				{#if !models.length}<option value="">{loadingModels ? 'Loading models…' : 'No models available'}</option>{/if}
				{#each groups as g (g.group)}
					<optgroup label={g.group}>
						{#each g.items as m (m.id)}
							<option value={m.id}>{m.name}{m.paid ? ' · paid' : ''}{m.vision ? ' · 👁' : ''}</option>
						{/each}
					</optgroup>
				{/each}
			</select>
			{#if model?.paid}<span class="tag paid" title="This model costs money per use">paid</span>{/if}
			{#if model?.vision}<span class="tag" title="Can see images"><i class="bi bi-eye"></i> vision</span>{/if}
			<button type="button" class="icon sys-toggle" class:on={showSystem || !!system.trim()} title="System prompt" onclick={() => (showSystem = !showSystem)}><i class="bi bi-gear"></i></button>
		</header>
		{#if showSystem}
			<div class="system">
				<label for="sys">System prompt <span class="muted">(applies to this conversation)</span></label>
				<textarea id="sys" rows="3" disabled={busy || externalBusy} bind:value={system} onblur={saveSystem} placeholder="e.g. You are a concise Japanese tutor."></textarea>
			</div>
		{/if}

		<div class="scroll" bind:this={scroller} onscroll={onScroll} onclick={onBodyClick} role="presentation">
			{#if !messages.length}
				<div class="welcome">
					<h2>{model ? model.name : 'Chat'}</h2>
					<p class="muted">
						{#if loadingModels}Loading…
						{:else if !models.length}No models have a passing conversation check yet. Run the tests in Models first.
						{:else}Ask anything.{model?.vision ? ' Paste, drop or attach images.' : ''}{/if}
					</p>
				</div>
			{/if}
			<div class="thread">
				{#each messages as m, i (m.id === -1 || m.id === -2 ? `p${m.role}${i}` : m.id)}
					<article class="msg {m.role}">
						{#if m.role === 'user'}
							{#if editing === m.id}
								<textarea class="edit" bind:value={editText} rows="3"></textarea>
								<div class="actions show">
									<button class="btn-hud-ghost" type="button" onclick={() => (editing = null)}>Cancel</button>
									<button class="btn-hud" type="button" onclick={() => saveEdit(m)}>Send</button>
								</div>
							{:else}
								<div class="bubble">
									{#if m.images.length}
										<div class="pics">{#each m.images as img (img.id)}<a href={`/api/chat/images/${img.id}`} target="_blank" rel="noreferrer"><img src={`/api/chat/images/${img.id}`} alt="Attached" /></a>{/each}</div>
									{/if}
									{#if m.content}<div class="plain">{m.content}</div>{/if}
								</div>
								{#if !busy && !externalBusy && m.id > 0}
									<div class="actions">
										<button class="icon" type="button" title="Edit and resend" onclick={() => startEdit(m)}><i class="bi bi-pencil"></i></button>
										<button class="icon" type="button" title="Copy" onclick={() => copy(m.content)}><i class="bi bi-clipboard"></i></button>
									</div>
								{/if}
							{/if}
						{:else}
							<div class="who">{models.find((x) => x.id === m.modelId)?.name || m.modelId || 'Assistant'}</div>
							{#if m.reasoning}
								<details class="think" open={m.pending && !m.content}>
									<summary>{m.pending && !m.content ? 'Thinking…' : 'Thought process'}</summary>
									<div class="plain">{m.reasoning}</div>
								</details>
							{/if}
							{#if m.content}
								<div class="md">{@html codeBlocks(renderSafeMarkdown(m.content, { breaks: true }))}</div>
							{:else if m.pending && !m.reasoning}
								<div class="dots"><span></span><span></span><span></span></div>
							{/if}
							{#if m.error}<div class="msg-error"><i class="bi bi-exclamation-triangle"></i> {m.error}</div>{/if}
							{#if !m.pending}
								<div class="actions show">
									<button class="icon" type="button" title="Copy" onclick={() => copy(m.content)}><i class="bi bi-clipboard"></i></button>
									{#if !busy && !externalBusy}<button class="icon" type="button" title="Regenerate" onclick={() => regenerate(m)}><i class="bi bi-arrow-repeat"></i></button>{/if}
									{#if m.stats}<span class="stats">{m.stats}</span>{/if}
								</div>
							{/if}
						{/if}
					</article>
				{/each}
			</div>
		</div>

		<footer class="composer">
			{#if error}<div class="msg-error top"><i class="bi bi-exclamation-triangle"></i> {error}<button type="button" class="icon" onclick={() => (error = '')}>×</button></div>{/if}
			<div class="box">
				{#if attachments.length}
					<div class="chips">
						{#each attachments as a, i (i)}
							<div class="chip"><img src={a.url} alt={a.name} /><button type="button" title="Remove" onclick={() => (attachments = attachments.filter((_, j) => j !== i))}>×</button></div>
						{/each}
					</div>
				{/if}
				<div class="line">
					<button type="button" class="icon" title={model?.vision ? 'Attach images' : 'This model cannot see images'} disabled={!model?.vision || busy} onclick={() => fileInput?.click()}><i class="bi bi-paperclip"></i></button>
					<input bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onchange={(e) => { attach(e.currentTarget.files ?? []); e.currentTarget.value = ''; }} />
					<textarea bind:this={input} bind:value={draft} rows="1" placeholder={model ? `Message ${model.name}` : 'No model selected'} onkeydown={onKey} oninput={resize} onpaste={onPaste} disabled={!model}></textarea>
					{#if busy}
						<button type="button" class="send stop" title="Stop" onclick={stop}><i class="bi bi-stop-fill"></i></button>
					{:else}
						<button type="button" class="send" title="Send (Enter)" disabled={!canSend} onclick={send}><i class="bi bi-arrow-up"></i></button>
					{/if}
				</div>
			</div>
			<p class="foot muted">Enter to send · Shift+Enter for a new line{data.isAdmin ? '' : ' · paid models are admin-only'}</p>
		</footer>
		{#if dragging}<div class="drop">Drop images to attach</div>{/if}
	</section>
</div>

<style>
	.chat { position: relative; display: flex; flex: 1; min-height: 0; height: 100%; width: 100%; color: var(--hud-text); }
	.muted { color: var(--hud-muted); }
	.side { display: none; width: 260px; flex-shrink: 0; flex-direction: column; gap: 0.6rem; padding: 0.75rem; border-right: 1px solid var(--hud-line); background: var(--hud-bg-2); min-height: 0; }
	.side.open { display: flex; }
	.new { width: 100%; }
	.convs { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
	.conv { display: flex; align-items: center; border-radius: 8px; }
	.conv:hover, .conv.active { background: var(--hud-teal-dim); }
	.conv-open { flex: 1; min-width: 0; text-align: left; background: none; border: 0; color: inherit; padding: 0.45rem 0.55rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.88rem; }
	.conv .icon { opacity: 0; }
	.conv:hover .icon, .conv.active .icon { opacity: 1; }
	.empty-hint { color: var(--hud-muted); font-size: 0.85rem; padding: 0.5rem; }
	.icon { background: none; border: 0; color: var(--hud-muted); padding: 0.3rem 0.45rem; border-radius: 6px; line-height: 1; }
	.icon:hover:not(:disabled) { color: var(--hud-text); background: var(--hud-hover); }
	.icon:disabled { opacity: 0.35; }
	.main { position: relative; flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
	.bar { display: flex; align-items: center; gap: 0.6rem; padding: 0.55rem 0.9rem; border-bottom: 1px solid var(--hud-line); }
	.model-select { max-width: min(420px, 55vw); background: var(--hud-input-bg); color: var(--hud-text); border: 1px solid var(--hud-line); border-radius: 8px; padding: 0.35rem 0.5rem; }
	.tag { font-size: 0.72rem; border: 1px solid var(--hud-line); border-radius: 999px; padding: 0.1rem 0.5rem; color: var(--hud-muted); }
	.tag.paid { color: #b45309; border-color: #b45309; }
	.sys-toggle { margin-left: auto; }
	.sys-toggle.on { color: var(--hud-teal-ink); }
	.system { padding: 0.6rem 0.9rem; border-bottom: 1px solid var(--hud-line); display: grid; gap: 0.3rem; font-size: 0.85rem; }
	.system textarea, .edit { width: 100%; resize: vertical; background: var(--hud-input-bg); color: var(--hud-text); border: 1px solid var(--hud-line); border-radius: 8px; padding: 0.5rem; font: inherit; }
	.scroll { flex: 1; overflow-y: auto; min-height: 0; padding: 1rem 0.9rem 0.5rem; }
	.welcome { text-align: center; margin-top: 18vh; }
	.welcome h2 { font-size: 1.5rem; font-weight: 600; }
	.thread { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 1.1rem; }
	.msg { position: relative; display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; }
	.msg.user { align-items: flex-end; }
	.bubble { max-width: 85%; background: var(--hud-teal-dim); border: 1px solid var(--hud-line); border-radius: 16px 16px 4px 16px; padding: 0.55rem 0.8rem; }
	.plain { white-space: pre-wrap; overflow-wrap: anywhere; }
	.pics { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 0.4rem; }
	.pics img { max-height: 220px; max-width: 100%; border-radius: 10px; display: block; }
	.who { font-size: 0.75rem; color: var(--hud-muted); }
	.think { border-left: 2px solid var(--hud-line); padding-left: 0.7rem; color: var(--hud-muted); font-size: 0.88rem; }
	.think summary { cursor: pointer; user-select: none; }
	.md { overflow-wrap: anywhere; line-height: 1.6; }
	.md :global(p) { margin: 0 0 0.7rem; }
	.md :global(ul), .md :global(ol) { padding-left: 1.4rem; margin: 0 0 0.7rem; }
	.md :global(pre) { position: relative; background: var(--hud-canvas); border: 1px solid var(--hud-line); border-radius: 8px; padding: 0.7rem; overflow-x: auto; margin: 0 0 0.8rem; }
	.md :global(code) { font-size: 0.85em; }
	.md :global(:not(pre) > code) { background: var(--hud-canvas); padding: 0.1rem 0.3rem; border-radius: 4px; }
	.md :global(table) { border-collapse: collapse; margin: 0 0 0.8rem; display: block; overflow-x: auto; }
	.md :global(th), .md :global(td) { border: 1px solid var(--hud-line); padding: 0.3rem 0.6rem; }
	.md :global(blockquote) { border-left: 3px solid var(--hud-line); margin: 0 0 0.7rem; padding-left: 0.8rem; color: var(--hud-muted); }
	.md :global(a) { color: var(--hud-teal-ink); }
	.md :global(.copy-code) { position: absolute; top: 4px; right: 4px; font-size: 0.7rem; background: var(--hud-panel); color: var(--hud-muted); border: 1px solid var(--hud-line); border-radius: 6px; padding: 0.1rem 0.45rem; opacity: 0; }
	.md :global(pre:hover .copy-code) { opacity: 1; }
	.actions { display: flex; align-items: center; gap: 0.15rem; opacity: 0; transition: opacity 0.1s; }
	.msg:hover .actions, .actions.show { opacity: 1; }
	.stats { font-size: 0.72rem; color: var(--hud-muted); margin-left: 0.4rem; }
	.msg-error { color: var(--hud-danger); font-size: 0.88rem; overflow-wrap: anywhere; }
	.msg-error.top { display: flex; gap: 0.4rem; align-items: center; padding: 0.3rem 0.9rem; }
	.dots { display: flex; gap: 4px; padding: 0.5rem 0; }
	.dots span { width: 7px; height: 7px; border-radius: 50%; background: var(--hud-muted); animation: blink 1.2s infinite ease-in-out; }
	.dots span:nth-child(2) { animation-delay: 0.2s; }
	.dots span:nth-child(3) { animation-delay: 0.4s; }
	@keyframes blink { 0%, 80%, 100% { opacity: 0.25; } 40% { opacity: 1; } }
	.composer { padding: 0.4rem 0.9rem 0.6rem; }
	.box { max-width: 820px; margin: 0 auto; border: 1px solid var(--hud-line); background: var(--hud-input-bg); border-radius: 18px; padding: 0.45rem 0.5rem; }
	.box:focus-within { border-color: var(--hud-teal-ink); }
	.line { display: flex; align-items: flex-end; gap: 0.3rem; }
	.line textarea { flex: 1 1 0; width: auto; min-width: 0; box-shadow: none; resize: none; border: 0; outline: 0; background: transparent; color: var(--hud-text); font: inherit; padding: 0.4rem 0.3rem; max-height: 240px; }
	.send { width: 34px; height: 34px; border-radius: 50%; border: 0; background: var(--hud-primary); color: var(--hud-on-primary); display: grid; place-items: center; flex-shrink: 0; }
	.send:disabled { opacity: 0.3; }
	.chips { display: flex; flex-wrap: wrap; gap: 0.4rem; padding: 0.2rem 0.3rem 0.4rem; }
	.chip { position: relative; }
	.chip img { height: 64px; border-radius: 8px; display: block; }
	.chip button { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; border-radius: 50%; border: 0; background: var(--hud-primary); color: var(--hud-on-primary); font-size: 0.8rem; line-height: 1; }
	.foot { text-align: center; font-size: 0.72rem; margin: 0.35rem 0 0; }
	.drop { position: absolute; inset: 0; display: grid; place-items: center; background: color-mix(in srgb, var(--hud-bg) 80%, transparent); border: 2px dashed var(--hud-teal-ink); font-size: 1.2rem; pointer-events: none; z-index: 5; }
</style>
