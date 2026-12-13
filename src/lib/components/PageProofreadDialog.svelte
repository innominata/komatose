<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { renderSafeMarkdown } from '$lib/safeMarkdown';
  import { pageProofreadCall, unwrapProofreadCritique, type PageProofreadJob, type ProofreadFollowUpImage } from '$lib/pageProofread';

  let {
    job,
    asset,
    onclose,
    onfollowup,
    onattachpage,
  }: {
    job?: PageProofreadJob;
    asset: (hash?: string) => string;
    onclose: () => void;
    onfollowup?: (prompt: string, images: ProofreadFollowUpImage[]) => Promise<void>;
    onattachpage?: (variant: 'raw' | 'typeset') => Promise<Blob>;
  } = $props();

  /** Where the window was last left, so reopening it does not reset its place and size. */
  const PLACE_KEY = 'komatose.pageProofreadWindow';
  type Place = { x: number; y: number; width?: number; height?: number };
  function savedPlace(): Place | null {
    try {
      const value = JSON.parse(localStorage.getItem(PLACE_KEY) || 'null');
      return value && Number.isFinite(value.x) && Number.isFinite(value.y) ? value : null;
    } catch {
      return null;
    }
  }
  const initial = typeof window === 'undefined' ? null : savedPlace();
  // Kept on screen: a smaller window or another display must not strand it off-screen.
  const fit = (value: number, size: number, keep: number) => Math.max(0, Math.min(Math.max(0, size - keep), value));
  let x = $state(initial && typeof window !== 'undefined' ? fit(initial.x, window.innerWidth, 100) : 32);
  let y = $state(initial && typeof window !== 'undefined' ? fit(initial.y, window.innerHeight, 40) : 32);
  let width = $state(initial?.width && typeof window !== 'undefined' ? Math.min(initial.width, window.innerWidth - 16) : undefined);
  let height = $state(initial?.height && typeof window !== 'undefined' ? Math.min(initial.height, window.innerHeight - 16) : undefined);
  let windowEl = $state<HTMLDivElement>();
  function savePlace() {
    try {
      localStorage.setItem(PLACE_KEY, JSON.stringify({ x, y, width, height }));
    } catch {
      /* private mode: the window simply opens at the default place next time */
    }
  }
  // The CSS resize handle changes the size directly; record it once a resize settles.
  $effect(() => {
    if (!windowEl || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const observer = new ResizeObserver(() => {
      if (first) { first = false; return; }
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!windowEl) return;
        width = Math.round(windowEl.offsetWidth);
        height = Math.round(windowEl.offsetHeight);
        savePlace();
      }, 250);
    });
    observer.observe(windowEl);
    return () => { observer.disconnect(); clearTimeout(timer); };
  });
  let dragging = $state<{ pointer: number; x: number; y: number } | null>(null);
  let prompt = $state('');
  let pasted = $state<{ mime: string; data: string; preview: string; label?: string }[]>([]);
  let sending = $state(false);
  let attaching = $state<'raw' | 'typeset' | null>(null);
  let followError = $state('');

  const pending = $derived(job && ['running', 'queued', 'cancelling'].includes(job.state));
  // The next question can be written (and images added) while a reply is still coming;
  // only sending waits for it.
  const canCompose = $derived(!!onfollowup && !!job);
  const canFollow = $derived(canCompose && !pending && !sending && !attaching);
  const canAttach = $derived(canCompose && !attaching && !!onattachpage && pasted.length < 8);
  const followUp = $derived(Boolean(job?.payload?.followUpOf || job?.progress?.prompt));
  const followImages = $derived(job?.progress?.snapshot?.followUpImages ?? []);
  const engineLabel = $derived(String(job?.payload?.engine ?? ''));
  const modelLabel = $derived(String(job?.payload?.model || 'default model'));
  const critiqueHtml = $derived(renderCritique(job?.progress?.critique || ''));

  let lastJobId = $state<string | undefined>(undefined);
  let imagesOpen = $state(false);

  $effect(() => {
    const id = job?.id;
    if (id === lastJobId) return;
    // A follow-up sent from this window keeps whatever was written after sending it.
    const continued = !!lastJobId && job?.payload?.followUpOf === lastJobId;
    lastJobId = id;
    imagesOpen = false;
    followError = '';
    if (continued) return;
    prompt = '';
    for (const item of untrack(() => pasted)) URL.revokeObjectURL(item.preview);
    pasted = [];
  });

  onDestroy(() => {
    for (const item of pasted) URL.revokeObjectURL(item.preview);
  });

  function renderCritique(text: string) {
    const body = job?.payload?.method === 'localize' ? text : unwrapProofreadCritique(text);
    if (!body.trim()) return '';
    return renderSafeMarkdown(body, { breaks: true });
  }

  function blobToBase64(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        resolve(result.replace(/^data:[^;]+;base64,/, ''));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function filesToPastes(files: File[]) {
    const next = [...pasted];
    for (const file of files.slice(0, 8 - next.length)) {
      if (!file.type.startsWith('image/')) continue;
      const data = await blobToBase64(file);
      next.push({ mime: file.type || 'image/png', data, preview: URL.createObjectURL(file) });
    }
    pasted = next;
  }

  async function attachPage(variant: 'raw' | 'typeset') {
    if (!canAttach || !onattachpage) return;
    attaching = variant;
    followError = '';
    try {
      const blob = await onattachpage(variant);
      if (!blob.type.startsWith('image/') || pasted.length >= 8) return;
      const data = await blobToBase64(blob);
      pasted = [...pasted, {
        mime: blob.type || 'image/png',
        data,
        preview: URL.createObjectURL(blob),
        label: variant === 'typeset' ? 'Working draft' : 'Raw source',
      }];
    } catch (error) {
      followError = error instanceof Error ? error.message : String(error);
    } finally {
      attaching = null;
    }
  }

  function clipboardImages(event: ClipboardEvent | DragEvent) {
    const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
    const fromFiles = [...(data?.files || [])].filter((file) => file.type.startsWith('image/'));
    if (fromFiles.length) return fromFiles;
    return [...(data?.items || [])]
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
  }

  function onPaste(event: ClipboardEvent) {
    const files = clipboardImages(event);
    if (!files.length) return;
    event.preventDefault();
    void filesToPastes(files);
  }

  function onDrop(event: DragEvent) {
    const files = clipboardImages(event);
    if (!files.length) return;
    event.preventDefault();
    void filesToPastes(files);
  }

  function removePaste(index: number) {
    const next = [...pasted];
    const [removed] = next.splice(index, 1);
    if (removed) URL.revokeObjectURL(removed.preview);
    pasted = next;
  }

  async function sendFollowUp() {
    if (!canFollow || !onfollowup) return;
    const text = prompt.trim();
    if (!text && !pasted.length) return;
    const sent = [...pasted];
    sending = true;
    followError = '';
    try {
      await onfollowup(text, sent.map(({ mime, data }) => ({ mime, data })));
      // Clear only what was sent; anything written or pasted meanwhile stays.
      if (prompt.trim() === text) prompt = '';
      for (const item of sent) URL.revokeObjectURL(item.preview);
      pasted = pasted.filter((item) => !sent.includes(item));
    } catch (error) {
      followError = error instanceof Error ? error.message : String(error);
    } finally {
      sending = false;
    }
  }

  function onComposerKey(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void sendFollowUp();
    }
  }

  function startDrag(event: PointerEvent) {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button, a, input')) return;
    dragging = { pointer: event.pointerId, x: event.clientX - x, y: event.clientY - y };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent) {
    if (!dragging || dragging.pointer !== event.pointerId) return;
    x = Math.max(0, Math.min(window.innerWidth - 100, event.clientX - dragging.x));
    y = Math.max(0, Math.min(window.innerHeight - 40, event.clientY - dragging.y));
  }

  function stopDrag(event: PointerEvent) {
    if (dragging?.pointer !== event.pointerId) return;
    dragging = null;
    savePlace();
  }
</script>

{#if job}
<div bind:this={windowEl} class="hud-dialog-controls page-proofread-window" role="dialog" aria-labelledby="page-proofread-title" style:left={`${x}px`} style:top={`${y}px`} style:width={width ? `${width}px` : undefined} style:height={height ? `${height}px` : undefined}>
  <header role="toolbar" tabindex="0" aria-label="Move proofreader window" onpointerdown={startDrag} onpointermove={moveDrag} onpointerup={stopDrag} onpointercancel={stopDrag}>
    <div>
      <h2 id="page-proofread-title">{followUp ? 'Proofreader follow-up' : job?.payload?.method === 'localize' ? 'Localize Raw' : pageProofreadCall(job ?? { id: '', kind: '', state: '' }) === 'Raw' ? 'Proofread Raw' : 'Page proofreader'}</h2>
      <p>{job?.progress?.snapshot?.pageLabel ?? 'Page'} · {engineLabel} / {modelLabel}</p>
    </div>
    {#if job?.payload?.method === 'localize' && job.payload.conversationId}<a href={`/chat?conversation=${job.payload.conversationId}`} target="_blank" rel="noreferrer">Open chat</a>{/if}
    <button type="button" aria-label="Close proofreader" onclick={onclose}>Close</button>
  </header>
  <div class="report-scroll">
    <p class="hint">This reply is saved in this page’s Review replies and Jobs. You can keep this window open while editing, and reopen it from either place. Follow-ups reuse the same model conversation.</p>
    {#if followUp && job?.progress?.prompt}
      <section class="turn user-turn">
        <h3>You</h3>
        <p class="prompt">{job.progress.prompt}</p>
      </section>
    {/if}
    {#if followImages.length}
      <details bind:open={imagesOpen}>
        <summary>Images submitted · {new Date(job?.progress?.snapshot?.capturedAt ?? Date.now()).toLocaleString()}</summary>
        <div class="submitted-images follow-images">
          {#each followImages as hash, i}
            <figure>
              <figcaption>Pasted image {i + 1}</figcaption>
              <a href={asset(hash)} target="_blank" rel="noreferrer"><img src={asset(hash)} alt={`Image ${i + 1} sent with the follow-up`} /></a>
            </figure>
          {/each}
        </div>
      </details>
    {/if}
    {#if job?.progress?.pageGeometry?.stale}<p role="status">Stale — {job.progress.pageGeometry.reason.toLowerCase()}. This reply and its original snapshots are retained for reference.</p>{/if}
    {#if job?.progress?.snapshot && !followUp}
      <details bind:open={imagesOpen}>
        <summary>Images submitted · {new Date(job.progress.snapshot.capturedAt).toLocaleString()}</summary>
        <div class="submitted-images">
          <figure><figcaption>Raw source</figcaption><a href={asset(job.progress.snapshot.raw)} target="_blank" rel="noreferrer"><img src={asset(job.progress.snapshot.raw)} alt="Raw page submitted to the proofreader" /></a></figure>
          {#each job.progress.snapshot.regionCrops ?? [] as crop, i}
            <figure><figcaption>Region crop {i + 1} · 2×</figcaption><a href={asset(crop.hash)} target="_blank" rel="noreferrer"><img src={asset(crop.hash)} alt={`Enhanced raw region crop ${i + 1}`} /></a></figure>
          {/each}
          {#if job.progress.snapshot.typeset}
            <figure><figcaption>Working typeset version</figcaption><a href={asset(job.progress.snapshot.typeset)} target="_blank" rel="noreferrer"><img src={asset(job.progress.snapshot.typeset)} alt="Typeset page submitted to the proofreader" /></a></figure>
          {/if}
        </div>
      </details>
    {/if}
    {#if pending}<p role="status">{job?.progress?.message || 'Proofreading…'} You can close this window while the job runs.</p>{/if}
    {#if job?.error}<p class="failure" role="alert">{job.error}</p>{/if}
    {#if job?.progress?.critique}
      <section class="turn assistant-turn">
        <h3>Critique</h3>
        <div class="critique">{@html critiqueHtml}</div>
      </section>
    {:else if !pending && !job?.error}
      <p>No saved critique for this job.</p>
    {/if}
  </div>
  <footer class="composer">
    <label class="composer-label" for="page-proofread-followup">Follow-up</label>
    <div
      class="composer-box"
      onpaste={onPaste}
      ondragover={(event) => { if (clipboardImages(event).length) event.preventDefault(); }}
      ondrop={onDrop}
    >
      {#if pasted.length}
        <div class="paste-thumbs">
          {#each pasted as image, i}
            <figure>
              <img src={image.preview} alt={image.label || `Pasted follow-up ${i + 1}`} />
              {#if image.label}<figcaption>{image.label}</figcaption>{/if}
              <button type="button" aria-label="Remove {image.label || `pasted image ${i + 1}`}" onclick={() => removePaste(i)}>Remove</button>
            </figure>
          {/each}
        </div>
      {/if}
      <textarea
        id="page-proofread-followup"
        bind:value={prompt}
        rows="3"
        placeholder="Ask a follow-up, or paste an image from the clipboard…"
        disabled={!canCompose}
        onkeydown={onComposerKey}
      ></textarea>
    </div>
    {#if followError}<p class="failure" role="alert">{followError}</p>{/if}
    <div class="composer-actions">
      <div class="attach-actions">
        <button type="button" disabled={!canAttach} onclick={() => void attachPage('typeset')}
          >{attaching === 'typeset' ? 'Attaching…' : 'Attach working draft'}</button>
        <button type="button" disabled={!canAttach} onclick={() => void attachPage('raw')}
          >{attaching === 'raw' ? 'Attaching…' : 'Attach raw source'}</button>
        <p class="hint">Working draft is the current typeset page. Paste or drop more images if needed. Ctrl+Enter sends.</p>
      </div>
      <button type="button" class="primary" disabled={!canFollow || (!prompt.trim() && !pasted.length)} title={pending ? 'Waiting for the current reply; you can keep writing.' : undefined} onclick={() => void sendFollowUp()}
        >{sending ? 'Sending…' : 'Send follow-up'}</button>
    </div>
  </footer>
</div>
{/if}

<style>
  .page-proofread-window { position: fixed; z-index: 2150; width: min(960px, calc(100vw - 48px)); height: min(720px, calc(100vh - 48px)); min-width: min(320px, calc(100vw - 32px)); min-height: 240px; resize: both; overflow: hidden; display: flex; flex-direction: column; color: var(--hud-text); background: var(--hud-bg-2); border: 1px solid var(--hud-line); box-shadow: 0 12px 38px #0009; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 20px; padding: 12px 18px; border-bottom: 1px solid var(--hud-line); cursor: move; touch-action: none; user-select: none; }
  header button { cursor: pointer; }
  h2 { margin: 0; font-size: 20px; }
  h3 { margin: 0 0 8px; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--hud-muted); }
  header p { margin: 6px 0 0; font-size: 12px; color: var(--hud-muted); }
  button { padding: 6px 12px; }
  .report-scroll { flex: 1; min-height: 0; overflow: auto; padding: 18px 22px; }
  .hint { color: var(--hud-muted); font-size: 13px; }
  .turn { margin: 16px 0; }
  .prompt { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.5; }
  .critique { overflow-wrap: anywhere; line-height: 1.65; }
  .critique :global(p) { margin: 0 0 12px; }
  .critique :global(ul), .critique :global(ol) { margin: 0 0 12px; padding-left: 1.4em; }
  .critique :global(code) { font-size: 0.92em; }
  .failure { color: #ffc283; white-space: pre-wrap; }
  .submitted-images { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .follow-images { grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); margin: 12px 0; }
  figure { margin: 12px 0; }
  figcaption { margin-bottom: 8px; }
  img { width: 100%; height: auto; }
  summary { cursor: pointer; }
  .composer { border-top: 1px solid var(--hud-line); padding: 14px 22px 18px; background: var(--hud-bg); max-height: 50%; overflow: auto; flex-shrink: 0; }
  .composer-label { display: block; font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--hud-muted); margin-bottom: 8px; }
  .composer-box { border: 1px solid var(--hud-line); background: var(--hud-input-bg, var(--hud-bg-2)); padding: 8px; }
  .composer-box textarea { width: 100%; border: 0; background: transparent; color: inherit; resize: vertical; min-height: 4.5rem; }
  .composer-actions { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 16px; margin-top: 10px; }
  .attach-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  .composer-actions .hint { margin: 0; flex: 1 1 12rem; }
  .paste-thumbs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
  .paste-thumbs figure { margin: 0; width: 88px; position: relative; }
  .paste-thumbs img { display: block; width: 88px; height: 88px; object-fit: cover; }
  .paste-thumbs figcaption { position: absolute; left: 0; right: 0; bottom: 0; margin: 0; padding: 2px 4px; font-size: 10px; background: #000a; }
  .paste-thumbs button { position: absolute; right: 2px; top: 2px; padding: 2px 6px; font-size: 11px; }
  button.primary { border-color: var(--hud-teal-ink); color: var(--hud-teal-ink); }
</style>
