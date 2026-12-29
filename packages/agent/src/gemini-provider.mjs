// Gemini transport for runtime classes (parent_reply and the background lanes).
//
// An Anthropic-shaped client over the Gemini API (generativelanguage.googleapis.com,
// GEMINI_API_KEY in x-goog-api-key). messages.create and messages.stream take the
// Anthropic Messages params Hale already builds and return Anthropic-shaped messages
// and stream events, so call sites and the router do not change shape.
//
// Translated:
//   system, multi-turn, images and PDFs (base64, url, text), client tools with
//   tool_use / tool_result loops, tool_choice, output_config.format (JSON schema),
//   thinking/effort -> thinkingConfig.thinkingLevel, stop reasons and usage.
//   Server tools: web_search_* -> google_search grounding, web_fetch_* -> url_context.
//   Grounding chunks come back as web_search_tool_result blocks with the real page URL
//   (the grounding redirect is resolved), and each URL Gemini read comes back as a
//   web_fetch_tool_result whose text is a plain read of that page, stamped now.
//   With built-in and client tools together, Gemini needs
//   toolConfig.includeServerSideToolInvocations; its toolCall/toolResponse parts are
//   kept on the blocks so the next step replays them with their thought signatures.
// Ignored: cache_control (Gemini has no per-block breakpoints), metadata.
// Nothing here writes a parent-facing line.

import Anthropic from '@anthropic-ai/sdk';
import {
  LlmProviderError,
  STREAM_IDLE_TIMEOUT_MS,
  fetchWithStreamIdle,
} from './claude-provider.mjs';
import { geminiUserText } from './prompt-prefix.mjs';

/**
 * Gemini called when a route names no model. Gemini 4 is the only family Hale
 * calls: hydrogen is the cheapest Gemini 4 tier ($1.50 / $7.50 per MTok against
 * $3 / $15 for neon and $4 / $20 for carbon), so every class defaults to it. The
 * kid-relevance first pass is Jev, which is a separate client.
 */
export const DEFAULT_GEMINI_RUNTIME_MODEL = 'gemini-4-hydrogen';

/**
 * Pre-Gemini-4 ids. A route env, a fallback pin or a caller that still names one
 * is served by the default instead, so a stale pin in an environment cannot bring
 * a retired model back.
 */
export const RETIRED_GEMINI_MODELS = Object.freeze([
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
]);

/** The id to call for a requested Gemini id: the same id, or the default when it is retired. */
export function liveGeminiModel(model) {
  return RETIRED_GEMINI_MODELS.includes(model) ? DEFAULT_GEMINI_RUNTIME_MODEL : model;
}
/**
 * Optional clamp on one Gemini attempt. Unset, the attempt uses the caller's
 * own budget (the reply lane is 30s). `GEMINI_ATTEMPT_CAP_MS_<CLASS>` wins over
 * `GEMINI_ATTEMPT_CAP_MS`. A missing or non-positive value is no clamp.
 */
export function geminiAttemptCapMs(env = process.env, taskClass = '') {
  const suffix =
    typeof taskClass === 'string' && taskClass.trim() !== ''
      ? `_${taskClass.trim().toUpperCase()}`
      : '';
  const raw =
    (suffix && read(env, `GEMINI_ATTEMPT_CAP_MS${suffix}`)) || read(env, 'GEMINI_ATTEMPT_CAP_MS');
  if (!raw) return null;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** The timeout one Gemini attempt actually runs under. */
export function geminiAttemptTimeoutMs(callerTimeout, env = process.env, taskClass = '') {
  const budget =
    typeof callerTimeout === 'number' && Number.isFinite(callerTimeout) && callerTimeout > 0
      ? callerTimeout
      : 60_000;
  const cap = geminiAttemptCapMs(env, taskClass);
  return cap == null ? budget : Math.min(budget, cap);
}

/**
 * A caller abort this close to the attempt budget is that budget running out,
 * not a turn that ended early. The lane timer can fire on the same millisecond.
 */
const GEMINI_CAP_BOUNDARY_MS = 250;
const GEMINI_RETRY_MIN_MS = 80;
const GEMINI_RETRY_MAX_MS = 250;

/**
 * Sleep before a Gemini retry. Prod waits a short jittered 80–250ms so a
 * transient 503 does not stampede. Vitest sets `VITEST` and `NODE_ENV=test`;
 * a suite that cannot reach Gemini would otherwise spend that wait on every
 * failed call and blow the 5s test timeout. The retry itself still runs. The
 * budget gate uses the Prod max, so a short caller timeout still fails over
 * instead of retrying.
 */
export function geminiRetrySleepMs(env = process.env, random = Math.random) {
  if (env?.VITEST === 'true' || env?.NODE_ENV === 'test') return 0;
  const span = GEMINI_RETRY_MAX_MS - GEMINI_RETRY_MIN_MS;
  const draw = typeof random === 'function' ? random() : Math.random();
  const unit = Number.isFinite(draw) ? Math.min(1, Math.max(0, draw)) : 0;
  return GEMINI_RETRY_MIN_MS + Math.round(unit * span);
}

export function geminiRetryBudgetMs() {
  return GEMINI_RETRY_MAX_MS;
}

const API_HOST = 'https://generativelanguage.googleapis.com';
// Gemini counts thinking inside maxOutputTokens; Claude-sized budgets (400) would be
// spent thinking. A floor keeps the visible text the call site asked for.
const MIN_OUTPUT_TOKENS = 4096;
// Headroom for thinking on top of the caller's visible budget, so a 1024-token tool call
// is not cut off by the model's own reasoning (seen on Preview: 4096 thought, 0 written).
const THINKING_HEADROOM_TOKENS = 12288;
// Child-event extraction keeps the caller's 1024-token Anthropic budget so cached
// sentinel evals still hit. Gemini 4 counts thinking inside maxOutputTokens, and a
// 16384 ceiling still truncated a kid soccer space-offered email into `unclear`.
const EXTRACTION_VISIBLE_TOKENS = 8192;
const EXTRACTION_THINKING_HEADROOM_TOKENS = 16384;
const RESOLVE_TIMEOUT_MS = 3000;
const PAGE_TIMEOUT_MS = 6000;
const PAGE_TEXT_LIMIT = 60_000;
const DUMMY_SIGNATURE = 'skip_thought_signature_validator';
const GEMINI_PART = '_gemini_part';
const GEMINI_SIGNATURE = '_gemini_signature';

function read(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

let idCounter = 0;
function newId(prefix) {
  idCounter = (idCounter + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function isServerTool(tool) {
  return typeof tool?.type === 'string' && /^(web_search_|web_fetch_)/.test(tool.type);
}

function supportsThinkingLevel(model) {
  return /^gemini-(3|4)/.test(model ?? '');
}

/**
 * One step lighter than the Claude effort: Gemini thinks longer per level, and a
 * parent is waiting on these turns (Preview, Dec 6: effort medium on a screen read
 * took 30s+). max and xhigh -> high, high -> medium, everything else -> low.
 * xhigh is the high-stakes-judgment lane. It used to fall through to low.
 *
 * gemini-4-hydrogen at medium holds the first bubble past the find budget.
 * Every parent reply stays at low: medium on that lane is the 30s screen read.
 * Hydrogen reads on the background classes stay at low too. Gemini 4 has no
 * lower legal level (MINIMAL and thinkingBudget both 400).
 */
const HYDROGEN_LOW_CLASSES = new Set([
  'background_classify_extract',
  'vision_photos_flyers',
  'triage_relevance',
  'browser_signup_agent',
]);

function thinkingLevelFor(model, params, taskClass) {
  if (taskClass === 'parent_reply') return 'low';
  if (model === 'gemini-4-hydrogen' && HYDROGEN_LOW_CLASSES.has(taskClass)) return 'low';
  const effort = params.output_config?.effort;
  if (params.thinking?.type === 'disabled' || !params.thinking) return 'low';
  if (effort === 'max' || effort === 'xhigh') return 'high';
  if (effort === 'high') return 'medium';
  return 'low';
}

function isChildEventExtraction(params) {
  const properties = params?.output_config?.format?.schema?.properties;
  return Boolean(properties?.quote_evidence && properties.kind);
}

function maxOutputTokensFor(params) {
  const asked = Number(params.max_tokens) || 0;
  const bump = params?._haleGeminiBudgetBump === true ? THINKING_HEADROOM_TOKENS : 0;
  if (isChildEventExtraction(params)) {
    return Math.max(asked, EXTRACTION_VISIBLE_TOKENS) + EXTRACTION_THINKING_HEADROOM_TOKENS + bump;
  }
  return Math.max(asked, MIN_OUTPUT_TOKENS) + THINKING_HEADROOM_TOKENS + bump;
}

function thinkingConfigFor(model, params, taskClass) {
  const thinkingConfig = { thinkingLevel: thinkingLevelFor(model, params, taskClass) };
  // Thought summaries are not the reply. A parent-reply turn does not wait on them.
  if (taskClass === 'parent_reply') thinkingConfig.includeThoughts = false;
  return thinkingConfig;
}

// ── request: Anthropic -> Gemini ─────────────────────────────────────────────

function systemParts(system) {
  if (typeof system === 'string') return system ? [{ text: system }] : [];
  if (!Array.isArray(system)) return [];
  return system
    .map((block) => (typeof block === 'string' ? block : block?.text))
    .filter((text) => typeof text === 'string' && text !== '')
    .map((text) => ({ text }));
}

async function bytesFromUrl(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
  if (!response.ok)
    throw new LlmProviderError(`gemini: media fetch failed (${response.status})`, 'gemini_media');
  const mimeType = (response.headers.get('content-type') ?? 'application/octet-stream')
    .split(';')[0]
    .trim();
  const data = Buffer.from(await response.arrayBuffer()).toString('base64');
  return { mimeType, data };
}

async function mediaPart(block, fetchImpl) {
  const source = block?.source;
  if (!source) return null;
  if (source.type === 'base64')
    return { inlineData: { mimeType: source.media_type, data: source.data } };
  if (source.type === 'url' && typeof source.url === 'string') {
    return { inlineData: await bytesFromUrl(source.url, fetchImpl) };
  }
  if (source.type === 'text' && typeof source.data === 'string') return { text: source.data };
  if (source.type === 'content' && Array.isArray(source.content)) {
    return { text: source.content.map((b) => b?.text ?? '').join('\n') };
  }
  return null;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function searchResultText(block) {
  const hits = Array.isArray(block?.content) ? block.content : [];
  return hits
    .map((hit) => [hit?.title, hit?.url].filter(Boolean).join(' — '))
    .filter(Boolean)
    .join('\n');
}

function fetchResultText(block) {
  const result = block?.content;
  if (result?.type !== 'web_fetch_result') return '';
  const data = result.content?.source?.data;
  return `${result.url ?? ''}\n${typeof data === 'string' ? data.slice(0, 8000) : ''}`.trim();
}

/** Replay a prior tool turn as text when this request offers no tools.
 * Gemini returns MALFORMED_FUNCTION_CALL if history still carries functionCall
 * parts and the request declares no functions. */
function toolHistoryText(kind, name, payload) {
  return kind === 'call'
    ? `Previous tool call ${name}: ${payload}`
    : `Previous tool result ${name}: ${payload}`;
}

function toolLessGeminiPart(part) {
  if (part?.functionCall) {
    const name = part.functionCall.name ?? 'tool';
    return {
      text: toolHistoryText('call', name, JSON.stringify(part.functionCall.args ?? {})),
    };
  }
  if (part?.functionResponse) {
    const name = part.functionResponse.name ?? 'tool';
    const response = part.functionResponse.response ?? {};
    const payload =
      typeof response.result === 'string'
        ? response.result
        : typeof response.error === 'string'
          ? response.error
          : JSON.stringify(response);
    return { text: toolHistoryText('result', name, payload) };
  }
  return part;
}

async function contentParts(message, toolNames, fetchImpl, toolLess) {
  const content = message.content;
  if (typeof content === 'string') {
    const text = message.role === 'user' ? geminiUserText(content) : content;
    return text === '' ? [] : [{ text }];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  const assistant = message.role === 'assistant';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block[GEMINI_PART]) {
      parts.push(toolLess ? toolLessGeminiPart(block[GEMINI_PART]) : block[GEMINI_PART]);
      continue;
    }
    switch (block.type) {
      case 'text':
        if (block.text) {
          const part = { text: assistant ? block.text : geminiUserText(block.text) };
          if (assistant && block[GEMINI_SIGNATURE]) part.thoughtSignature = block[GEMINI_SIGNATURE];
          parts.push(part);
        }
        break;
      case 'image':
      case 'document': {
        const part = await mediaPart(block, fetchImpl);
        if (part) parts.push(part);
        break;
      }
      case 'tool_use':
        toolNames.set(block.id, block.name);
        if (toolLess) {
          parts.push({
            text: toolHistoryText('call', block.name, JSON.stringify(block.input ?? {})),
          });
          break;
        }
        parts.push({
          functionCall: { id: block.id, name: block.name, args: block.input ?? {} },
          thoughtSignature: block[GEMINI_SIGNATURE] ?? DUMMY_SIGNATURE,
        });
        break;
      case 'tool_result': {
        const name = toolNames.get(block.tool_use_id) ?? 'tool';
        const text = toolResultText(block.content);
        if (toolLess) {
          parts.push({ text: toolHistoryText('result', name, text) });
        } else {
          parts.push({
            functionResponse: {
              id: block.tool_use_id,
              name,
              response: block.is_error ? { error: text } : { result: text },
            },
          });
        }
        if (Array.isArray(block.content)) {
          for (const inner of block.content) {
            if (inner?.type === 'image' || inner?.type === 'document') {
              const part = await mediaPart(inner, fetchImpl);
              if (part) parts.push(part);
            }
          }
        }
        break;
      }
      case 'web_search_tool_result': {
        const text = searchResultText(block);
        if (text) parts.push({ text: `Search results:\n${text}` });
        break;
      }
      case 'web_fetch_tool_result': {
        const text = fetchResultText(block);
        if (text) parts.push({ text: `Page read:\n${text}` });
        break;
      }
      // thinking, redacted_thinking, server_tool_use: nothing to replay.
      default:
        break;
    }
  }
  return parts;
}

function toolConfigFor(choice, hasFunctions, mixed, toolLess) {
  const config = {};
  // A tool-less fast reply / rewrite still sees a skill that names tools. Without
  // mode NONE, Gemini tries to call a function that was not declared and returns
  // MALFORMED_FUNCTION_CALL with an empty candidate.
  if (toolLess) config.functionCallingConfig = { mode: 'NONE' };
  else if (hasFunctions && choice && typeof choice === 'object') {
    if (choice.type === 'any') config.functionCallingConfig = { mode: 'ANY' };
    else if (choice.type === 'none') config.functionCallingConfig = { mode: 'NONE' };
    else if (choice.type === 'tool' && choice.name) {
      config.functionCallingConfig = { mode: 'ANY', allowedFunctionNames: [choice.name] };
    } else config.functionCallingConfig = { mode: 'AUTO' };
  }
  if (mixed) config.includeServerSideToolInvocations = true;
  return Object.keys(config).length > 0 ? config : null;
}

export async function geminiRequestBody(params, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const model = params.model;
  const toolNames = new Map();
  const contents = [];
  const tools = Array.isArray(params.tools) ? params.tools : [];
  const toolLess = tools.length === 0;
  for (const message of params.messages ?? []) {
    const role = message.role === 'assistant' ? 'model' : 'user';
    const parts = await contentParts(message, toolNames, fetchImpl, toolLess);
    if (parts.length === 0) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }
  if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: '' }] });

  const system = systemParts(params.system);

  const functions = tools
    .filter((tool) => !isServerTool(tool) && tool?.name)
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parametersJsonSchema: tool.input_schema ?? { type: 'object', properties: {} },
    }));
  const wantsSearch = tools.some((tool) => tool?.type?.startsWith('web_search_'));
  const wantsFetch = tools.some((tool) => tool?.type?.startsWith('web_fetch_'));
  const geminiTools = [];
  if (wantsSearch) geminiTools.push({ google_search: {} });
  if (wantsFetch) geminiTools.push({ url_context: {} });
  if (functions.length > 0) geminiTools.push({ functionDeclarations: functions });
  const toolConfig = toolConfigFor(
    params.tool_choice,
    functions.length > 0,
    functions.length > 0 && (wantsSearch || wantsFetch),
    toolLess,
  );

  // Implicit caching matches the serialized request from the first token.
  // Tools and the system prompt stay the same across onboarding steps; the
  // user JSON does not. generationConfig can carry a per-step schema, so it
  // stays last. Same fields as before; only the key order changes.
  const body = {};
  if (geminiTools.length > 0) body.tools = geminiTools;
  if (toolConfig) body.toolConfig = toolConfig;
  if (system.length > 0) body.systemInstruction = { parts: system };
  body.contents = contents;

  const generationConfig = {
    maxOutputTokens: maxOutputTokensFor(params),
  };
  if (typeof params.temperature === 'number') generationConfig.temperature = params.temperature;
  if (typeof params.top_p === 'number') generationConfig.topP = params.top_p;
  if (typeof params.top_k === 'number') generationConfig.topK = params.top_k;
  if (Array.isArray(params.stop_sequences) && params.stop_sequences.length > 0) {
    generationConfig.stopSequences = params.stop_sequences.slice(0, 5);
  }
  const schema = params.output_config?.format?.schema;
  if (schema && params.output_config?.format?.type !== 'text') {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseJsonSchema = schema;
  }
  if (supportsThinkingLevel(model)) {
    generationConfig.thinkingConfig = thinkingConfigFor(model, params, options.taskClass);
  }
  body.generationConfig = generationConfig;
  return body;
}

// ── response: Gemini -> Anthropic ────────────────────────────────────────────

async function resolveRedirect(uri, fetchImpl) {
  if (typeof uri !== 'string' || !uri.includes('grounding-api-redirect')) return uri;
  try {
    const response = await fetchImpl(uri, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
    });
    const location = response.headers.get('location');
    return location || uri;
  } catch {
    return uri;
  }
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(br|p|div|li|tr|h[1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function readPage(url, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; HaleBot/1.0)' },
    });
    if (!response.ok) return null;
    const type = response.headers.get('content-type') ?? '';
    if (!/text|html|json|xml/.test(type)) return null;
    const raw = await response.text();
    const text = /html/.test(type) ? htmlToText(raw) : raw;
    return { url: response.url || url, text: text.slice(0, PAGE_TEXT_LIMIT) };
  } catch {
    return null;
  }
}

function stopReasonFor(finish, hasToolUse, blocked) {
  if (hasToolUse) return 'tool_use';
  if (blocked) return 'refusal';
  if (finish === 'MAX_TOKENS') return 'max_tokens';
  if (finish === 'STOP' || finish === undefined || finish === null) return 'end_turn';
  if (
    ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'].includes(
      finish,
    )
  ) {
    return 'refusal';
  }
  return 'end_turn';
}

function usageFrom(meta, searches, fetches) {
  const cached = meta?.cachedContentTokenCount ?? 0;
  const prompt = (meta?.promptTokenCount ?? 0) + (meta?.toolUsePromptTokenCount ?? 0);
  return {
    input_tokens: Math.max(0, prompt - cached),
    // Billing stays candidates plus thinking. The kid-relevance peak reads
    // candidate_tokens alone, so a thinking-heavy batch is not charged twice.
    output_tokens: (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
    candidate_tokens: meta?.candidatesTokenCount ?? null,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    server_tool_use: { web_search_requests: searches, web_fetch_requests: fetches },
  };
}

/** Assemble one Anthropic message from Gemini parts plus the candidate's metadata. */
export async function anthropicMessage(
  { model, parts, finishReason, grounding, urlContext, usage, blocked, responseId },
  options = {},
) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const content = [];
  const lead = [];
  let hasToolUse = false;
  let searches = 0;
  let fetches = 0;
  let pendingCall = null;

  for (const part of parts) {
    if (!part || part.thought) continue;
    if (typeof part.text === 'string') {
      const prev = content[content.length - 1];
      if (prev?.type === 'text' && !prev[GEMINI_SIGNATURE] && !part.thoughtSignature)
        prev.text += part.text;
      else {
        const block = { type: 'text', text: part.text, citations: null };
        if (part.thoughtSignature)
          Object.defineProperty(block, GEMINI_SIGNATURE, {
            value: part.thoughtSignature,
            enumerable: true,
          });
        content.push(block);
      }
      continue;
    }
    if (part.functionCall) {
      hasToolUse = true;
      const block = {
        type: 'tool_use',
        id: part.functionCall.id || newId('toolu_gem_'),
        name: part.functionCall.name,
        input: part.functionCall.args ?? {},
      };
      if (part.thoughtSignature) block[GEMINI_SIGNATURE] = part.thoughtSignature;
      content.push(block);
      continue;
    }
    if (part.toolCall) {
      const kind = part.toolCall.toolType;
      const id = part.toolCall.id || newId('srvtoolu_gem_');
      pendingCall = { id, kind };
      if (kind === 'URL_CONTEXT') {
        fetches += (part.toolCall.args?.urls ?? []).length || 1;
        content.push({
          type: 'server_tool_use',
          id,
          name: 'web_fetch',
          input: { url: part.toolCall.args?.urls?.[0] ?? '' },
          [GEMINI_PART]: part,
        });
      } else {
        searches += (part.toolCall.args?.queries ?? []).length || 1;
        content.push({
          type: 'server_tool_use',
          id,
          name: 'web_search',
          input: { query: (part.toolCall.args?.queries ?? []).join(' | ') },
          [GEMINI_PART]: part,
        });
      }
      continue;
    }
    if (part.toolResponse) {
      const id = part.toolResponse.id || pendingCall?.id || newId('srvtoolu_gem_');
      if (part.toolResponse.toolType === 'URL_CONTEXT') {
        content.push({
          type: 'web_fetch_tool_result',
          tool_use_id: id,
          content: { type: 'web_fetch_tool_result_error', error_code: 'unavailable' },
          [GEMINI_PART]: part,
        });
      } else {
        content.push({
          type: 'web_search_tool_result',
          tool_use_id: id,
          content: [],
          [GEMINI_PART]: part,
        });
      }
      pendingCall = null;
    }
  }

  const queries = grounding?.webSearchQueries ?? [];
  const chunks = (grounding?.groundingChunks ?? []).filter((chunk) => chunk?.web?.uri);
  if (queries.length > 0 || chunks.length > 0) {
    const id = newId('srvtoolu_gem_');
    searches += Math.max(queries.length, 1);
    const urls = await Promise.all(
      chunks.map((chunk) => resolveRedirect(chunk.web.uri, fetchImpl)),
    );
    lead.push({
      type: 'server_tool_use',
      id,
      name: 'web_search',
      input: { query: queries.join(' | ') },
    });
    lead.push({
      type: 'web_search_tool_result',
      tool_use_id: id,
      content: chunks.map((chunk, index) => ({
        type: 'web_search_result',
        url: urls[index],
        title: chunk.web.title ?? '',
        encrypted_content: '',
        page_age: null,
      })),
    });
  }
  const read = (urlContext?.urlMetadata ?? urlContext?.url_metadata ?? []).filter(Boolean);
  if (read.length > 0) {
    const now = new Date().toISOString();
    const pages = await Promise.all(
      read.map(async (meta) => {
        const retrieved = meta.retrievedUrl ?? meta.retrieved_url;
        const status = meta.urlRetrievalStatus ?? meta.url_retrieval_status;
        const url = await resolveRedirect(retrieved, fetchImpl);
        if (status !== 'URL_RETRIEVAL_STATUS_SUCCESS') return { url, page: null };
        return { url, page: await readPage(url, fetchImpl) };
      }),
    );
    for (const { url, page } of pages) {
      const id = newId('srvtoolu_gem_');
      fetches += 1;
      lead.push({ type: 'server_tool_use', id, name: 'web_fetch', input: { url } });
      lead.push({
        type: 'web_fetch_tool_result',
        tool_use_id: id,
        content: page
          ? {
              type: 'web_fetch_result',
              url: page.url,
              retrieved_at: now,
              content: {
                type: 'document',
                source: { type: 'text', media_type: 'text/plain', data: page.text },
                title: null,
              },
            }
          : { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' },
      });
    }
  }

  return {
    id: `msg_gem_${responseId ?? newId('')}`,
    type: 'message',
    role: 'assistant',
    model,
    content: [...lead, ...content],
    stop_reason: stopReasonFor(finishReason, hasToolUse, blocked),
    stop_sequence: null,
    usage: usageFrom(usage, searches, fetches),
    // Diagnostics for an empty spoken reply. Not part of the Anthropic shape.
    geminiFinishReason: finishReason ?? null,
    geminiThoughtsTokens: usage?.thoughtsTokenCount ?? 0,
  };
}

// ── errors ───────────────────────────────────────────────────────────────────

function typeForStatus(status) {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'api_error';
}

function apiError(status, payload, headers) {
  const message = payload?.error?.message ?? `Gemini request failed (${status})`;
  const body = {
    type: 'error',
    error: { type: typeForStatus(status), message: `gemini: ${message}` },
  };
  return Anthropic.APIError.generate(status, body, `${status} ${JSON.stringify(body)}`, headers);
}

function atGeminiCap(cap) {
  if (!cap) return false;
  if (cap.signal?.aborted) return true;
  const elapsed = Date.now() - cap.startedAt;
  return elapsed + GEMINI_CAP_BOUNDARY_MS >= cap.capMs;
}

function stampTimeoutReason(err, reason) {
  if (err && typeof err === 'object' && reason) {
    try {
      err.timeoutReason = reason;
    } catch {
      // A frozen error still surfaces. The reason is only for the log.
    }
  }
  return err;
}

function transportError(err, signal, caller, cap) {
  // The turn deadline is itself an AbortSignal.timeout. An abort well before
  // this attempt budget ends the turn and is not a reason to spend the other
  // provider. An abort on the budget, including the lane timer that fires at
  // the same moment, is the attempt running out.
  const atCap = atGeminiCap(cap);
  if (caller?.aborted && !atCap) {
    return stampTimeoutReason(new Anthropic.APIUserAbortError(), 'caller_abort');
  }
  const timedOut =
    atCap ||
    err?.name === 'TimeoutError' ||
    signal?.reason?.name === 'TimeoutError' ||
    cap?.signal?.reason?.name === 'TimeoutError';
  if (signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
    return timedOut
      ? stampTimeoutReason(new Anthropic.APIConnectionTimeoutError(), 'attempt_timeout')
      : stampTimeoutReason(new Anthropic.APIUserAbortError(), 'caller_abort');
  }
  if (err?.name === 'TimeoutError') {
    return stampTimeoutReason(new Anthropic.APIConnectionTimeoutError(), 'attempt_timeout');
  }
  return new Anthropic.APIConnectionError({ cause: err });
}

function retryableTransport(mapped) {
  if (mapped instanceof Anthropic.APIUserAbortError) return false;
  // A timeout already spent this attempt budget. The router may retry Gemini
  // once with a fresh window; this client does not wait again on the spent one.
  if (mapped instanceof Anthropic.APIConnectionTimeoutError) return false;
  return mapped instanceof Anthropic.APIConnectionError;
}

function retryable(status) {
  // Every 5xx is retried on Gemini before the router may hop to Bedrock.
  // 408 and 429 are the same class of transient miss. A 400 stays a failover
  // without a Gemini retry: repeating a bad request does not make it valid.
  return status === 408 || status === 429 || (typeof status === 'number' && status >= 500);
}

function stampGeminiRetry(err, retried) {
  if (!retried || !err || typeof err !== 'object') return err;
  try {
    err.geminiRetry = true;
  } catch {
    // A frozen error still surfaces. The flag is only for the run record.
  }
  return err;
}

// ── client ───────────────────────────────────────────────────────────────────

export function geminiRuntimeAuth(env = process.env) {
  const apiKey = read(env, 'GEMINI_API_KEY');
  if (!apiKey) throw new LlmProviderError('GEMINI_API_KEY is not set', 'gemini_config');
  return apiKey;
}

function combineSignals(...signals) {
  const live = signals.filter(Boolean);
  if (live.length === 0) return undefined;
  if (live.length === 1) return live[0];
  return AbortSignal.any(live);
}

export function createGeminiClient(options = {}) {
  const env = options.env ?? process.env;
  const apiKey = options.apiKey ?? geminiRuntimeAuth(env);
  const streamIdleTimeout = options.streamIdleTimeout ?? STREAM_IDLE_TIMEOUT_MS;
  const fetchImpl = fetchWithStreamIdle(options.fetch ?? globalThis.fetch, streamIdleTimeout);
  const defaultModel = liveGeminiModel(options.model ?? DEFAULT_GEMINI_RUNTIME_MODEL);
  const taskClass = options.taskClass;
  // The attempt uses the caller's budget. An env clamp is optional and off by
  // default, so a healthy 25–30s reply is not cut at 8s. The half-open circuit
  // probe is this same call, so it uses the same budget.
  const timeout = options.timeout ?? 60_000;
  const maxRetries = options.maxRetries ?? 1;

  function modelFor(params) {
    const model = params?.model;
    return typeof model === 'string' && model.startsWith('gemini-')
      ? liveGeminiModel(model)
      : defaultModel;
  }

  async function post(model, method, body, requestOptions = {}) {
    const retries = requestOptions.maxRetries ?? maxRetries;
    const url = `${API_HOST}/v1beta/models/${encodeURIComponent(model)}:${method}`;
    const callStarted = Date.now();
    const budgetMs = requestOptions.timeout ?? timeout;
    const remainingMs = () => budgetMs - (Date.now() - callStarted);
    const canRetry = (attempt) =>
      attempt < retries &&
      !requestOptions.signal?.aborted &&
      remainingMs() > (geminiRetrySleepMs() === 0 ? 0 : geminiRetryBudgetMs());
    let attempt = 0;
    while (true) {
      if (requestOptions.signal?.aborted) {
        throw stampGeminiRetry(
          stampTimeoutReason(new Anthropic.APIUserAbortError(), 'caller_abort'),
          attempt > 0,
        );
      }
      const startedAt = Date.now();
      const left = remainingMs();
      if (left <= 0) {
        throw stampGeminiRetry(
          stampTimeoutReason(new Anthropic.APIConnectionTimeoutError(), 'attempt_timeout'),
          attempt > 0,
        );
      }
      // Each attempt, including a retry, stays inside what is left of the
      // caller's budget. A 30s reply lane is not given a second full 30s.
      const capMs = geminiAttemptTimeoutMs(left, env, taskClass);
      const capSignal = AbortSignal.timeout(capMs);
      const cap = { signal: capSignal, startedAt, capMs };
      const signal = combineSignals(requestOptions.signal, capSignal);
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        const mapped = transportError(err, signal, requestOptions.signal, cap);
        if (canRetry(attempt) && retryableTransport(mapped)) {
          attempt += 1;
          await new Promise((resolve) => setTimeout(resolve, geminiRetrySleepMs()));
          continue;
        }
        throw stampGeminiRetry(mapped, attempt > 0);
      }
      if (response.ok) return { response, signal, cap };
      const payload = await response.json().catch(() => ({}));
      if (canRetry(attempt) && retryable(response.status)) {
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, geminiRetrySleepMs()));
        continue;
      }
      throw stampGeminiRetry(apiError(response.status, payload, response.headers), attempt > 0);
    }
  }

  async function create(params, requestOptions = {}) {
    const model = modelFor(params);
    const body = await geminiRequestBody({ ...params, model }, { fetch: fetchImpl, taskClass });
    const { response, signal, cap } = await post(model, 'generateContent', body, requestOptions);
    let payload;
    try {
      payload = await response.json();
    } catch (err) {
      // Headers can arrive before the JSON body. A stall there rejects json(),
      // and that rejection is not a timeout until it is mapped.
      throw transportError(err, signal, requestOptions.signal, cap);
    }
    const candidate = payload?.candidates?.[0];
    return anthropicMessage(
      {
        model,
        parts: candidate?.content?.parts ?? [],
        finishReason: candidate?.finishReason,
        grounding: candidate?.groundingMetadata,
        urlContext: candidate?.urlContextMetadata,
        usage: payload?.usageMetadata,
        blocked: !candidate && Boolean(payload?.promptFeedback?.blockReason),
        responseId: payload?.responseId,
      },
      { fetch: fetchImpl },
    );
  }

  function stream(params, requestOptions = {}) {
    const model = modelFor(params);
    const out = createStream();
    const controller = new AbortController();
    out.controller = controller;
    out.abort = () => controller.abort();
    (async () => {
      const body = await geminiRequestBody({ ...params, model }, { fetch: fetchImpl, taskClass });
      const caller = combineSignals(requestOptions.signal, controller.signal);
      const { response, signal, cap } = await post(model, 'streamGenerateContent?alt=sse', body, {
        ...requestOptions,
        signal: caller,
      });
      const parts = [];
      let finishReason;
      let grounding;
      let urlContext;
      let usage;
      let responseId;
      let blocked = false;
      let blockIndex = -1;
      let textOpen = false;
      out.push({
        type: 'message_start',
        message: {
          id: 'msg_gem_stream',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      const closeText = () => {
        if (!textOpen) return;
        out.push({ type: 'content_block_stop', index: blockIndex });
        textOpen = false;
      };
      const onChunk = (chunk) => {
        responseId ??= chunk.responseId;
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        if (!chunk.candidates && chunk.promptFeedback?.blockReason) blocked = true;
        const candidate = chunk.candidates?.[0];
        if (!candidate) return;
        if (candidate.finishReason) finishReason = candidate.finishReason;
        if (candidate.groundingMetadata) grounding = candidate.groundingMetadata;
        if (candidate.urlContextMetadata) urlContext = candidate.urlContextMetadata;
        for (const part of candidate.content?.parts ?? []) {
          parts.push(part);
          if (part.thought) continue;
          if (typeof part.text === 'string' && part.text !== '') {
            if (!textOpen) {
              blockIndex += 1;
              textOpen = true;
              out.push({
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: 'text', text: '', citations: null },
              });
            }
            out.push({
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'text_delta', text: part.text },
            });
          } else if (part.functionCall) {
            closeText();
            blockIndex += 1;
            const id = part.functionCall.id || newId('toolu_gem_');
            part.functionCall.id = id;
            out.push({
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'tool_use', id, name: part.functionCall.name, input: {} },
            });
            out.push({
              type: 'content_block_delta',
              index: blockIndex,
              delta: {
                type: 'input_json_delta',
                partial_json: JSON.stringify(part.functionCall.args ?? {}),
              },
            });
            out.push({ type: 'content_block_stop', index: blockIndex });
          }
        }
      };
      if (!response.body) {
        throw transportError(new Error('gemini stream had no body'), signal, caller);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut = buffer.indexOf('\n');
          while (cut !== -1) {
            const line = buffer.slice(0, cut).trim();
            buffer = buffer.slice(cut + 1);
            if (line.startsWith('data:')) {
              const data = line.slice(5).trim();
              if (data && data !== '[DONE]') onChunk(JSON.parse(data));
            }
            cut = buffer.indexOf('\n');
          }
        }
        const tail = buffer.trim();
        if (tail.startsWith('data:')) onChunk(JSON.parse(tail.slice(5).trim()));
      } catch (err) {
        // reader.read rejects on the call abort and on the stream idle timeout.
        // Neither is an APIError until transportError maps it, so a stall would
        // otherwise die here and never fail over.
        throw transportError(err, signal, caller, cap);
      }
      closeText();
      const message = await anthropicMessage(
        { model, parts, finishReason, grounding, urlContext, usage, blocked, responseId },
        { fetch: fetchImpl },
      );
      out.push({
        type: 'message_delta',
        delta: { stop_reason: message.stop_reason, stop_sequence: null },
        usage: { output_tokens: message.usage.output_tokens },
      });
      out.push({ type: 'message_stop' });
      out.finish(message);
    })().catch((err) => out.fail(err));
    return out;
  }

  return {
    timeout,
    maxRetries,
    messages: {
      create,
      stream,
      countTokens: async (params) => {
        const raw = JSON.stringify([
          params?.system ?? '',
          params?.messages ?? [],
          params?.tools ?? [],
        ]);
        return { input_tokens: Math.max(1, Math.ceil(raw.length / 4)) };
      },
    },
  };
}

/** A MessageStream-shaped object: async iterator, on/off, finalMessage, finalText, done. */
function createStream() {
  const listeners = new Map();
  const queue = [];
  const readers = [];
  let finished = false;
  let failure = null;
  let resolveFinal;
  let rejectFinal;
  const finalPromise = new Promise((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  finalPromise.catch(() => {});
  const emit = (event, ...args) => {
    for (const listener of (listeners.get(event) ?? []).slice()) listener(...args);
  };
  const wake = () => {
    for (const reader of readers.splice(0)) reader();
  };
  const stream = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return stream;
    },
    once(event, listener) {
      const wrapped = (...args) => {
        stream.off(event, wrapped);
        listener(...args);
      };
      return stream.on(event, wrapped);
    },
    off(event, listener) {
      const list = listeners.get(event);
      if (list) {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      }
      return stream;
    },
    push(event) {
      if (finished) return;
      queue.push(event);
      emit('streamEvent', event);
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta')
        emit('text', event.delta.text);
      wake();
    },
    finish(message) {
      if (finished) return;
      finished = true;
      resolveFinal(message);
      emit('finalMessage', message);
      emit('message', message);
      emit('end');
      wake();
    },
    fail(error) {
      if (finished) return;
      finished = true;
      failure = error;
      rejectFinal(error);
      emit('error', error);
      emit('end');
      wake();
    },
    finalMessage() {
      return finalPromise;
    },
    async finalText() {
      const message = await finalPromise;
      return message.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('');
    },
    async done() {
      await finalPromise;
    },
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          while (true) {
            if (index < queue.length) return { value: queue[index++], done: false };
            if (failure) throw failure;
            if (finished) return { value: undefined, done: true };
            await new Promise((resolve) => readers.push(resolve));
          }
        },
        async return() {
          return { value: undefined, done: true };
        },
      };
    },
  };
  return stream;
}
