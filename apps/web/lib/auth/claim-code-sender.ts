import { linqPhoneOutboundConfigured } from '~/lib/channel/linq/config';
import { createOutboundTransport } from '~/lib/channel/outbound-transport';
import { previewFakeInboundRefusal } from '~/lib/channel/preview-capture-transport';
import { type OtpSender, createOtpSender } from '~/lib/channels/otp-sender';

/**
 * The sign-in code's way out of the building.
 *
 * The claim flow is wired to the shared outbound door (`createOutboundTransport`:
 * Linq on `LINQ_FROM_E164`), through the same OtpSender seam and the same message
 * copy.
 *
 * Rule #11: an absent transport is a NAMED outcome, not a silent nothing — no Linq
 * config yields a sender that reports `not_configured`, which the caller logs and
 * the UI never mistakes for a code being on its way.
 *
 * `connectLink` (VIL-882): on a Preview fake-door deploy the texted connect link's code, and
 * no other, leaves through the outbound door, which there captures it for a fake family and
 * refuses any number outside +1 437-555. Its caller turns that refusal into `send_failed`;
 * the other doors stay main, so their one answer for every number holds.
 */
export function createClaimCodeSender(opts: { connectLink?: boolean } = {}): OtpSender {
  const captured = opts.connectLink === true && previewFakeInboundRefusal() === null;
  if (!linqPhoneOutboundConfigured() && !captured) return createOtpSender(null);
  const transport = createOutboundTransport();
  return createOtpSender({
    async sendSms(to, body) {
      await transport.send({ to, body });
    },
  });
}
