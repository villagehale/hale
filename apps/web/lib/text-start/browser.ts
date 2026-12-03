import { textStartHref } from '~/lib/text-hale-target';

/**
 * Ask the mint endpoint for a token, then open the composer. A dark flag, a
 * missing distinct id, or a failed request still returns a composer href so
 * the tap is not a dead click. The token is whatever the server put in the
 * body; this function only chooses the URI shape for the device.
 */
export async function mintedTextStartHref(input: {
  ua: string | null;
  smsNumber: string;
  prefill: string;
  source: string | null;
  distinctId: string | null;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  let token: string | null = null;
  try {
    const response = await (input.fetchImpl ?? fetch)('/api/text-start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        distinctId: input.distinctId,
        source: input.source,
        prefill: input.prefill,
      }),
    });
    if (response.ok) {
      const payload = (await response.json()) as { enabled?: unknown; token?: unknown };
      if (payload.enabled === true && typeof payload.token === 'string') token = payload.token;
    }
  } catch {
    token = null;
  }
  return textStartHref({
    ua: input.ua,
    smsNumber: input.smsNumber,
    prefill: input.prefill,
    source: input.source,
    token,
  });
}
