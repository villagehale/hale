import { db } from '~/lib/db';
import { handlePreviewNeedsLogin } from '~/lib/signup/plan/preview-needs-login';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * POST /api/signup/preview/needs-login — throwaway Preview proof for the
 * already-open login wall. Empty 404 off Preview. Do not merge this route.
 */
export async function POST(req: Request): Promise<Response> {
  return handlePreviewNeedsLogin(req, { database: db() });
}
