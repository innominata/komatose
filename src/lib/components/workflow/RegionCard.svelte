<script lang="ts">
  import { originLabel } from "$lib/textOrigin";
  import { glossaryCharacters, characterLabel, resolveCharacter, type CharacterAssignment } from '$lib/characters';
  import "./studio-controls.css";
  import TranscriptionDecisionView from "../TranscriptionDecision.svelte";
  import type { TranscriptionDecision } from "$lib/decider";
  import type { Snippet } from "svelte";
  import { collapseSuggestions, isSourceSuggestion } from "$lib/regionAi";
  import { compactSuggestionReason } from "$lib/suggestionReason";
  import SourceRomanization from "../SourceRomanization.svelte";
  import SfxHints from "../SfxHints.svelte";
  import { sfxEnglishChoices } from "$lib/sfx";
  import GlossaryChips from "../GlossaryChips.svelte";
  import { breakAtSpace, formatLettering, glossaryNames, sentenceCase } from "$lib/letteringBreaks";
  import CharacterEntryPanel from "../CharacterEntryPanel.svelte";
  import {
    type GlossaryTerm,
    type LineRow,
  } from "$lib/types";
  import { builtinRegionKinds, regionKindOptions, type RegionKind } from "$lib/regionCatalog";
  import { DIRECTOR_UNRESOLVED_HINT } from "$lib/directorNotes";

  export type RegionSuggestion = {
    id: string;
    line_id: string;
    kind: string;
    body: string;
    translation?: string;
    reason?: string;
    state: string;
    base_revision?: number;
  };

  let {
    line,
    index,
    pageIndex,
    sourceLabel,
    japanese = false,
    canEdit,
    canChangeType,
    busy,
    aiRunning,
    selected,
    suggestions,
    overflow = false,
    decision,
    decisionStale = false,
    directorNote,
    glossary = [],
    speaker,
    onassigncharacter,
    regionKinds = builtinRegionKinds(),
    color = "#2de2c5",
    dimensions = "",
    onselect,
    onactions,
    onsettype,
    onedit,
    ontextdrop,
    onreview,
    onrevise,
    onenquire,
    onapprove,
    onsuggest,
    ondecide,
    onreaddrawing,
    children,
  }: {
    line: LineRow;
    index: number;
    pageIndex: number;
    sourceLabel: string;
    japanese?: boolean;
    canEdit: boolean;
    canChangeType: boolean;
    busy: boolean;
    aiRunning: boolean;
    selected: boolean;
    suggestions: RegionSuggestion[];
    overflow?: boolean;
    decision?: TranscriptionDecision;
    decisionStale?: boolean;
    /** Director could not apply the saved proofread to this region; why, while current. */
    directorNote?: string;
    glossary?: GlossaryTerm[];
    speaker?: CharacterAssignment;
    onassigncharacter?: (line: LineRow, characterId: string | null) => void;
    regionKinds?: RegionKind[];
    color?: string;
    dimensions?: string;
    onselect: (id: string, origin: "list") => void;
    onactions: (event: MouseEvent, imageId: string, lineId: string) => void;
    onsettype: (line: LineRow, type: string) => void;
    onedit: (line: LineRow, patch: Record<string, unknown>) => void;
    /** Text dropped on the card outside its fields; the page decides source or English. */
    ontextdrop?: (line: LineRow, text: string) => void;
    onreview: (line: LineRow) => void;
    onrevise: (line: LineRow) => void;
    onenquire: (line: LineRow) => void;
    onapprove: (line: LineRow) => void;
    onsuggest: (line: LineRow) => void;
    ondecide: (
      id: string,
      decision: "accept" | "reject",
      force?: boolean,
      english?: string,
    ) => void;
    onreaddrawing?: (
      line: LineRow,
      image: string,
      signal: AbortSignal,
    ) => Promise<{ source: string }>;
    children?: Snippet<[Snippet]>;
  } = $props();
  const shown = $derived(collapseSuggestions(suggestions));
  /** Sound-effect English like "soft/float" is offered one alternative per button. */
  function englishChoices(suggestion: (typeof shown)[number]) {
    if (suggestion.kind === "source-review") return sfxEnglishChoices(suggestion.body, suggestion.translation ?? "", line.lineType);
    if (isSourceSuggestion(suggestion.kind)) return [];
    return sfxEnglishChoices(line.source ?? "", suggestion.body, line.lineType);
  }
  const distinctSourceReadings = $derived(shown.filter((item) => isSourceSuggestion(item.kind)).length);
  let textDrop = $state(false);
  function acceptsTextDrop(e: DragEvent) {
    const types = e.dataTransfer?.types ?? [];
    return !!ontextdrop && canEdit && !busy && line.sourceState !== "ignored" &&
      types.includes("text/plain") && !types.includes("Files");
  }
  /** A reformat keeps the words, so the English keeps its origin. */
  function keepOrigin() {
    return line.bodyBy ? { bodyBy: line.bodyBy } : {};
  }
</script>

{#snippet suggestionList()}
  {#each shown as suggestion}
    {@const choices = englishChoices(suggestion)}
    <div class="sugg suggestion">
      <div class="sugg-head">
        <strong
          >{isSourceSuggestion(suggestion.kind)
            ? "Source"
            : suggestion.kind === "proofread"
              ? "Proofreading model"
              : suggestion.kind === "revise"
                ? "English revision"
                : suggestion.kind} suggestion</strong
        >
        {#if suggestion.reason}<small>{compactSuggestionReason(suggestion.reason)}</small>{/if}
      </div>
      <p lang={isSourceSuggestion(suggestion.kind) ? "ja" : undefined}>{suggestion.body || "No text returned"}</p>
      {#if isSourceSuggestion(suggestion.kind)}
        <SourceRomanization text={suggestion.body} />
      {/if}
      {#if suggestion.translation}
        <p class="sugg-en">{suggestion.translation}</p>
      {/if}
      {#if suggestion.base_revision != null && suggestion.base_revision !== line.revision}
        <p class="warning">The region changed since this suggestion. Accepting replaces the current draft.</p>
      {/if}
      <div class="btn-row">
        {#if choices.length}
          {#each choices as choice (choice)}<button
              class="small accent"
              disabled={!canEdit || !suggestion.body.trim()}
              title={isSourceSuggestion(suggestion.kind) ? `Use source & “${choice}”` : `Use “${choice}”`}
              onclick={() => ondecide(suggestion.mergedIds[0], "accept", false, choice)}
              >Use {choice}</button
            >{/each}
        {:else}<button
          class="small accent"
          disabled={!canEdit || !suggestion.body.trim()}
          onclick={() => ondecide(suggestion.mergedIds[0], "accept")}
          >{suggestion.translation ? "Use source & English" : "Use this version"}</button
        >{/if}<button class="small ghost" disabled={!canEdit} onclick={() => { for (const id of suggestion.mergedIds) ondecide(id, "reject"); }}>Reject</button>
      </div>
    </div>
  {/each}
{/snippet}

<article
  class="wf-ui rcard"
  id={`region-card-${line.id}`}
  class:selected
  data-find="region-card"
  style={`--c:${color}`}
  onfocusin={(e) => {
    if (!selected && (e.target as HTMLElement).matches("textarea, input, select")) onselect(line.id, "list");
  }}
  role="group"
  aria-label={`Bilingual region ${index + 1}${overflow ? ", text overflow" : ""}`}
  oncontextmenu={(e) => onactions(e, line.imageId!, line.id)}
  class:text-drop={textDrop}
  ondragover={(e) => {
    // A drop into the source or English box inserts at the caret, as any text field does.
    if (!acceptsTextDrop(e) || (e.target as HTMLElement).closest("textarea, input")) { textDrop = false; return; }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    textDrop = true;
  }}
  ondragleave={(e) => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) textDrop = false;
  }}
  ondrop={(e) => {
    textDrop = false;
    if (!acceptsTextDrop(e) || (e.target as HTMLElement).closest("textarea, input")) return;
    const text = e.dataTransfer?.getData("text/plain") ?? "";
    if (!text.trim()) return;
    e.preventDefault();
    ontextdrop?.(line, text);
  }}
>
  <header>
    <div class="type-col">
      <select
        class="type-pick"
        aria-label="Region type"
        title="Region type"
        data-find="region-type"
        value={line.lineType}
        disabled={!canChangeType}
        onchange={(e) => onsettype(line, e.currentTarget.value)}
        >{#each regionKindOptions(regionKinds, line.lineType) as t}<option value={t.id}>{t.label}</option
          >{/each}</select
      >
      {#if dimensions}<span class="dims" data-find="region-size">{dimensions}</span>{/if}
    </div>
    <span class="muted small">{line.ocrConfidence == null ? "Image / manual source" : `OCR ${Math.round(line.ocrConfidence * 100)}%`}</span>
    <span class="spacer"></span>
    <button type="button" class="rid" onclick={() => onselect(line.id, "list")}>#{pageIndex}</button>
    <button class="icon-btn" aria-label="Region actions" title="Region actions" data-find="region-actions" onclick={(e) => onactions(e, line.imageId!, line.id)}><i class="bi bi-three-dots" aria-hidden="true"></i></button>
  </header>
  {#if onassigncharacter}
    <label class="speaker-pick">Speaker<select aria-label="Region speaker" value={speaker?.characterId ?? ''} disabled={!canEdit || busy}
      onchange={e => onassigncharacter?.(line, e.currentTarget.value || null)}>
      <option value="">Unknown / unassigned</option>
      {#if speaker && !glossaryCharacters(glossary).some(character => character.id === speaker.characterId)}
        <option value={speaker.characterId}>{characterLabel(resolveCharacter(speaker, glossary))} (removed from glossary)</option>
      {/if}
      {#each glossaryCharacters(glossary) as character (character.id)}<option value={character.id}>{characterLabel(character)}</option>{/each}
    </select></label>
  {/if}
  {#if directorNote}
    <div class="alert attn" data-find="director-unresolved" title={directorNote}><i class="bi bi-robot" aria-hidden="true"></i> {DIRECTOR_UNRESOLVED_HINT}</div>
  {/if}
  {#if line.sourceState === "ignored"}
    <div class="alert muted"><i class="bi bi-slash-circle" aria-hidden="true"></i> Ignored{line.ignoreReason ? `: ${line.ignoreReason}` : ""}</div>
  {/if}
  {#if !(line.source ?? "").trim() && distinctSourceReadings > 1}
    <div class="alert attn"><i class="bi bi-signpost-split" aria-hidden="true"></i> The readers disagree. Pick a reading below, or ask for an Review Transcription.</div>
  {/if}
  {#if overflow}
    <div class="alert bad" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> Text overflow · lettering does not fit at the minimum size</div>
  {/if}
  <div class="field">
    <div class="field-head">
      <span class="flabel">{sourceLabel}</span>
      {#if originLabel(line.sourceBy)}<span class="origin" data-find="source-origin" title="Who wrote this source">{originLabel(line.sourceBy)}</span>{/if}
      <button
        class="small"
        disabled={!canEdit || busy || aiRunning || !line.placed || line.sourceState === "ignored"}
        data-find="ai-review"
        title="Independent readings from your transcription reviewers"
        onclick={() => onreview(line)}><i class="bi bi-people" aria-hidden="true"></i> Review Transcription</button
      >
    </div>
    <textarea
      aria-label={sourceLabel}
      data-undo-key={`source-${line.id}`}
      rows="2"
      lang={japanese ? "ja" : "ko"}
      placeholder="Type or pick a reading"
      value={line.source ?? ""}
      disabled={!canEdit}
      oninput={(e) =>
        onedit(line, {
          source: e.currentTarget.value,
          sourceState: e.currentTarget.value.trim() ? "read" : "unreadable",
        })}
    ></textarea>
    <SourceRomanization text={line.source ?? ""} />
    <div class="helpers">
      {#key line.id}
        <div data-find={japanese ? "kana" : "hangul"} class="kana-wrap">
          <CharacterEntryPanel
            lang={japanese ? "japanese" : "korean"}
            source={line.source ?? ""}
            {glossary}
            canEdit={canEdit && !busy && line.sourceState !== "ignored"}
            onapply={(text) =>
              onedit(line, {
                source: text,
                sourceState: text.trim() ? "read" : "unreadable",
              })}
            onreadDrawing={onreaddrawing ? (image, signal) => onreaddrawing(line, image, signal) : undefined}
          />
        </div>
      {/key}
      <GlossaryChips source={line.source ?? ""} english={line.body} terms={glossary} />
      <SfxHints source={line.source ?? ""} current={line.body} disabled={!canEdit} onpick={(meaning) => onedit(line, { body: meaning })} />
    </div>
  </div>
  <div class="field">
    <div class="field-head">
      <label class="flabel" for={`english-${line.id}`}>English</label>
      {#if originLabel(line.bodyBy)}<span class="origin" data-find="english-origin" title="Who wrote this English">{originLabel(line.bodyBy)}</span>{/if}
      <span class="head-actions">
      <button class="small" data-find="sentence-case" aria-label="Sentence case" disabled={!canEdit || !line.body.trim()}
        title="Re-case the text: lowercase everything except the start of each sentence, the word I and glossary names."
        onclick={() => {
          const next = sentenceCase(line.body, glossaryNames(glossary));
          if (next !== line.body) onedit(line, { body: next, ...keepOrigin() });
        }}><i class="bi bi-type" aria-hidden="true"></i> Aa</button>
      <button class="small" data-find="format-english" disabled={!canEdit || !line.body.trim()}
        title="Break the line after every , . ? ! and remove double quotes and extra spaces. Tip: Ctrl-click a space in the text to break there."
        onclick={() => {
          const next = formatLettering(line.body);
          if (next !== line.body) onedit(line, { body: next, ...keepOrigin() });
        }}><i class="bi bi-text-paragraph" aria-hidden="true"></i> Format</button>
      <button
        class="small"
        disabled={!canEdit || busy || aiRunning || line.sourceState === "ignored" || !(line.source ?? "").trim()}
        data-find="revise"
        title={(line.source ?? "").trim() ? undefined : "Needs source first"}
        onclick={() => onrevise(line)}><i class="bi bi-magic" aria-hidden="true"></i> Review Translation</button
      >
      </span>
    </div>
    <textarea
      id={`english-${line.id}`}
      aria-label="English"
      rows="3"
      placeholder={(line.source ?? "").trim() ? "Translate, or type English" : "Needs source first"}
      value={line.body}
      disabled={!canEdit}
      title="Ctrl-click a space to break the line there"
      oninput={(e) => onedit(line, { body: e.currentTarget.value })}
      onclick={(e) => {
        // Ctrl-click (Cmd-click on a Mac) a space: break the line there, dropping the space.
        if (!(e.ctrlKey || e.metaKey) || !canEdit) return;
        const area = e.currentTarget;
        const result = breakAtSpace(area.value, area.selectionStart);
        if (!result) return;
        e.preventDefault();
        area.value = result.text;
        area.setSelectionRange(result.caret, result.caret);
        onedit(line, { body: result.text });
      }}
    ></textarea>
  </div>
  <div class="btn-row wrap">
    <button class="primary" disabled={!canEdit || !line.body.trim()} data-find="approve-next" onclick={() => onapprove(line)}
      ><i class="bi bi-check2" aria-hidden="true"></i> Approve &amp; next</button
    ><button disabled={!canEdit} data-find="needs-work" onclick={() => onedit(line, { status: "needs_work" })}>Needs work</button
    ><button
      class="ghost"
      disabled={!canEdit || busy || aiRunning || line.sourceState === "ignored"}
      data-find="suggest-alt"
      onclick={() => onsuggest(line)}>Suggest alternative</button
    ><button class="ghost" disabled={!canEdit || busy} onclick={() => onenquire(line)} data-find="enquire"
      ><i class="bi bi-chat-dots" aria-hidden="true"></i> Enquire</button
    >
  </div>
  {#if decision}<TranscriptionDecisionView {decision} stale={decisionStale || decision.bounds !== JSON.stringify([line.imageId, line.x, line.y, line.w, line.h]) || decision.sourceRevision !== line.revision} />{/if}
  {#if children}
    {@render children(suggestionList)}
  {:else}
    {@render suggestionList()}
  {/if}
</article>

<style>
  .rcard.text-drop { outline: 3px solid var(--hud-teal-ink, #3fc2a4); outline-offset: -3px; }
  .rcard {
    margin: 8px;
    border: 1px solid var(--hud-line);
    border-radius: 12px;
    background: var(--hud-bg-2);
    padding: 10px;
    display: grid;
    gap: 10px;
    box-shadow: 0 4px 18px rgba(0, 0, 0, 0.35);
  }
  header { display: flex; align-items: center; gap: 8px; }
  .type-col { display: grid; justify-items: start; gap: 2px; }
  .speaker-pick { display: flex; align-items: center; gap: 8px; margin: 6px 0; font-size: 12px; color: var(--hud-muted); }
  .speaker-pick select { flex: 1; min-width: 0; }
  .type-pick { width: auto; border-left: 4px solid var(--c); padding: 3px 6px; font-size: 12px; }
  .dims { color: var(--hud-muted); font-size: 11px; line-height: 1.2; padding-left: 4px; }
  .muted { color: var(--hud-muted); }
  .small { font-size: 11.5px; }
  .spacer { flex: 1; }
  .rid { border: 0; background: none; padding: 0 2px; color: var(--hud-muted); font-size: 11px; }
  .rid:hover { color: var(--hud-teal-ink); }
  .icon-btn { border: 0; background: transparent; color: var(--hud-muted); padding: 3px 5px; border-radius: 4px; }
  .icon-btn:hover:not(:disabled) { color: var(--hud-text); background: var(--hud-hover); }
  .alert { display: flex; gap: 7px; align-items: flex-start; padding: 6px 8px; border-radius: 4px; font-size: 12px; }
  .alert.attn { background: rgba(245, 184, 92, 0.12); color: #f8d49c; }
  .alert.bad { background: rgba(255, 93, 115, 0.12); color: #ffb3bf; }
  .alert.muted { background: var(--hud-hover); }
  .field { display: grid; gap: 5px; }
  .field-head { display: flex; align-items: center; justify-content: space-between; }
  .head-actions { display: inline-flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
  .flabel { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--hud-muted); margin: 0; }
  /* Who wrote the text: a model's name, or Manual. Sits beside the field's name. */
  .origin { margin: 0 auto 0 7px; padding: 0 6px; border: 1px solid var(--hud-line, rgba(255, 255, 255, 0.14)); border-radius: 9px;
    font-size: 11px; line-height: 16px; color: var(--hud-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 55%; }
  .helpers { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .kana-wrap { width: 100%; }
  .btn-row { display: flex; gap: 6px; align-items: center; }
  .btn-row.wrap { flex-wrap: wrap; }
  button.accent { color: var(--hud-teal-ink); border-color: rgba(45, 226, 197, 0.45); }
  .sugg {
    border-left: 3px solid #f5b85c;
    background: rgba(245, 184, 92, 0.06);
    padding: 8px 10px;
    border-radius: 0 4px 4px 0;
    display: grid;
    gap: 5px;
  }
  .sugg-head { display: flex; justify-content: space-between; gap: 8px; }
  .sugg-head small { color: var(--hud-muted); font-size: 11px; text-align: right; white-space: pre-line; }
  .sugg p { margin: 0; white-space: pre-wrap; color: var(--hud-text); }
  .sugg .sugg-en { color: var(--hud-suggestion-en); }
</style>
