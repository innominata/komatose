<script lang="ts">
  import { onMount } from 'svelte';
  let { apiBase }: { apiBase: string } = $props();
  type Model = { id: string; name: string; group: string };
  type Settings = { compactAbove?: number; modelId: string; compactionModelId: string; conversationId?: string; models: Model[]; compactionModels: Model[] };
  let settings = $state<Settings>({ modelId: '', compactionModelId: '', models: [], compactionModels: [] });
  let busy = $state(false);
  let error = $state('');
  let notice = $state('');
  async function load(action?: string, modelId?: string, tokens?: number) {
    busy = true; error = ''; notice = '';
    try {
      const response = await fetch(`${apiBase}/localize`, action ? {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, modelId, tokens }),
      } : undefined);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Could not load localization settings');
      settings = body;
      if (action === 'compact') notice = 'Started a new session with the summary. The previous session remains in chat history.';
    } catch (e) { error = (e as Error).message; }
    finally { busy = false; }
  }
  onMount(() => { void load(); });
</script>
<section data-find="localize-settings">
  <h2>Localize Raw</h2>
  <p>Localize raw pages in a continuing chat, with readable, natural English as the highest priority. Your session follows this series across chapters. Add story context, terminology and corrections in the chat.</p>
  <label>Model
    <select aria-label="Localize Raw model" value={settings.modelId} disabled={busy} onchange={e => void load('model', e.currentTarget.value)}>
      <option value="" disabled>Choose a vision chat model</option>
      {#each settings.models as model (model.id)}<option value={model.id}>{model.name} · {model.group}</option>{/each}
    </select>
  </label>
  {#if !busy && !settings.models.length}<p>No vision chat models are available. Run the conversation and image understanding checks in AI model settings.</p>{/if}
  <label>Compaction model
    <select aria-label="Localize Raw compaction model" value={settings.compactionModelId} disabled={busy} onchange={e => void load('compaction-model', e.currentTarget.value)}>
      <option value="">Use localization model</option>
      {#if settings.compactionModelId && !settings.compactionModels.some(model => model.id === settings.compactionModelId)}<option value={settings.compactionModelId} disabled>Saved model is unavailable</option>{/if}
      {#each settings.compactionModels as model (model.id)}<option value={model.id}>{model.name} · {model.group}</option>{/each}
    </select>
  </label>
  <label>Auto-compact above (tokens)
    <input type="number" min="0" step="1" required value={settings.compactAbove ?? 0}
      disabled={busy || !settings.modelId}
      onchange={e => { if (e.currentTarget.reportValidity()) void load('threshold', settings.modelId, e.currentTarget.valueAsNumber); }} />
  </label>
  <p>Set 0 to turn this off. After each localization reply, the app checks the model’s reported total for the prompt, images and reply. This setting applies to the selected model in this series. Models without usage reports require manual compaction.</p>
  <p class="actions">
    {#if settings.conversationId}<a href={`/chat?conversation=${settings.conversationId}`} target="_blank" rel="noreferrer">Open proofreader chat</a>
    {:else}<button type="button" class="ed-btn" disabled={busy || !settings.modelId} onclick={() => void load('open')}>Create proofreader chat</button>{/if}
    <button type="button" class="ed-btn" data-find="compact-localize" disabled={busy || !settings.conversationId} onclick={() => void load('compact')}>{busy ? 'Working…' : 'Compact session'}</button>
  </p>
  <p>Compacting asks the compaction model to summarize the written chat history and important context, then starts a new session with that summary using your localization model. The compaction model can be text-only; page images are not sent. The old session stays in chat history. Settings and chat history are saved for your account.</p>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
</section>
<style>
  section { max-width: 760px; }
  p { line-height: 1.6; }
  label { display: grid; gap: 8px; margin-block: 16px; }
  select, input { padding: 10px; color: var(--hud-text); background: var(--hud-input-bg); border: 1px solid var(--hud-line); border-radius: 6px; }
  .actions { display: flex; align-items: center; gap: 16px; }
</style>
