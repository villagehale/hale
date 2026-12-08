import { openSitePlanV2 } from '~/lib/flags/plan-v2';
import { renderShareCard } from '~/lib/site/share-card';
import {
  isShareCardId,
  paintShareCard,
  shareCardQueryFromUrl,
  shareImageCacheControl,
} from '~/lib/site/share-cards';

export const runtime = 'nodejs';

/** Absolute share images: https://www.villagehale.com/og/<card>?v=d12&… */
export async function GET(
  request: Request,
  context: { params: Promise<{ card: string }> },
): Promise<Response> {
  const { card } = await context.params;
  if (!isShareCardId(card)) return new Response('Not found', { status: 404 });
  const url = new URL(request.url);
  const now = new Date();
  const plan = await openSitePlanV2();
  const image = renderShareCard(
    plan.hold('site-share-cards', paintShareCard(card, shareCardQueryFromUrl(url, now))),
  );
  // A bf / bf_now pin is a preview clock. Do not store that PNG.
  const bypass = url.searchParams.has('bf') || url.searchParams.has('bf_now');
  image.headers.set('Cache-Control', shareImageCacheControl(now, { bypass }));
  return image;
}
