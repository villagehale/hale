/**
 * Gemini 4 model ids the Browser Use signup worker may use on GCP project
 * hale-499819. The flag that chooses this route lives in the catalog
 * (`browser-use-signup-gemini-gcp`) and stays off unless its env is exactly
 * `true`. This module only allowlists the model id. It does not call Gemini.
 */

export const BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV = 'BROWSER_USE_SIGNUP_GEMINI_MODEL';

/** The only GCP project this route is allowed to name. */
export const SIGNUP_GEMINI_GCP_PROJECT = 'hale-499819' as const;

/** Gemini 4 enterprise location for that project. */
export const SIGNUP_GEMINI_GCP_LOCATION = 'global' as const;

export const SIGNUP_GEMINI_MODELS = ['gemini-4-hydrogen', 'gemini-4-neon'] as const;

export type SignupGeminiModel = (typeof SIGNUP_GEMINI_MODELS)[number];

/** Cheapest Gemini 4 id Hale runs when the flag is on and no allowlisted id is set. */
export const SIGNUP_GEMINI_DEFAULT_MODEL: SignupGeminiModel = 'gemini-4-hydrogen';

const ALLOWED: ReadonlySet<string> = new Set(SIGNUP_GEMINI_MODELS);

function isSignupGeminiModel(value: string): value is SignupGeminiModel {
  return ALLOWED.has(value);
}

/**
 * Exact allowlist. `gemini-4-neon` is the only alternative. Anything else,
 * including `gemini-3.8-flash`, Claude, Luna, DeepSeek, and a trailing
 * newline, is `gemini-4-hydrogen`. This is the Gemini 4 default on
 * hale-499819, not a provider fallback.
 */
export function browserUseSignupGeminiModel(
  env: Record<string, string | undefined> = process.env,
): SignupGeminiModel {
  const raw = env[BROWSER_USE_SIGNUP_GEMINI_MODEL_ENV];
  if (raw !== undefined && isSignupGeminiModel(raw)) return raw;
  return SIGNUP_GEMINI_DEFAULT_MODEL;
}
