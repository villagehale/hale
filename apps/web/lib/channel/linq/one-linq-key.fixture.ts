import { vi } from 'vitest';

/**
 * Linq's side of the wire for the one-key tests. A POST under a key Linq already took is
 * answered with that message and puts nothing on the phone
 * (https://docs.linqapp.com/guides/messaging/sending-messages/). Faults apply to POSTs that
 * carry a message, in order; a POST past the last fault is accepted.
 */
export type LinqFault = {
  /** Whether Linq took the message before it answered this way. */
  landed: boolean;
  status?: number;
  code?: number;
  drop?: 'timeout' | 'network';
  noId?: true;
  /** No fault: this POST is accepted, so the next fault meets the next one. */
  accept?: true;
  /** Refused before Linq looks at the key, so a key it already took does not answer it. */
  beforeKey?: true;
};

export const linqTimeout = (landed: boolean): LinqFault => ({ drop: 'timeout', landed });

type Post = {
  key: string | undefined;
  text: string;
  replyTo?: string;
  mention?: string;
  effect?: string;
  card?: true;
};

type WireMessage = {
  idempotency_key?: string;
  reply_to?: { message_id?: string };
  effect?: { name?: string };
  parts?: Array<{ value?: string; mention?: string }>;
  experience?: { params?: { url?: string } };
};

export function fakeLinq(
  faults: readonly LinqFault[] = [],
  opts: { remembersRefusals?: boolean; directChat?: string } = {},
) {
  const queue = [...faults];
  const posts: Post[] = [];
  const bubbles: string[] = [];
  const taken = new Map<string, string>();
  const refused = new Map<string, LinqFault>();
  const accepted = (id: string) =>
    Response.json(
      { message: { id }, chat: { id: opts.directChat ?? 'chat-new', message: { id } } },
      { status: 201 },
    );
  const refusal = (fault: LinqFault) =>
    Response.json(
      { error: { code: fault.code ?? `http_${fault.status}` } },
      { status: fault.status },
    );
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') {
      return Response.json({ chats: [{ id: opts.directChat, is_group: false }] });
    }
    const message = (JSON.parse(String(init?.body ?? '{}')) as { message?: WireMessage }).message;
    if (!message) return Response.json({}, { status: 200 });
    const key = message.idempotency_key;
    const part = message.parts?.[0];
    const text = part?.value ?? message.experience?.params?.url ?? '';
    posts.push({
      key,
      text,
      ...(message.reply_to?.message_id ? { replyTo: message.reply_to.message_id } : {}),
      ...(part?.mention ? { mention: part.mention } : {}),
      ...(message.effect?.name ? { effect: message.effect.name } : {}),
      ...(message.experience ? { card: true as const } : {}),
    });
    const next = queue.shift();
    const fault = next?.accept ? undefined : next;
    if (fault?.beforeKey) return refusal(fault);
    const before = key ? taken.get(key) : undefined;
    const remembered = key ? refused.get(key) : undefined;
    if (before && fault === undefined) return accepted(before);
    if (!before && remembered) return refusal(remembered);
    if (!before && (fault?.landed ?? true)) {
      const id = `linq-${bubbles.length + 1}`;
      bubbles.push(text);
      if (key) taken.set(key, id);
    }
    if (!fault) return accepted(`linq-${bubbles.length}`);
    if (fault.drop === 'timeout') throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    if (fault.drop === 'network') throw new TypeError('fetch failed');
    if (fault.noId) return Response.json({}, { status: 201 });
    if (!fault.landed && opts.remembersRefusals && key) refused.set(key, fault);
    return refusal(fault);
  });
  return {
    fetch: fetchImpl as unknown as typeof fetch,
    posts,
    bubbles,
    keys: () => posts.map((post) => post.key),
  };
}
