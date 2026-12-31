// Gemini transport for the eval grader only. Parent-facing calls do not use it.
//
// One route: the Gemini API (generativelanguage.googleapis.com) with
// GEMINI_API_KEY in the x-goog-api-key header. The key is the current AQ.
// format. This file does not check the prefix. Vertex is not a route.
//
// The grader defaults to gemini-4-hydrogen (EVAL_GEMINI_MODEL), the same
// Gemini 4 id the runtime lanes use. gemini-3.8-flash is retired and is never
// a judge default. A Haiku-tier judge stays on hydrogen. A Sonnet or Opus
// judge uses Pro, gemini-pro-latest (EVAL_GEMINI_PRO_MODEL). An explicit
// provider:model pin wins over both. Ids are not restricted to the list below.
//
// The request carries the judge's JSON schema as generationConfig.responseJsonSchema.
// responseSchema is an OpenAPI subset and 400s on additionalProperties, which
// the judge schema sets. The response is translated back into an Anthropic
// message so the existing verdict parser is unchanged.

import { LlmProviderError } from './claude-provider.mjs';

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_GEMINI_PRO_MODEL = 'gemini-pro-latest';

/** Live Gemini API ids as of 2026-12-04. A configured id outside this list still sends. */
export const GEMINI_LIVE_MODELS = Object.freeze([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-flash-latest',
  'gemini-pro-latest',
  'gemini-3.1-pro-preview',
]);

const API_HOST = 'https://generativelanguage.googleapis.com';

function read(env, name) {
  const value = env?.[name];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export function geminiModelId(env = process.env) {
  return read(env, 'EVAL_GEMINI_MODEL') ?? DEFAULT_GEMINI_MODEL;
}

export function geminiProModelId(env = process.env) {
  return read(env, 'EVAL_GEMINI_PRO_MODEL') ?? DEFAULT_GEMINI_PRO_MODEL;
}

/**
 * Hydrogen for a Haiku grader, Pro for a Sonnet or Opus grader. EVAL_GRADER_MODEL
 * wins over the Claude id the caller passed. A gemini-* id is kept, unless
 * that tier env says otherwise.
 */
export function geminiModelForJudge(judgeModel, env = process.env) {
  const tier = read(env, 'EVAL_GRADER_MODEL')?.toLowerCase();
  const flash = geminiModelId(env);
  const pro = geminiProModelId(env);
  if (tier === 'haiku') return flash;
  if (tier === 'opus' || tier === 'sonnet') return pro;
  if (typeof judgeModel === 'string' && judgeModel.startsWith('gemini-')) return judgeModel;
  if (typeof judgeModel === 'string' && judgeModel.includes('haiku')) return flash;
  return pro;
}

export function geminiAuth(env = process.env) {
  const apiKey = read(env, 'GEMINI_API_KEY');
  if (!apiKey) throw new LlmProviderError('GEMINI_API_KEY is not set', 'gemini_config');
  return { kind: 'api', apiKey };
}

function blockText(block) {
  if (typeof block === 'string') return block;
  if (block && typeof block.text === 'string') return block.text;
  return '';
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system.map(blockText).filter(Boolean).join('\n\n');
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(blockText).filter(Boolean).join('\n');
}

function responseSchema(request) {
  const grammar = request?.output_config?.format?.schema;
  if (grammar) return { schema: grammar, toolName: null };
  const tool = Array.isArray(request?.tools) ? request.tools[0] : null;
  if (tool?.input_schema) return { schema: tool.input_schema, toolName: tool.name };
  return { schema: null, toolName: null };
}

export function geminiGenerateBody(request) {
  const schema = responseSchema(request);
  const contents = (request.messages ?? []).map((message) => ({
    role: message.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: messageText(message.content) }],
  }));
  const body = {
    contents,
    generationConfig: { maxOutputTokens: request.max_tokens },
  };
  const system = systemText(request.system);
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (schema.schema) {
    body.generationConfig.responseMimeType = 'application/json';
    body.generationConfig.responseJsonSchema = schema.schema;
  }
  return body;
}

export function geminiEndpoint(model) {
  return `${API_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

export function anthropicMessageFromGemini(request, payload) {
  const candidate = payload?.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('');
  const finish = candidate?.finishReason;
  const stop = finish === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn';
  const usage = {
    input_tokens: payload?.usageMetadata?.promptTokenCount ?? 0,
    output_tokens:
      (payload?.usageMetadata?.candidatesTokenCount ?? 0) +
      (payload?.usageMetadata?.thoughtsTokenCount ?? 0),
  };
  const { toolName } = responseSchema(request);
  if (toolName) {
    let input = {};
    try {
      input = text === '' ? {} : JSON.parse(text);
    } catch {
      return {
        id: 'gemini',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        usage,
        model: request.model,
      };
    }
    return {
      id: 'gemini',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'gemini-score', name: toolName, input }],
      stop_reason: stop,
      usage,
      model: request.model,
    };
  }
  return {
    id: 'gemini',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    stop_reason: stop,
    usage,
    model: request.model,
  };
}

function estimateTokens(request) {
  const raw = `${systemText(request?.system)}\n${(request?.messages ?? []).map((message) => messageText(message.content)).join('\n')}`;
  return { input_tokens: Math.max(1, Math.ceil(raw.length / 4)) };
}

/** An Anthropic-shaped client. Tests pass `fetch`. Nothing here calls Google. */
export function createGeminiGraderClient(options = {}) {
  const env = options.env ?? process.env;
  const auth = options.auth ?? geminiAuth(env);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const model = options.model ?? geminiModelId(env);
  async function create(request) {
    const sentModel = request?.model || model;
    const response = await fetchImpl(geminiEndpoint(sentModel), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': auth.apiKey,
      },
      body: JSON.stringify(geminiGenerateBody({ ...request, model: sentModel })),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`Gemini generateContent failed (${response.status})`);
      error.status = response.status;
      error.error = { error: { type: payload?.error?.status ?? 'gemini_error' } };
      throw error;
    }
    return anthropicMessageFromGemini({ ...request, model: sentModel }, payload);
  }
  return {
    messages: {
      create,
      countTokens: async (request) => estimateTokens(request),
    },
  };
}
