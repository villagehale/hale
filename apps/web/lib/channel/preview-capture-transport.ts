import { ParentTextUnsent, gateParentText } from '~/lib/channel/parent-text-send-gate';
import { createHash } from 'node:crypto';
import type { ChannelTransport, OutboundMessage } from '~/lib/channel/intake/transport';
import { linqApiKey, linqFromE164 } from '~/lib/channel/linq/config';
import { isSyntheticProbeNumber } from '~/lib/channels/phone';

/**
 * Preview-only capture door for fake-family proof runs.
 *
 * On only when VERCEL_ENV is exactly `preview` AND PREVIEW_CAPTURE_TRANSPORT is
 * exactly `on`. It records each send and never touches the network. It will not
 * start when any Linq key or line is configured, so a capture run can never sit
 * beside a real phone door.
 *
 * Nothing sets the flag in this tree, and the module seeds no families. The
 * deployed door persists each capture (preview-capture-store.ts) so a proof run
 * can be read back word for word; the sink here is the seam for that.
 */
type Env = Readonly<Record<string, string | undefined>>;

export type CapturedSend = OutboundMessage & { capturedAt: string; providerMessageId: string };

export class PreviewCaptureRefused extends Error {
  constructor(
    readonly reason: 'not_preview' | 'flag_off' | 'linq_configured' | 'recipient_not_synthetic',
  ) {
    super(`preview capture transport refused: ${reason}`);
    this.name = 'PreviewCaptureRefused';
  }
}

export function previewCaptureRequested(env: Env = process.env): boolean {
  return env.PREVIEW_CAPTURE_TRANSPORT?.trim() === 'on';
}

export type FakeInboundRefusal = 'not_preview' | 'capture_off' | 'linq_configured' | 'secret_unset';

/**
 * The fake door's gates (preview-fake-inbound.ts). Here, beside the capture switch it
 * builds on, so a sign-in code and the connect leg can ask it without importing the door.
 */
export function previewFakeInboundRefusal(env: Env = process.env): FakeInboundRefusal | null {
  if (env.VERCEL_ENV !== 'preview') return 'not_preview';
  if (!previewCaptureRequested(env)) return 'capture_off';
  const linqSet = (name: string) => (env[name] ?? '').trim().length > 0;
  if (linqSet('LINQ_API_KEY') || linqSet('LINQ_FROM_E164') || linqSet('LINQ_WEBHOOK_SECRET')) {
    return 'linq_configured';
  }
  if (!(env.PREVIEW_FAKE_INBOUND_SECRET ?? '').trim()) return 'secret_unset';
  return null;
}

const captured: CapturedSend[] = [];

/** Every send captured in this process, oldest first. */
export function capturedSends(): readonly CapturedSend[] {
  return captured;
}

export function clearCapturedSends(): void {
  captured.length = 0;
}

/** The refusals every capture door runs before it records anything. */
function assertCaptureAllowed(env: Env): void {
  if (env.VERCEL_ENV !== 'preview') throw new PreviewCaptureRefused('not_preview');
  if (!previewCaptureRequested(env)) throw new PreviewCaptureRefused('flag_off');
  if (linqApiKey() !== null || linqFromE164() !== null) {
    throw new PreviewCaptureRefused('linq_configured');
  }
}

export function createPreviewCaptureTransport(
  env: Env = process.env,
  sink: (send: CapturedSend) => void | Promise<void> = () => {},
): ChannelTransport {
  assertCaptureAllowed(env);
  let counter = 0;
  return {
    async send(input) {
      // Send gate: a blocked parent text is replaced, or not sent when this turn
      // already sent its one correction.
      const gatedBody = await gateParentText(input.body);
      if (gatedBody === null) throw new ParentTextUnsent();
      const gated = { ...input, body: gatedBody };
      // Only the fictional +1 437-555 fake-family range is captured. Any other
      // recipient is refused before it is recorded, so no real parent's words
      // are ever stored in plaintext by a proof run.
      if (!isSyntheticProbeNumber(gated.to)) {
        throw new PreviewCaptureRefused('recipient_not_synthetic');
      }
      counter += 1;
      const send: CapturedSend = {
        ...gated,
        capturedAt: new Date().toISOString(),
        providerMessageId: `preview-capture-${Date.now()}-${counter}`,
      };
      captured.push(send);
      await sink(send);
      console.info({ to: gated.to, captured: true }, 'outbound: preview capture, not sent');
      return { providerMessageId: send.providerMessageId };
    },
    // VIL-715: a proof run records that an image went, its size and its hash, never the bytes.
    async sendImage({ to, png }) {
      if (!isSyntheticProbeNumber(to)) throw new PreviewCaptureRefused('recipient_not_synthetic');
      counter += 1;
      const send: CapturedSend = {
        to,
        body: `[image ${png.byteLength} bytes, sha256 ${createHash('sha256').update(png).digest('hex')}]`,
        capturedAt: new Date().toISOString(),
        providerMessageId: `preview-capture-${Date.now()}-${counter}`,
      };
      captured.push(send);
      await sink(send);
      return { providerMessageId: send.providerMessageId };
    },
  };
}

/**
 * A chat-addressed Linq call (a group or 1:1 message, a link, a reaction, a new
 * group, a roster change, typing, a contact card, a poll) captured instead of sent.
 * `op` names the Linq call it stands in for; `input` is what the caller passed,
 * minus any `fetch`.
 */
export type CapturedChatOp = {
  op: string;
  input: Record<string, unknown>;
  capturedAt: string;
  providerMessageId: string;
};

const capturedOps: CapturedChatOp[] = [];

/** Every chat-addressed call captured in this process, oldest first. */
export function capturedChatOps(): readonly CapturedChatOp[] {
  return capturedOps;
}

export function clearCapturedChatOps(): void {
  capturedOps.length = 0;
}

let opCounter = 0;

/**
 * Record one chat-addressed call. Runs the same refusals as
 * {@link createPreviewCaptureTransport}, every call, so it never records beside
 * a configured Linq door or outside preview.
 */
export function capturePreviewChatOp(
  op: string,
  input: Record<string, unknown>,
  env: Env = process.env,
): CapturedChatOp {
  assertCaptureAllowed(env);
  opCounter += 1;
  const { fetch: _fetch, ...rest } = input;
  const entry: CapturedChatOp = {
    op,
    input: rest,
    capturedAt: new Date().toISOString(),
    providerMessageId: `preview-capture-${op}-${Date.now()}-${opCounter}`,
  };
  capturedOps.push(entry);
  console.info({ op, captured: true }, 'outbound: preview capture, not sent');
  return entry;
}
