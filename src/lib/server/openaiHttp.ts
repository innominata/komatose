import type { RequestPreset } from '../managedModels';
import type { ModelGeneration } from '../modelRegistry';
import { acquireModelUse } from './modelUsage';
import { ensureManagedModel, managedNeedsStart } from './managedModels';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fitMessageImages } from './imageLimits';
import { appendJobLog, jobContext, sanitizeLlmMessages, summarizeModelOutput } from './jobs';
import { redactSecret } from './envKeyPolicy';

export type HttpProfile = 'llamacpp' | 'openai';

export type AssistantHttpConfig = {
	baseUrl: string;
	apiKey: string;
	model: string;
	profile: HttpProfile;
	rowId?: string;
	apiKeyEnv?: string;
	requestPreset?: RequestPreset;
	/** Reasoning level and output budget set on the model card. */
	generation?: ModelGeneration;
	requireApiKey?: boolean;
	managed?: boolean;
};

const store = new AsyncLocalStorage<AssistantHttpConfig | undefined>();

/** OpenAI SDK treats `https://api.deepseek.com` as having `/v1`; our fetch path does not. */
export function openaiCompatibleBaseUrl(raw: string, fallback = 'https://api.openai.com/v1'): string {
	let url = (raw || '').trim().replace(/\/+$/, '');
	if (!url) url = fallback.replace(/\/+$/, '');
	if (!/\/v\d+$/i.test(url)) url = `${url}/v1`;
	return url;
}

export function missingApiKeyMessage(envName: string): string {
	return `${envName} is not set. Put the secret in .env; Admin stores the variable name only.`;
}

const JSON_OBJECT_FORMAT = { type: 'json_object' } as const;

/** DeepSeek and many clones reject OpenAI `json_schema`; they accept `json_object`. llama.cpp keeps the schema. */
export function compatResponseFormat(schema: unknown, profile: HttpProfile): unknown | undefined {
	if (schema == null) return undefined;
	if (profile === 'llamacpp') return schema;
	if (typeof schema === 'object' && schema && (schema as { type?: string }).type === 'json_schema') {
		return JSON_OBJECT_FORMAT;
	}
	return schema;
}

/**
 * JSON mode without a schema (DeepSeek and most OpenAI clones) only promises some JSON
 * object: the model has to guess the field names. DeepSeek Flash invented "boxes" and
 * "bbox" and echoed "type": "json_object" back, so Director rejected every reply.
 * When the schema cannot be sent as a response format, it goes in the prompt instead.
 */
export function withSchemaInstructions(messages: ChatMessage[], schema: unknown): ChatMessage[] {
	const inner = schema && typeof schema === 'object'
		? ((schema as { json_schema?: { schema?: unknown } }).json_schema?.schema ?? schema)
		: undefined;
	if (!inner) return messages;
	const note = `Respond with only one JSON object that validates against this JSON Schema. Use exactly these property names and nesting; add no other fields and no prose:\n${JSON.stringify(inner)}`;
	const index = messages.map((m) => m.role).lastIndexOf('user');
	if (index < 0) return [...messages, { role: 'user', content: note }];
	return messages.map((message, i) => {
		if (i !== index) return message;
		if (typeof message.content === 'string') return { ...message, content: `${message.content}\n\n${note}` };
		return { ...message, content: [...message.content, { type: 'text' as const, text: note }] };
	});
}

export function responseFormatRejected(status: number, body: string): boolean {
	if (status !== 400) return false;
	return /response_format/i.test(body) || /unavailable now/i.test(body);
}

/**
 * Some hosts fix the sampling temperature (Subquadratic answers "'temperature'
 * must be 1"; OpenAI reasoning models accept only the default). Returns what
 * to retry with: the value the host named, or null to leave temperature out.
 * Undefined when the error is not about temperature.
 */
export function temperatureRejected(status: number, body: string): { value: number | null } | undefined {
	if (status !== 400 || !/temperature/i.test(body)) return undefined;
	if (!/unsupported|must be|not supported|only the default|invalid/i.test(body)) return undefined;
	const named =
		/temperature'?"?\s+must be\s+(-?\d+(?:\.\d+)?)/i.exec(body) ?? /only the default \((-?\d+(?:\.\d+)?)\)/i.exec(body);
	return { value: named ? Number(named[1]) : null };
}

/** Temperatures a host insisted on, by base URL and model, so later calls send it first time. */
const fixedTemperatures = new Map<string, number | null>();

export function isDeepSeekHost(baseUrl: string): boolean {
	try {
		return /deepseek/i.test(new URL(baseUrl).hostname);
	} catch {
		return /deepseek/i.test(baseUrl);
	}
}

/** DeepSeek JSON + max_tokens 8192 never returns; 4096 returns. Do not raise this. */
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 4096;

export function openaiMaxTokens(baseUrl: string, requested?: number): number {
	const n = requested ?? 8192;
	if (!isDeepSeekHost(baseUrl)) return n;
	return Math.min(n, DEEPSEEK_MAX_OUTPUT_TOKENS);
}
/**
 * Tencent TokenHub (hy4 and the other hosted models). hy4 thinks by default and
 * its hidden reasoning shares max_tokens: on a one-bubble Proofread Raw it looped
 * through all 6000 tokens and returned no answer. `thinking: {type: "disabled"}`
 * answered the same request in 247 tokens.
 */
export function isTencentTokenHubHost(baseUrl: string): boolean {
	try {
		return /(^|\.)tencent(cloud)?maas\.com$/i.test(new URL(baseUrl).hostname);
	} catch {
		return /tencent(cloud)?maas\.com/i.test(baseUrl);
	}
}

export function openaiThinking(
	baseUrl: string,
	jsonMode: boolean,
	thinking: boolean,
	imageRequest = false,
): { type: 'enabled' | 'disabled' } | undefined {
	if (!isDeepSeekHost(baseUrl) && !isTencentTokenHubHost(baseUrl)) return undefined;
	// Both default thinking ON when the field is omitted. Hidden CoT shares max_tokens
	// with the visible reading, so a balloon review comes back as a few leftover words.
	if (imageRequest || jsonMode || !thinking) return { type: 'disabled' };
	return { type: 'enabled' };
}

export function isFireworksHost(baseUrl: string): boolean {
	try {
		return /(^|\.)fireworks\.ai$/i.test(new URL(baseUrl).hostname);
	} catch {
		return /fireworks\.ai/i.test(baseUrl);
	}
}

/**
 * DeepSeek served by Fireworks (V3.2, V4, V4.1) thinks by default, and the
 * hidden reasoning shares max_tokens: a Proofread Raw spent all 12000 tokens
 * thinking and returned no answer. Fireworks turns it off with
 * `reasoning_effort: "none"`, not DeepSeek's own `thinking` field.
 */
export function fireworksReasoningEffort(
	baseUrl: string,
	model: string,
	jsonMode: boolean,
	thinking: boolean,
	imageRequest = false,
): 'none' | undefined {
	if (!isFireworksHost(baseUrl) || !/deepseek/i.test(model)) return undefined;
	return imageRequest || jsonMode || !thinking ? 'none' : undefined;
}

/**
 * Qwen4's chat template accepts only xhigh, high, low and off, and answers anything else
 * (the app's none and medium among them) with a 500. The app's levels map onto those.
 */
export function qwen4Effort(level: string): 'off' | 'low' | 'high' | 'xhigh' {
	if (level === 'none' || level === 'off') return 'off';
	if (level === 'low') return 'low';
	if (level === 'max' || level === 'xhigh') return 'xhigh';
	return 'high';
}
const isQwen4 = (model: string) => /qwen-?4/i.test(model);

/**
 * The fields that set how much a model thinks. With no level on the model card
 * the app decides: thinking off for images and JSON on hosts that would
 * otherwise spend the output budget on it. A level on the card is sent as-is,
 * in the field each kind of host reads.
 */
export function reasoningFields(
	cfg: Pick<AssistantHttpConfig, 'baseUrl' | 'model' | 'profile' | 'requestPreset' | 'generation'>,
	opts: { jsonMode: boolean; thinking: boolean; imageRequest: boolean },
): Record<string, unknown> {
	const level = cfg.generation?.reasoning;
	if (!level) {
		const out: Record<string, unknown> = {};
		if (cfg.profile === 'llamacpp' && cfg.requestPreset === 'qwen-thinking')
			out.chat_template_kwargs = isQwen4(cfg.model)
				? { enable_thinking: opts.thinking, reasoning_effort: qwen4Effort(opts.thinking ? 'medium' : 'none') }
				: { enable_thinking: opts.thinking, reasoning_effort: opts.thinking ? 'medium' : 'none' };
		const think = openaiThinking(cfg.baseUrl, opts.jsonMode, opts.thinking, opts.imageRequest);
		if (think) out.thinking = think;
		const effort = fireworksReasoningEffort(cfg.baseUrl, cfg.model, opts.jsonMode, opts.thinking, opts.imageRequest);
		if (effort) out.reasoning_effort = effort;
		return out;
	}
	const effective = opts.thinking === false ? 'none' : level;
	if (isDeepSeekHost(cfg.baseUrl) || isTencentTokenHubHost(cfg.baseUrl))
		return { thinking: { type: effective === 'none' ? 'disabled' : 'enabled' } };
	if (cfg.profile === 'llamacpp')
		return { chat_template_kwargs: { enable_thinking: effective !== 'none', reasoning_effort: isQwen4(cfg.model) ? qwen4Effort(effective) : effective } };
	return { reasoning_effort: effective };
}

/** The task's own output budget, raised to the model card's minimum. */
export function requestedMaxTokens(cfg: Pick<AssistantHttpConfig, 'generation'>, requested?: number): number {
	return Math.max(requested ?? 8192, cfg.generation?.minOutputTokens ?? 0);
}

type ChatContent =
	| string
	| Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: ChatContent };

export function messagesHaveImages(messages: ChatMessage[]): boolean {
	return messages.some(
		(m) =>
			Array.isArray(m.content) &&
			m.content.some((part) => part.type === 'image_url' && Boolean(part.image_url?.url)),
	);
}

function textFromContent(content: ChatMessage['content']): string {
	if (typeof content === 'string') return content.trim();
	return content
		.filter((part) => part.type === 'text')
		.map((part) => part.text)
		.join('\n')
		.trim();
}

/** DeepSeek vision accepts images on user turns only. Official examples omit a system role. */
export function deepSeekVisionMessages(messages: ChatMessage[]): ChatMessage[] {
	if (!messagesHaveImages(messages)) return messages;
	const system = messages
		.filter((m) => m.role === 'system')
		.map((m) => textFromContent(m.content))
		.filter(Boolean)
		.join('\n\n');
	const out: ChatMessage[] = [];
	let prepended = false;
	for (const message of messages) {
		if (message.role === 'system') continue;
		if (message.role === 'user' && system && !prepended) {
			prepended = true;
			if (Array.isArray(message.content)) {
				const parts = message.content.map((part) => ({ ...part }));
				const textIdx = parts.findIndex((part) => part.type === 'text');
				const textPart = parts[textIdx];
				if (textPart?.type === 'text') {
					const current = textPart.text ?? '';
					parts[textIdx] = { type: 'text', text: `${system}\n\n${current}`.trim() };
				} else {
					parts.unshift({ type: 'text', text: system });
				}
				out.push({ role: 'user', content: parts });
				continue;
			}
			out.push({ role: 'user', content: `${system}\n\n${message.content}`.trim() });
			continue;
		}
		out.push(message);
	}
	return out;
}

function assistantText(message: {
	content?: string | Array<{ text?: string }>;
	reasoning_content?: string;
} | undefined): string {
	const content = message?.content;
	const asText =
		typeof content === 'string'
			? content
			: Array.isArray(content)
				? content.map((c) => c.text || '').join('\n')
				: '';
	return asText.trim();
}

export function withAssistantHttp<T>(cfg: AssistantHttpConfig | undefined, fn: () => T): T {
	const run = (): T => {
		const release = cfg?.rowId ? acquireModelUse(cfg.rowId, jobContext()?.jobId, cfg.managed) : () => {};
		try {
			const result = store.run(cfg, fn);
			if (result && typeof (result as unknown as Promise<unknown>).then === 'function') return Promise.resolve(result).finally(release) as T;
			release();
			return result;
		} catch (error) { release(); throw error; }
	};
	if (cfg?.managed && cfg.rowId && managedNeedsStart(cfg.rowId)) return ensureManagedModel(cfg.rowId).then(run) as T;
	return run();
}

export function currentAssistantHttp(): AssistantHttpConfig | undefined {
	return store.getStore();
}

export async function openaiChatCompletions(
	messages: ChatMessage[],
	opts: {
		config: AssistantHttpConfig;
		abort?: AbortSignal;
		schema?: unknown;
		temperature?: number;
		maxTokens?: number;
		thinking?: boolean;
		timeoutMs?: number;
	},
): Promise<string> {
	const cfg = opts.config;
	if (cfg.requireApiKey !== false && !cfg.apiKey) throw new Error(missingApiKeyMessage(cfg.apiKeyEnv || 'API key'));
	const url = `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`;
	const thinking = opts.thinking !== false;
	// Tall webtoon pages exceed what vision APIs accept (DeepSeek: 8192 px a side).
	messages = await fitMessageImages(messages);
	const imageRequest = messagesHaveImages(messages);
	const maxTokens = openaiMaxTokens(cfg.baseUrl, requestedMaxTokens(cfg, opts.maxTokens));
	let outgoing =
		isDeepSeekHost(cfg.baseUrl) && imageRequest ? deepSeekVisionMessages(messages) : messages;
	let format = compatResponseFormat(opts.schema, cfg.profile);
	let droppedFormat = false;
	const temperatureKey = `${cfg.baseUrl.replace(/\/$/, '')}|${cfg.model}`;
	let retriedTemperature = false;
	// The schema did not survive as a response format: state it in the prompt.
	if (opts.schema && format !== opts.schema) outgoing = withSchemaInstructions(outgoing, opts.schema);

	const request = sanitizeLlmMessages(outgoing);
	const started = Date.now();
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 10 * 60 * 1000);
	const onAbort = () => ctrl.abort();
	try {
		if (opts.abort?.aborted) throw new Error('Cancelled');
		opts.abort?.addEventListener('abort', onAbort, { once: true });
		for (;;) {
			if (opts.abort?.aborted) throw new Error('Cancelled');
			const body: Record<string, unknown> = {
				model: cfg.model,
				messages: outgoing,
				temperature: opts.temperature ?? 0.3,
				max_tokens: maxTokens,
			};
			if (fixedTemperatures.has(temperatureKey)) {
				const fixed = fixedTemperatures.get(temperatureKey);
				if (fixed == null) delete body.temperature;
				else body.temperature = fixed;
			}
			if (cfg.profile === 'llamacpp') body.cache_prompt = true;
			const jsonMode =
				!!format &&
				typeof format === 'object' &&
				(format as { type?: string }).type === 'json_object';
			Object.assign(body, reasoningFields(cfg, { jsonMode: jsonMode || !!opts.schema, thinking, imageRequest }));
			if (format) body.response_format = format;
			const res = await fetch(url, {
				method: 'POST',
				headers: {
					...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
					...appAttributionHeaders(cfg.baseUrl),
					'content-type': 'application/json',
				},
				body: JSON.stringify(body),
				signal: ctrl.signal,
			});
			const text = await res.text();
			if (
				!res.ok &&
				!droppedFormat &&
				cfg.profile === 'openai' &&
				format &&
				responseFormatRejected(res.status, text)
			) {
				format = undefined;
				droppedFormat = true;
				if (opts.schema && !outgoing.some((m) => JSON.stringify(m.content).includes('validates against this JSON Schema')))
					outgoing = withSchemaInstructions(outgoing, opts.schema);
				continue;
			}
			const temperature = !res.ok && !retriedTemperature ? temperatureRejected(res.status, text) : undefined;
			if (temperature) {
				fixedTemperatures.set(temperatureKey, temperature.value);
				retriedTemperature = true;
				continue;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status}: ${redactSecret(text, cfg.apiKey).slice(0, 400)}`);
			const json = JSON.parse(text) as {
				choices?: Array<{
					finish_reason?: string;
					message?: { content?: string | Array<{ text?: string }>; reasoning_content?: string };
				}>;
			};
			const choice = json.choices?.[0];
			if (choice?.finish_reason === 'length') {
				const cap = maxTokens;
				const reasoning = choice.message?.reasoning_content || '';
				const partial = assistantText(choice.message);
				const message = isDeepSeekHost(cfg.baseUrl)
					? `DeepSeek reached its ${cap}-token output limit before finishing. The partial reading was discarded; retry this region.`
					: reasoning && !partial
						? `Model spent its whole ${cap}-token output budget on hidden reasoning and returned no answer (finish_reason=length).`
						: `Model reached its output limit (finish_reason=length). Retry with a smaller region.`;
				// Keep what came back, so a cut-off reply can be diagnosed from Jobs.
				const ctx = jobContext();
				if (ctx) {
					const summary = summarizeModelOutput(text, Date.now() - started);
					appendJobLog(ctx.jobId, {
						engine: cfg.rowId || cfg.model,
						model: cfg.model,
						request,
						response: partial || (reasoning ? `[no answer; last of ${reasoning.length} reasoning chars]\n…${reasoning.slice(-2000)}` : undefined),
						usage: summary.usage,
						error: message,
					});
				}
				throw new Error(message);
			}
			const out = assistantText(choice?.message);
			if (!out) {
				const finish = choice?.finish_reason || 'unknown';
				throw new Error(
					isDeepSeekHost(cfg.baseUrl)
						? `DeepSeek returned empty content (finish_reason=${finish}). Thinking is disabled for JSON requests; retry Test if this was a blank JSON-mode reply.`
						: `Model returned empty content (finish_reason=${finish})`,
				);
			}
			const ctx = jobContext();
			if (ctx) {
				const summary = summarizeModelOutput(text, Date.now() - started);
				appendJobLog(ctx.jobId, {
					engine: cfg.rowId || cfg.model,
					model: cfg.model,
					request,
					response: summary.response,
					usage: summary.usage,
				});
			}
			return out;
		}
	} finally {
		clearTimeout(timer);
		opts.abort?.removeEventListener('abort', onAbort);
	}
}

/**
 * OpenRouter attributes each request to an app by these optional headers. Naming
 * Komatose means any spend listed as "unknown" did not come from this app.
 */
export function appAttributionHeaders(baseUrl: string): Record<string, string> {
	try {
		if (!/(^|\.)openrouter\.ai$/i.test(new URL(baseUrl).hostname)) return {};
	} catch {
		return {};
	}
	return { 'HTTP-Referer': 'https://github.com/innominata/komatose', 'X-Title': 'Komatose' };
}

export async function openaiListModels(baseUrl: string, apiKey: string, abort?: AbortSignal) {
	const url = `${baseUrl.replace(/\/$/, '')}/models`;
	const res = await fetch(url, {
		headers: { ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...appAttributionHeaders(baseUrl) },
		signal: abort ?? AbortSignal.timeout(5000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}
