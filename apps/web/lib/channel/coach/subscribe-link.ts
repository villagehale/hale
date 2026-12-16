import { type RegisteredTool, defineTool } from '@hale/agent';
import { z } from 'zod';
import { type SubscribeOffer, subscribeOffer } from '~/lib/billing/subscribe-link';
import { hasLinkShape, noteLinkGate } from '~/lib/format/link-shape';

/**
 * `share_subscribe_link` — the parent's own checkout or join link, or the date
 * paid plans open. The model writes the line. Code appends the URL from
 * subscribeOffer, the same way a referral link is appended. A URL in the line
 * is one the model composed.
 */

export interface SubscribeShare {
  line: string;
  link: string;
}

const NO_LINK =
  /don'?t have a link|do not have a link|no link to (?:subscribe|upgrade|pay)|cannot (?:send|give) (?:you )?a link/i;

export function subscribeLineViolations(line: string): string[] {
  const text = line.trim();
  if (text === '') return ['The line was empty.'];
  if (hasLinkShape(text)) {
    noteLinkGate('subscribe', 'redraft');
    return [
      'The line contains a link. Do not write one. When checkout is live the real link is added after your message, and any URL you compose is one you invented.',
    ];
  }
  if (NO_LINK.test(text)) {
    return [
      'Do not say you have no link. When the result names paidPlansOpen, say paid plans open on that date, plainly and warmly, in your own words. When checkout is live, the link is added for you.',
    ];
  }
  return [];
}

export function subscribeBlock(share: SubscribeShare): string {
  return `${share.line} ${share.link}`;
}

export function shareSubscribeLinkTool(input: {
  familyId: string;
  now: Date;
  env?: Record<string, string | undefined>;
  origin?: string;
  onShare: (share: SubscribeShare) => void;
}): RegisteredTool {
  return defineTool({
    name: 'share_subscribe_link',
    description:
      'When a parent asks to subscribe, upgrade, or pay for Hale, or asks if it is free, what it costs, or about plans. Answer from `plans` first, in your own words. `line` is your own sentence, with no URL. When checkout is live the real link is added after your message. When it is not, the result is paidPlansOpen and you say paid plans open on that date, plainly and warmly. Never say you do not have a link, and never write a URL.',
    inputSchema: z.object({ line: z.string().min(1) }),
    inputExamples: [{ line: 'Here is the link to start a paid plan.' }],
    monetary: false,
    registersOnly: true,
    touchesChildContent: false,
    handler: async ({ line }) => {
      const violations = subscribeLineViolations(line);
      if (violations.length > 0) {
        throw new Error(
          `That line cannot be sent. ${violations.join(' ')} Call share_subscribe_link again with a fixed one.`,
        );
      }
      const offer: SubscribeOffer = subscribeOffer({
        familyId: input.familyId,
        now: input.now,
        ...(input.env ? { env: input.env } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
      });
      if (offer.kind === 'opens') return { paidPlansOpen: offer.on };
      input.onShare({ line: line.trim(), link: offer.url });
      return { shared: true as const };
    },
  });
}
