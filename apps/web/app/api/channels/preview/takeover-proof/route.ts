import { handlePreviewTakeoverProof } from '~/lib/signup/plan/preview-takeover-proof';

export const runtime = 'nodejs';
// A plan run waits on Browser Use. Same ceiling as the signup-plans cron.
export const maxDuration = 800;

/**
 * POST /api/channels/preview/takeover-proof — VIL-718. Seeds one fake family and
 * runs the real plan sweep against Harbor Rec on this Preview deploy. 404
 * everywhere else. Removed once the four cases are on the pull request.
 */
export async function POST(req: Request): Promise<Response> {
  return handlePreviewTakeoverProof(req);
}
