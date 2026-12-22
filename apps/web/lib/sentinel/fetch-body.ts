import { extractText, getDocumentProxy } from 'unpdf';
import type { GoogleFetch } from '~/lib/integrations/sync';

/**
 * On-demand Gmail body fetch — the only place this pipeline reads a full email
 * body. Callers are the sentinel and the family screen, which reads it before the
 * scope judgment. Built against E1's `GoogleFetch` seam (apps/web/lib/integrations/sync.ts)
 * so it shares the same mockable shape as the read-only connector sync; this
 * function does not touch a token store or cursor, it just re-fetches one
 * message by id with a caller-supplied access token.
 *
 * Retention (rule #1 / E1 policy): the returned body is TRANSIENT — held only in
 * the caller's stack frame for the extraction call. `BODY_RETENTION` names that
 * policy for grep-ability: there is no persistence, so no TTL to expire. Nothing
 * in this module writes the body anywhere; `SentinelClassification` (types.ts)
 * has no body field, so a body can't leak downstream by accident.
 */
export const BODY_RETENTION = 'transient-per-extraction-call' as const;

/** One PDF, bounded. A confirmation that lives only in the attachment still fits. */
export const PDF_ATTACHMENT_MAX_BYTES = 2_000_000;
export const PDF_ATTACHMENT_MAX_CHARS = 8_000;

interface GmailMessagePart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailMessagePart[];
}

interface GmailMessageFullResponse {
  payload?: GmailMessagePart;
}

interface GmailAttachmentResponse {
  data?: string;
  size?: number;
}

export interface GmailPlainMessage {
  plain: string;
  from: string | null;
}

/**
 * MIME stubs that stand in for a missing body. This is not intent detection:
 * the phrases are the ones mail clients write when they refuse the HTML part.
 */
const HTML_PLACEHOLDER =
  /(?:blocked html|html (?:was |is )?(?:blocked|not supported)|requires html|view (?:this|the) (?:email|message) in (?:your )?browser|email client does not support|cannot display html|enable html)/i;

function decodeBase64Url(data: string): string {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64').toString('utf8');
}

function decodeBase64UrlBytes(data: string): Buffer {
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

/** Depth-first search for the first part matching `mimeType`. Gmail nests plain
 * and html alternatives under `multipart/alternative`, so a plain part can be
 * several levels deep. */
function findPart(part: GmailMessagePart | undefined, mimeType: string): GmailMessagePart | null {
  if (!part) return null;
  if (part.mimeType === mimeType && part.body?.data) return part;
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) return found;
  }
  return null;
}

function collectPdfParts(part: GmailMessagePart | undefined, out: GmailMessagePart[]): void {
  if (!part) return;
  const mime = part.mimeType?.toLowerCase() ?? '';
  const name = part.filename?.toLowerCase() ?? '';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) out.push(part);
  for (const child of part.parts ?? []) collectPdfParts(child, out);
}

/** Crude tag strip for the html-only fallback — good enough for an LLM read, not
 * a rendering surface. */
function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function headerValue(part: GmailMessagePart | undefined, name: string): string {
  const found = part?.headers?.find((header) => header.name?.toLowerCase() === name);
  return typeof found?.value === 'string' ? found.value : '';
}

function collapsed(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * True when the plain part is missing real content and the HTML part is the
 * message. A short real note stays plain: HTML has to be the richer read, or
 * the plain text has to be an HTML-placeholder stub.
 */
export function plainTextIsStub(plain: string, htmlText: string): boolean {
  const p = collapsed(plain);
  const h = collapsed(htmlText);
  if (h.length === 0) return false;
  if (p.length === 0) return true;
  if (h.length <= p.length) return false;
  if (p.length <= 400 && HTML_PLACEHOLDER.test(p)) return true;
  if (p.length <= 240 && h.length >= Math.max(320, p.length * 3)) return true;
  return false;
}

/** Empty, or only an HTML-placeholder stub. A short real sentence is useful. */
export function bodyHasUsefulContent(text: string): boolean {
  const t = collapsed(text);
  if (t.length === 0) return false;
  if (t.length <= 400 && HTML_PLACEHOLDER.test(t)) return false;
  return true;
}

function textFromParts(payload: GmailMessagePart | undefined): string {
  const plainPart = findPart(payload, 'text/plain');
  const htmlPart = findPart(payload, 'text/html');
  const plain = plainPart?.body?.data ? decodeBase64Url(plainPart.body.data) : '';
  const html = htmlPart?.body?.data ? stripHtml(decodeBase64Url(htmlPart.body.data)) : '';

  if (plain && html && plainTextIsStub(plain, html)) return html;
  if (plain) return plain;
  if (html) return html;

  // Non-multipart message: the body rides directly on payload.body.
  if (payload?.body?.data) return decodeBase64Url(payload.body.data);

  return '';
}

async function pdfBytesOf(
  messageId: string,
  part: GmailMessagePart,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<Buffer | null> {
  const size = part.body?.size;
  if (typeof size === 'number' && size > PDF_ATTACHMENT_MAX_BYTES) return null;
  if (part.body?.data) {
    const bytes = decodeBase64UrlBytes(part.body.data);
    return bytes.length > PDF_ATTACHMENT_MAX_BYTES ? null : bytes;
  }
  const attachmentId = part.body?.attachmentId;
  if (!attachmentId) return null;
  const res = await googleFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    accessToken,
  );
  if (!res.ok) {
    throw new Error(`gmail attachments.get ${res.status}`);
  }
  const data = (await res.json()) as GmailAttachmentResponse;
  if (typeof data.data !== 'string' || data.data.length === 0) return null;
  const bytes = decodeBase64UrlBytes(data.data);
  if (bytes.length > PDF_ATTACHMENT_MAX_BYTES) return null;
  return bytes;
}

async function textFromPdfBytes(bytes: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const extracted = await extractText(pdf, { mergePages: true });
  const text = Array.isArray(extracted.text) ? extracted.text.join('\n') : extracted.text;
  return text.replace(/\s+/g, ' ').trim().slice(0, PDF_ATTACHMENT_MAX_CHARS);
}

async function withPdfIfNeeded(
  messageId: string,
  payload: GmailMessagePart | undefined,
  body: string,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<string> {
  if (bodyHasUsefulContent(body)) return body;
  const pdfs: GmailMessagePart[] = [];
  collectPdfParts(payload, pdfs);
  const first = pdfs[0];
  if (!first) return body;
  try {
    const bytes = await pdfBytesOf(messageId, first, accessToken, googleFetch);
    if (bytes === null) {
      console.warn({ reason: 'pdf_unread' }, 'gmail body: pdf attachment unread');
      return body;
    }
    const extracted = await textFromPdfBytes(bytes);
    if (!bodyHasUsefulContent(extracted)) {
      console.warn({ reason: 'pdf_empty' }, 'gmail body: pdf attachment unread');
      return body;
    }
    return extracted;
  } catch (err) {
    console.warn(
      { reason: 'pdf_unread', err: err instanceof Error ? err.constructor.name : 'unknown' },
      'gmail body: pdf attachment unread',
    );
    return body;
  }
}

async function bodyOf(
  messageId: string,
  payload: GmailMessagePart | undefined,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<string> {
  return withPdfIfNeeded(messageId, payload, textFromParts(payload), accessToken, googleFetch);
}

/**
 * One full-message read: the plain-text body and the From header. Prefers
 * `text/plain` when it holds the message; a stub plain part yields to
 * tag-stripped `text/html`. When that body still has no useful content, one
 * PDF attachment is read and its text is what the alert lane sees. A message
 * with neither part returns an empty string rather than throwing, since a
 * body-less fetch is a legitimate email, not a caller error.
 */
export async function fetchGmailPlainMessage(
  messageId: string,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<GmailPlainMessage> {
  const res = await googleFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=full`,
    accessToken,
  );
  if (!res.ok) {
    throw new Error(`gmail messages.get ${res.status}`);
  }
  const data = (await res.json()) as GmailMessageFullResponse;
  const from = headerValue(data.payload, 'from');
  return {
    plain: await bodyOf(messageId, data.payload, accessToken, googleFetch),
    from: from.length > 0 ? from : null,
  };
}

/** The plain-text body only. The family screen uses {@link fetchGmailPlainMessage}. */
export async function fetchGmailMessageBody(
  messageId: string,
  accessToken: string,
  googleFetch: GoogleFetch,
): Promise<string> {
  return (await fetchGmailPlainMessage(messageId, accessToken, googleFetch)).plain;
}
