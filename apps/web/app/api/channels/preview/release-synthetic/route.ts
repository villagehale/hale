import { handlePreviewReleaseSynthetic } from '~/lib/channel/preview-release-synthetic';
import { db } from '~/lib/db';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * POST /api/channels/preview/release-synthetic — free old fictional +1437555
 * families on a Preview deploy so the harness has numbers again. 404 everywhere
 * else, and 404 when the database connection points at the prod Supabase
 * project. The gates live in lib/channel/preview-release-synthetic.ts.
 *
 * The database is opened only after those gates. A refused call does not connect.
 */
export async function POST(req: Request): Promise<Response> {
  return handlePreviewReleaseSynthetic(req, { openDatabase: () => db() });
}
