<script lang="ts">
  import { tick } from "svelte";
  import { DIRECTOR_TASKS, directorFindingKey, type DirectorFinding, type DirectorIssuePage, type DirectorIssues } from "$lib/director";
  import type { LineRow } from "$lib/types";

  let { apiBase, open = $bindable(false), counts = $bindable(), locked, busy, canRetry, lines,
    revision, navigate, viewLog, beforeRetry, started, refreshKey } : {
    apiBase: string; open: boolean; counts: {blockers:number; warnings:number};
    locked: boolean; busy: boolean; canRetry: boolean; lines: LineRow[]; refreshKey: boolean;
    revision: (imageId:string, lineId:string) => string;
    navigate: (imageId:string, finding:DirectorFinding) => Promise<void>;
    viewLog: (imageId:string, runId:string, finding:DirectorFinding) => void;
    beforeRetry: () => Promise<boolean>; started: (id:string) => void;
  } = $props();
  type Item = { page: DirectorIssuePage; finding: DirectorFinding; key: string };
  let data = $state<DirectorIssues>({pages:[], active:null, latest:null});
  let filter = $state<"all"|"blocker"|"warning">("all");
  let selected = $state("");
  let error = $state(""), loadError = $state(""), working = $state(false), loaded = $state(false);
  let list = $state<HTMLDivElement>();
  let preview = $state<{raw:string; rendered:string}|null>(null);
  let unavailable = $state(false);
  let requestId = 0;
  let retry = $state<{id:string; number:number}|null>(null);
  let status = $state("");
  const items = $derived.by(() => {
    const all = new Map<string,Item>();
    for (const page of data.pages) for (const finding of page.findings) {
      const key = JSON.stringify([page.id, finding.severity, finding.stage, directorFindingKey(finding)]);
      all.set(key, {page, finding, key});
    }
    return [...all.values()].sort((a,b) => Number(a.finding.severity==="warning") - Number(b.finding.severity==="warning"));
  });
  const visible = $derived(items.filter(i => filter==="all" || i.finding.severity===filter));
  const index = $derived(visible.findIndex(i=>i.key===selected));
  const current = $derived(visible[index]);
  const line = $derived(current?.finding.lineId ? lines.find(l=>l.id===current.finding.lineId && l.imageId===current.page.id) : undefined);
  const blocked = $derived(locked || !!data.active || working || busy);
  $effect(() => {
    const blockers = items.filter(i=>i.finding.severity==="blocker").length;
    counts = {blockers, warnings:items.length-blockers};
  });

  async function load() {
    const id = ++requestId;
    try {
      const response = await fetch(apiBase+"/director?issues", {cache:"no-store"});
      const next = await response.json();
      if (id!==requestId) return;
      if (!response.ok) throw new Error(next.error || "Could not load Director issues");
      data = next;
      loaded = true;
      loadError = "";
      if (retry && !data.active) {
        status = data.latest?.id === retry.id ? data.latest.message : "Page "+retry.number+" retry finished.";
        retry = null;
      }
    } catch(e) {
      if (id===requestId) loadError = e instanceof Error ? e.message : String(e);
    }
  }
  $effect(() => {
    void refreshKey;
    void locked;
    void open;
    void load();
  });
  $effect(() => {
    if (!open && !retry) return;
    const timer = setInterval(load, data.active || retry ? 1500 : 12000);
    return () => clearInterval(timer);
  });
  // Polling for new findings must not render the same page over and over.
  const previewUrl = $derived(open && current && line?.placed && !data.active
    ? apiBase+"/director?"+new URLSearchParams({issuePreview:current.page.id,lineId:line.id,
      revision:String(line.revision)+"-"+revision(current.page.id,line.id)}) : "");
  $effect(() => {
    preview = null;
    unavailable = false;
    const url = previewUrl;
    if (!url) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(url,
          {signal:controller.signal,cache:"no-store"});
        if (!response.ok) throw new Error();
        const images = await response.json();
        if (!controller.signal.aborted) preview = images;
      } catch { if (!controller.signal.aborted) unavailable = true; }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  async function locate(item:Item) {
    if (working || busy) return;
    working = true;
    error = status = "";
    try {
      await navigate(item.page.id, item.finding);
      selected = item.key;
      await tick();
      list?.querySelector(".selected")?.scrollIntoView({block:"nearest"});
    } catch(e) { error = e instanceof Error ? e.message : String(e); }
    finally { working=false; }
  }
  async function act(item:Item, action:"dismiss-warning"|"retry-issue") {
    if (blocked) return;
    const {page,finding} = item;
    working = true;
    error = status = "";
    try {
      if (action==="retry-issue") {
        const tasks = DIRECTOR_TASKS.filter(t=>page.tasks.includes(t.id));
        const paid = tasks.filter(t=>t.description.startsWith("Paid") || t.id==="localize-raw");
        if (!confirm(["Retry page "+page.pageNumber+" with "+page.model+"?", tasks.map(t=>t.label).join(", "),
          "Model calls may incur charges.", paid.length ? "Potentially paid tasks — "+paid.map(t=>t.label).join(", ") : ""].filter(Boolean).join("\n\n"))) return;
        if (!await beforeRetry()) throw new Error("Resolve unsaved edits before retrying.");
      }
      const response = await fetch(apiBase+"/director", {method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({action,imageId:page.id,runId:page.runId,key:directorFindingKey(finding)})});
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Director action failed");
      if (action==="retry-issue") {
        retry = {id:result.runId,number:page.pageNumber};
        started(result.runId);
      } else selected = "";
      await load();
    } catch(e) { error = e instanceof Error ? e.message : String(e); await load(); }
    finally { working=false; }
  }

  function hint(f:DirectorFinding) {
    if (/duplicate/.test(f.code)) return "Compare both readings and keep the rendering that matches the original.";
    if (/glossary|consistency/.test(f.code)) return "Compare the translation with the series glossary.";
    if (/overflow|placement|outside|clip/.test(f.code)) return "Check the region bounds and font size against the original lettering.";
    return ({
      prepare:"Check page preparation and numbering.", read:"Check the region bounds and any missing lettering.",
      transcribe:"Verify the source against the original.", "raw-proofread":"Check the saved raw proofread for this page.",
      translate:"Compare the source and English with the saved proofread.", classify:"Check the region type and its style.",
      clean:"Inspect the mask and cleaned artwork.", typeset:"Check the font, size and placement.",
      check:"Compare the current page with the original and correct the reported issue."
    })[f.stage];
  }
</script>

{#if open}
  <aside aria-label="Director issues">
    <header><strong>Director issues</strong><button aria-label="Refresh issues" onclick={()=>void load()}><i class="bi bi-arrow-clockwise"></i></button>
      <button aria-label="Close issues" onclick={()=>open=false}><i class="bi bi-x-lg"></i></button></header>
    <nav aria-label="Filter issues">
      {#each ["all","blocker","warning"] as kind}
        <button aria-pressed={filter===kind} onclick={()=>filter=kind as typeof filter}>
          {kind==="all"?"All "+items.length:kind==="blocker"?"Blockers "+counts.blockers:"Warnings "+counts.warnings}
        </button>
      {/each}
    </nav>
    <div class="move">
      <button aria-label="Previous issue" disabled={busy||working||!visible.length||index===0} onclick={()=>locate(visible[index<0?visible.length-1:index-1])}>← Prev</button>
      <small>{index<0?visible.length+" issues":(index+1)+" of "+visible.length}</small>
      <button aria-label="Next issue" disabled={busy||working||index+1>=visible.length} onclick={()=>locate(visible[index+1])}>Next →</button>
    </div>
    {#if error||loadError}<p role="alert">{error||loadError}</p>{/if}
    {#if data.active||status||retry}<p role="status">{data.active?.message || status || "Starting retry…"}</p>{/if}
    <div class="queue" bind:this={list}>
      {#each visible as item,i (item.key)}
        {@const f=item.finding}
        {@const page=item.page}
        {#if !i || visible[i-1].page.id!==page.id || visible[i-1].finding.severity!==f.severity}
          <h4>Page {page.pageNumber} · {f.severity==="warning"?"Warnings":"Blockers"}</h4>
        {/if}
        <article class:selected={item.key===selected} class:warning={f.severity==="warning"}>
          <button class="summary" aria-expanded={item.key===selected} disabled={busy||working} onclick={()=>locate(item)}>
            <small><i class="bi {f.severity==='warning'?'bi-exclamation-triangle':'bi-x-octagon'}"></i> {f.stage.replaceAll("-"," ")} {f.lineId?" · Region "+f.lineId.slice(0,6):""}</small>
            {f.message}
          </button>
          {#if item.key===selected}
            <div class="details">
              <p>{hint(f)}</p>
              {#if line}
                {#if preview}
                  <div class="pair">
                    <figure><img src={preview.raw} alt="Original region"/><figcaption>Original</figcaption></figure>
                    <figure><img src={preview.rendered} alt="Rendered region"/><figcaption>Current</figcaption></figure>
                  </div>
                {:else}<small>{data.active?"Preview paused during run":unavailable||!line.placed?"Preview unavailable":"Loading preview…"}</small>{/if}
                <div><small>Source</small><p>{line.source || "—"}</p></div>
                <div><small>English</small><p>{line.body || "—"}</p></div>
              {:else if f.lineId}<small>Region no longer available. Review the page instead.</small>{/if}
              {#if f.evidence}<details><summary>Evidence</summary><p>{f.evidence}</p></details>{/if}
              <div class="actions">
                <button disabled={working||busy} onclick={()=>locate(item)}>Locate</button>
                <button disabled={!page.runId} onclick={()=>viewLog(page.id,page.runId!,f)}>View log</button>
                {#if f.severity==="warning"}<button disabled={blocked} onclick={()=>act(item,"dismiss-warning")}>Dismiss warning</button>{/if}
                {#if canRetry}<button class="retry" disabled={blocked||!page.runId||!page.model||!page.tasks.length} onclick={()=>act(item,"retry-issue")}>Retry page</button>{/if}
              </div>
              {#if !page.runId||!page.model}<small>Original run settings unavailable. Choose a model in Director.</small>{/if}
            </div>
          {/if}
        </article>
      {:else}
        <p class="empty">{!loaded?"Loading issues…":filter==="all"?"No issues to review.":"No matching issues."}</p>
      {/each}
    </div>
  </aside>
{/if}

<style>
  aside{width:clamp(266px,23vw,354px);flex:none;min-height:0;display:flex;flex-direction:column;gap:9px;padding:12px 10px 0;background:var(--hud-bg);color:var(--hud-text);border-right:1px solid var(--hud-line);font-size:13px;overflow:auto}
  header,nav,.move,.actions{display:flex;align-items:center;gap:5px}
  header strong{flex:1;font-size:14px}
  button{border:1px solid var(--hud-line);border-radius:6px;background:var(--hud-btn-bg);font:inherit;font-size:12px;color:inherit;cursor:pointer;padding:5px 8px}
  button:hover:not(:disabled),button[aria-pressed=true],.retry{background:color-mix(in srgb,#71adff 18%,var(--hud-bg));border-color:#6699cd}
  button:disabled{cursor:default;opacity:.55}
  nav button{flex:1;padding:6px 1px;white-space:nowrap}
  .move{justify-content:space-between}
  .queue{overflow:auto;min-height:100px;flex:1;padding:0 3px 18px 0;scrollbar-width:thin;overscroll-behavior:contain}
  h4{font-size:12px;margin:12px 0 6px}
  h4:first-child{margin-top:0}
  article{border:1px solid var(--hud-line);border-left:3px solid #db776d;border-radius:7px;margin-bottom:6px;overflow-wrap:anywhere}
  article.warning{border-left-color:#d6a545}
  .selected{background:color-mix(in srgb,#71adff 7%,var(--hud-bg))}
  .summary{width:100%;background:none;border:none;display:grid;text-align:left;gap:4px;font-size:13px;padding:9px;line-height:1.4}
  .summary small{text-transform:capitalize}
  .details{padding:0 9px 10px;display:grid;gap:10px;line-height:1.4}
  .pair{display:grid;grid-template-columns:1fr 1fr;gap:5px}
  figure{margin:0;min-width:0;text-align:center}
  img{display:block;width:100%;height:112px;object-fit:contain;background:#141820;border-radius:4px}
  small,figcaption,.empty{font-size:12px;color:var(--hud-muted)}
  p{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
  p[role=alert]{color:#e88577}
  summary{cursor:pointer}
  .actions{flex-wrap:wrap}
  @media(max-width:960px){
    aside{box-sizing:border-box;grid-column:1/-1;width:100%;height:100%;border-bottom:1px solid var(--hud-line);padding:6px 9px;gap:4px;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:auto auto;grid-auto-rows:auto}
    .queue,nav,aside>p{grid-column:1/-1}
    header,.move{gap:2px}
    header button,.move button{padding:4px}
    .move{grid-column:2;grid-row:1}
    header strong{font-size:12px}
    .queue{min-height:70px}
  }
</style>
