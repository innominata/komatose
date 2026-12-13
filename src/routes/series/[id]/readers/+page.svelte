<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { APP_NAME } from '$lib/brand';

	let { data } = $props();

	type Score = { cer: number; exact: number; lines: number };
	type Pair = { base: Score; tuned: Score; raw?: { base: Score; tuned: Score }; up?: { base: Score; tuned: Score } };
	type Chapter = { episodeId: string; chapter: string; order: number; width: number; gold: number; lines: number; role: string };
	type Font = { id: string; filename: string; family?: string; shared: boolean };
	type Options = {
		fontIds: string[]; testChapters: string[]; valChapters: string[]; liveChapters: string[];
		synthetic: number; epochs: number; masked: boolean; label: string;
	};
	type Run = {
		id: string; state: string; options: Options; error: string | null; readerId: string | null; createdAt: number;
		progress: { stage?: string; message?: string; step?: number; total?: number; done?: number; loss?: number; valCer?: number; valExact?: number };
		log: string[];
		report: {
			val?: Score; test?: Pair; live?: Pair; minutes?: number; steps?: number; bestStep?: number; trainCrops?: number;
			screened?: { id: string; chapter: string; label: string; read: string; matches: string }[];
			lines?: { id: string; split: string; chapter: string; gold: string; base: string; tuned: string }[];
			export?: Record<string, number>;
		};
	};
	type Reader = { id: string; label: string; own: boolean; createdAt?: number; metrics?: { val?: Score; test?: Pair; live?: Pair } };
	type GoldRow = { episodeId: string; chapter: string; trusted: number; disputed: number; verified: number };
	type State = {
		plan: { options: Options; chapters: Chapter[]; counts: Record<string, number>; fonts: Font[] };
		gold: GoldRow[]; runs: Run[]; active: { id: string; seriesId: string } | null; readers: Reader[];
		transcriptionSet: { saved: string[]; effective: string[]; preferred: string | null };
	};
	type Entry = { lineId: string; chapter: string; page: number; saved: string; reply?: string; label?: string; reason: string; note?: string; stale?: boolean };

	let info = $state<State | null>(null);
	let failed = $state('');
	let busy = $state(false);
	let options = $state<Options | null>(null);
	let review = $state<Entry[] | null>(null);
	let drafts = $state<Record<string, string>>({});
	let timer: ReturnType<typeof setInterval> | undefined;

	const api = $derived(`/api/series/${data.series.id}/readers`);
	const pct = (n?: number, digits = 1) => (n == null ? '—' : `${(n * 100).toFixed(digits)}%`);
	const chapterName = (title: string) => (/^\d/.test(title) ? `Chapter ${title}` : title);
	const REASONS: Record<string, string> = {
		'no-reply': 'no Proofreader C reply for this page',
		'no-item': 'the reply has no item for this line',
		'weak-match': 'the reply item only partly matches',
		reply: 'from Proofreader C', verified: 'checked by hand',
	};
	const running = $derived(info?.runs.find((run) => ['preparing', 'rendering', 'training', 'registering'].includes(run.state)));
	const otherSeriesTraining = $derived(Boolean(info?.active && info.active.seriesId !== data.series.id));
	const counts = $derived(info?.plan.counts);

	async function load() {
		try {
			const res = await fetch(api);
			const body = await res.json();
			if (!res.ok) throw new Error(body?.error || body?.message || res.statusText);
			info = body;
			if (!options) {
				options = structuredClone(body.plan.options);
				const font = new URLSearchParams(location.search).get('font');
				if (font && body.plan.fonts.some((f: Font) => f.id === font) && !options!.fontIds.includes(font)) options!.fontIds = [...options!.fontIds, font];
			}
			failed = '';
		} catch (e) {
			failed = e instanceof Error ? e.message : String(e);
		}
	}

	async function post(action: string, payload: Record<string, unknown> = {}) {
		busy = true;
		try {
			const res = await fetch(api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...payload }) });
			const body = await res.json();
			if (!res.ok) throw new Error(body?.error || body?.message || res.statusText);
			failed = '';
			return body;
		} catch (e) {
			failed = e instanceof Error ? e.message : String(e);
		} finally {
			busy = false;
		}
	}

	async function replan() {
		if (!options) return;
		const body = await post('plan', { options });
		if (body && info) info.plan = body.plan;
	}

	async function start() {
		if (!options) return;
		await post('start', { options });
		await load();
	}

	function toggle(list: string[], value: string) {
		return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
	}

	function setRole(chapter: string, role: string) {
		if (!options) return;
		options.testChapters = options.testChapters.filter((c) => c !== chapter);
		options.liveChapters = options.liveChapters.filter((c) => c !== chapter);
		options.valChapters = options.valChapters.filter((c) => c !== chapter);
		if (role === 'test') options.testChapters = [...options.testChapters, chapter];
		if (role === 'live') options.liveChapters = [...options.liveChapters, chapter];
		if (role === 'val') options.valChapters = [...options.valChapters, chapter];
		void replan();
	}

	async function loadReview(tier: string) {
		try {
			const res = await fetch(`${api}?gold=${tier}`);
			const body = await res.json().catch(() => ({}));
			if (!res.ok) {
				failed = body.error || 'Could not load review items';
				review = [];
				drafts = {};
				return;
			}
			review = body.entries ?? [];
			drafts = Object.fromEntries((review ?? []).map((entry) => [entry.lineId, entry.label ?? entry.reply ?? entry.saved]));
		} catch (e) {
			failed = e instanceof Error ? e.message : 'Could not load review items';
			review = [];
			drafts = {};
		}
	}

	async function verify(entry: Entry, text: string, origin: string) {
		const ok = await post('verify', { lineId: entry.lineId, text, origin });
		if (ok && review) review = review.filter((item) => item.lineId !== entry.lineId);
		await load();
	}

	onMount(() => {
		void load();
		timer = setInterval(() => { if (running || info?.active) void load(); }, 2000);
	});
	onDestroy(() => clearInterval(timer));
</script>

<svelte:head>
	<title>Font readers · {data.series.title} · {APP_NAME}</title>
</svelte:head>

{#snippet scores(label: string, pair?: Pair)}
	{#if pair}
		<tr>
			<th scope="row">{label}</th>
			<td>{pair.base.lines}</td>
			<td>{pct(pair.base.cer)} · {pct(pair.base.exact, 0)}</td>
			<td class:good={pair.tuned.cer < pair.base.cer}>{pct(pair.tuned.cer)} · {pct(pair.tuned.exact, 0)}</td>
		</tr>
		{#each ['raw', 'up'] as const as regime}
			{#if pair[regime]}
				<tr class="sub">
					<th scope="row">{regime === 'raw' ? 'Original pages' : 'Upscaled pages'}</th>
					<td>{pair[regime]!.base.lines}</td>
					<td>{pct(pair[regime]!.base.cer)} · {pct(pair[regime]!.base.exact, 0)}</td>
					<td>{pct(pair[regime]!.tuned.cer)} · {pct(pair[regime]!.tuned.exact, 0)}</td>
				</tr>
			{/if}
		{/each}
	{/if}
{/snippet}

<div class="readers">
	<div class="d-flex flex-wrap justify-content-between align-items-end gap-2 mb-3">
		<div>
			<a class="hud-kicker text-decoration-none" href="/series/{data.series.id}">← {data.series.title}</a>
			<h2 class="mb-0">Font readers</h2>
		</div>
		<button class="btn-hud-ghost" type="button" onclick={load}>Refresh</button>
	</div>
	<p class="small text-secondary">
		A font reader is Hayai OCR v2.5 Nova trained on this series' own lettering: text rendered in the series font from the
		library, plus pages already proofread. It runs locally like the other readers. Gold text for real pages comes only from
		the gold proofreader's raw replies (Proofreader C) and lines someone has checked by hand, never from the saved script alone.
	</p>

	{#if failed}<div class="alert-hud mb-3" role="alert">{failed}</div>{/if}

	{#if info}
		{#if info.readers.length}
			<section class="hud-card mb-3" aria-label="Trained readers" data-find="reader-list">
				<h3 class="hud-kicker mb-2">Trained readers</h3>
				{#each info.readers as reader (reader.id)}
					{@const inSet = info.transcriptionSet.saved.includes(reader.id)}
					{@const held = reader.metrics?.test ?? reader.metrics?.live}
					<div class="reader-row">
						<div>
							<div><strong>{reader.label}</strong> {#if !reader.own}<span class="small text-secondary">(another series)</span>{/if}</div>
							<div class="small text-secondary">
								{reader.id}
								{#if held} · held-out CER {pct(held.base.cer)} → {pct(held.tuned.cer)},
									exact lines {pct(held.base.exact, 0)} → {pct(held.tuned.exact, 0)}{/if}
							</div>
						</div>
						<div class="d-flex gap-2 flex-wrap">
							{#if inSet}
								<span class="small">In the transcription set{info.transcriptionSet.preferred === reader.id ? ' · preferred spelling' : ''}</span>
							{:else}
								<button class="btn-hud" type="button" disabled={busy} onclick={async () => { await post('add-to-set', { readerId: reader.id }); await load(); }}>Add to transcription set</button>
							{/if}
							<button class="btn-hud-ghost" type="button" disabled={busy} onclick={async () => {
								const label = prompt('Reader name', reader.label);
								if (label) { await post('rename', { readerId: reader.id, label }); await load(); }
							}}>Rename</button>
							<button class="btn-hud-ghost" type="button" disabled={busy} onclick={async () => {
								if (confirm(`Delete ${reader.label}? Its weights are removed.`)) { await post('delete-reader', { readerId: reader.id }); await load(); }
							}}>Delete</button>
						</div>
					</div>
				{/each}
				<p class="small text-secondary mb-0 mt-2">
					Transcription set now: {info.transcriptionSet.effective.join(', ') || 'none'}{info.transcriptionSet.saved.length ? '' : ' (the Transcribe default)'}.
				</p>
			</section>
		{/if}

		{#if running}
			{@const p = running.progress}
			<section class="hud-card mb-3" aria-label="Training" data-find="reader-training-progress">
				<div class="d-flex justify-content-between align-items-center">
					<h3 class="hud-kicker mb-0">Training · {running.state}</h3>
					<button class="btn-hud-ghost" type="button" disabled={busy} onclick={async () => { await post('cancel', { runId: running.id }); await load(); }}>Cancel</button>
				</div>
				<p class="mb-1 mt-2">{p.message ?? ''}</p>
				{#if p.total}
					<div class="bar" aria-hidden="true"><span style:width="{Math.round(((p.step ?? p.done ?? 0) / p.total) * 100)}%"></span></div>
				{/if}
				<p class="small text-secondary mb-1">
					{#if p.loss != null}Loss {p.loss.toFixed(3)}{/if}
					{#if p.valCer != null} · validation CER {pct(p.valCer)}, {pct(p.valExact, 0)} exact{/if}
				</p>
				<details><summary class="small">Log</summary><pre class="log">{running.log.join('\n')}</pre></details>
			</section>
		{:else if options}
			<section class="hud-card mb-3" aria-label="Train a reader" data-find="reader-training-start">
				<h3 class="hud-kicker mb-2">Train a reader</h3>
				<div class="mb-2">
					<div class="small mb-1">Lettering font</div>
					{#each info.plan.fonts as font (font.id)}
						<label class="d-block small"><input type="checkbox" checked={options.fontIds.includes(font.id)}
							onchange={() => { options!.fontIds = toggle(options!.fontIds, font.id); }} />
							{font.family || font.filename} <span class="text-secondary">{font.shared ? 'shared' : 'series'}</span></label>
					{:else}
						<p class="small text-secondary">Add the series' font to the font library first.</p>
					{/each}
				</div>
				<div class="table-wrap mb-2">
					<table>
						<thead><tr><th scope="col">Chapter</th><th scope="col">Lines</th><th scope="col">Gold</th><th scope="col">Pages</th><th scope="col">Use for</th></tr></thead>
						<tbody>
							{#each info.plan.chapters as c (c.episodeId)}
								<tr>
									<th scope="row">{chapterName(c.chapter)}</th><td>{c.lines}</td><td>{c.gold}</td><td>{c.width} px</td>
									<td>
										<select class="form-control form-control-sm" value={c.role} onchange={(e) => setRole(c.chapter, (e.currentTarget as HTMLSelectElement).value)}>
											<option value="train">Training</option><option value="test">Test (held out)</option>
											<option value="val">Validation</option><option value="live">Extra test</option>
										</select>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<div class="d-flex flex-wrap gap-3 mb-2 small">
					<label>Synthetic crops <input class="form-control form-control-sm" type="number" min="1000" max="80000" step="1000" bind:value={options.synthetic} /></label>
					<label>Epochs <input class="form-control form-control-sm" type="number" min="0.5" max="10" step="0.5" bind:value={options.epochs} /></label>
					<label class="align-self-end"><input type="checkbox" bind:checked={options.masked} /> Train on lettering-masked crops too</label>
					<label>Name <input class="form-control form-control-sm" placeholder="{data.series.title} font reader" bind:value={options.label} /></label>
				</div>
				{#if counts}
					<p class="small text-secondary">
						{counts.train} training, {counts.val} validation, {counts.test} test{counts.live ? `, ${counts.live} extra test` : ''} lines with gold text;
						{counts.disputed} lines have none yet and are left out. Training takes about half an hour on one GPU and needs about 10 GB free.
					</p>
				{/if}
				<button class="btn-hud" type="button" disabled={busy || otherSeriesTraining || !options.fontIds.length} onclick={start}>Start training</button>
				{#if otherSeriesTraining}<span class="small text-secondary ms-2">Another series is training a reader.</span>{/if}
			</section>
		{/if}

		{#each info.runs.filter((run) => run !== running) as run (run.id)}
			{@const r = run.report}
			<section class="hud-card mb-3" aria-label="Training run" data-find="reader-run">
				<h3 class="hud-kicker mb-1">{new Date(run.createdAt).toLocaleString()} · {run.state}{r.minutes ? ` · ${r.minutes} min` : ''}</h3>
				{#if run.error}<div class="alert-hud mb-2" role="alert">{run.error}</div>{/if}
				{#if r.test || r.live}
					<div class="table-wrap mb-2">
						<table>
							<thead><tr><th scope="col"></th><th scope="col">Lines</th><th scope="col">Nova (CER · exact)</th><th scope="col">Trained (CER · exact)</th></tr></thead>
							<tbody>
								{@render scores('Test chapters', r.test)}
								{@render scores('Extra test', r.live)}
							</tbody>
						</table>
					</div>
				{/if}
				{#if r.screened?.length}
					<details class="mb-2"><summary class="small">{r.screened.length} labels held back: their text matches a neighbouring box</summary>
						<ul class="small">{#each r.screened as s (s.id)}<li>{chapterName(s.chapter)}: label “{s.label}”, reads as “{s.read}” (the label of “{s.matches}”)</li>{/each}</ul>
					</details>
				{/if}
				{#if r.lines?.length}
					{@const misses = r.lines.filter((line) => line.tuned.replace(/[^\p{L}\p{N}]/gu, '') !== line.gold.replace(/[^\p{L}\p{N}]/gu, ''))}
					<details><summary class="small">{misses.length} held-out lines the trained reader still misreads</summary>
						<div class="misses">
							{#each misses as line (line.id + line.split)}
								<div class="miss">
									<img src="{api}/crop/{line.id}" alt="" loading="lazy" />
									<div class="small"><div>Gold: {line.gold}</div><div>Trained: {line.tuned}</div><div class="text-secondary">Nova: {line.base}</div></div>
								</div>
							{/each}
						</div>
					</details>
				{/if}
				{#if run.log.length}<details><summary class="small">Log</summary><pre class="log">{run.log.join('\n')}</pre></details>{/if}
			</section>
		{/each}

		<section class="hud-card mb-3" aria-label="Gold text" data-find="reader-gold">
			<h3 class="hud-kicker mb-2">Gold text</h3>
			<div class="table-wrap mb-2">
				<table>
					<thead><tr><th scope="col">Chapter</th><th scope="col">From Proofreader C</th><th scope="col">Checked by hand</th><th scope="col">No gold yet</th></tr></thead>
					<tbody>
						{#each info.gold as g (g.episodeId)}
							<tr><th scope="row">{chapterName(g.chapter)}</th><td>{g.trusted}</td><td>{g.verified}</td><td>{g.disputed}</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
			<button class="btn-hud-ghost" type="button" onclick={() => loadReview('disputed')}>Review lines without gold</button>
			{#if review}
				<p class="small text-secondary mt-2">Pick the text the crop shows. Lines you check become gold; the saved script is not changed.</p>
				{#each review.slice(0, 50) as entry (entry.lineId)}
					<div class="gold-row">
						<img src="{api}/crop/{entry.lineId}" alt="" loading="lazy" />
						<div class="small flex-grow-1">
							<div class="text-secondary">{chapterName(entry.chapter)} · page {entry.page + 1} · {REASONS[entry.reason] ?? entry.reason}{entry.stale ? ' · the box moved since it was checked' : ''}</div>
							<div>Saved: {entry.saved}</div>
							{#if entry.reply}<div>Proofreader C: {entry.reply}</div>{/if}
							<input class="form-control form-control-sm my-1" bind:value={drafts[entry.lineId]} />
							<div class="d-flex gap-2 flex-wrap">
								{#if entry.reply}<button class="btn-hud-ghost" type="button" disabled={busy} onclick={() => verify(entry, entry.reply!, 'reply')}>Reply is right</button>{/if}
								<button class="btn-hud-ghost" type="button" disabled={busy} onclick={() => verify(entry, entry.saved, 'saved')}>Saved is right</button>
								<button class="btn-hud" type="button" disabled={busy || !drafts[entry.lineId]?.trim()} onclick={() => verify(entry, drafts[entry.lineId], 'edited')}>Save this text</button>
							</div>
						</div>
					</div>
				{:else}
					<p class="small text-secondary mt-2">Every line has gold text.</p>
				{/each}
			{/if}
		</section>
	{:else if !failed}
		<p class="text-secondary">Loading…</p>
	{/if}
</div>

<style>
	.readers { max-width: 1100px; }
	.reader-row { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 6px 0; border-bottom: 1px solid var(--hud-border, #333); }
	.bar { height: 6px; background: var(--hud-border, #333); border-radius: 3px; overflow: hidden; margin-bottom: 6px; }
	.bar span { display: block; height: 100%; background: var(--hud-accent, #5fa8ff); }
	.log { max-height: 240px; overflow: auto; font-size: 0.75rem; white-space: pre-wrap; }
	.table-wrap { overflow-x: auto; }
	table { width: 100%; font-size: 0.85rem; border-collapse: collapse; }
	th, td { padding: 3px 8px; text-align: left; border-bottom: 1px solid var(--hud-border, #333); }
	tr.sub th { font-weight: normal; padding-left: 20px; color: var(--hud-muted); }
	td.good { color: var(--hud-success, #5fbf7f); }
	.misses { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 10px; margin-top: 8px; }
	.miss, .gold-row { display: flex; gap: 10px; align-items: flex-start; }
	.miss img, .gold-row img { max-width: 180px; max-height: 120px; background: #fff; }
	.gold-row { padding: 8px 0; border-bottom: 1px solid var(--hud-border, #333); }
</style>
