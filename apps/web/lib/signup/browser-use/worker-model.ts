import {
  SIGNUP_GEMINI_GCP_LOCATION,
  SIGNUP_GEMINI_GCP_PROJECT,
  type SignupGeminiModel,
  browserUseSignupGeminiModel,
} from '@hale/flags';
import type { BrowserUseModel } from './client';
import { browserUseSignupGeminiGcpEnabled } from './flag';

/**
 * Flag-off model. Prod and GTA stay here: Browser Use's hosted DeepSeek V4.1
 * Flash, Barton's temporary launch exception (2026-12-15).
 */
export const HOSTED_SIGNUP_MODEL = 'deepseek-v4.1-flash' as const satisfies BrowserUseModel;

export type SignupWorkerPin =
  | { route: 'browser-use'; model: typeof HOSTED_SIGNUP_MODEL }
  | {
      route: 'gcp';
      project: typeof SIGNUP_GEMINI_GCP_PROJECT;
      location: typeof SIGNUP_GEMINI_GCP_LOCATION;
      model: SignupGeminiModel;
    };

/**
 * Which model a signup run uses.
 *
 * Off (default): hosted deepseek-v4.1-flash. A stray Gemini model env does
 * not change that. On: Gemini 4 on GCP project hale-499819 only. The project
 * is fixed; there is no other project, and no Claude or Luna path.
 */
export function signupWorkerPin(
  env: Record<string, string | undefined> = process.env,
): SignupWorkerPin {
  if (!browserUseSignupGeminiGcpEnabled(env)) {
    return { route: 'browser-use', model: HOSTED_SIGNUP_MODEL };
  }
  return {
    route: 'gcp',
    project: SIGNUP_GEMINI_GCP_PROJECT,
    location: SIGNUP_GEMINI_GCP_LOCATION,
    model: browserUseSignupGeminiModel(env),
  };
}

/**
 * The only model fields POST /api/v4/runs accepts from Hale.
 *
 * v4 RunCreateRequest has no project field and rejects unknown properties, so
 * the GCP project and location stay on the pin and are not posted. modelParams
 * are omitted: OpenAI reasoning effort is not sent, and the model runs on its
 * defaults. There is no fallback model on this object.
 */
export function signupRunModel(env: Record<string, string | undefined> = process.env): {
  model: BrowserUseModel;
} {
  return { model: signupWorkerPin(env).model };
}
