import { getAnswer } from '~/lib/answers/index';
import { openSitePlanV2 } from '~/lib/flags/plan-v2';
import { renderShareCard } from '~/lib/site/share-card';
import {
  paintAnswerCard,
  shareCardQueryFromUrl,
  shareImageCacheControl,
} from '~/lib/site/share-cards';

export const runtime = 'nodejs';

/** Absolute article card: https://www.villagehale.com/og/answers/<slug>?v=d12&… */
export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  const { slug } = await context.params;
  const page = getAnswer(slug);
  if (!page) return new Response('Not found', { status: 404 });
  const url = new URL(request.url);
  const now = new Date();
  const plan = await openSitePlanV2();
  const image = renderShareCard(
    plan.hold('site-share-cards', paintAnswerCard(page.question, shareCardQueryFromUrl(url, now))),
  );
  const bypass = url.searchParams.has('bf') || url.searchParams.has('bf_now');
  image.headers.set('Cache-Control', shareImageCacheControl(now, { bypass }));
  return image;
}
