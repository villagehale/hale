import { createHmac, hkdfSync } from 'node:crypto';

/**
 * Deterministic keyed blind index for a phone number. AES-256-GCM (string-cipher)
 * uses a random IV, so two encryptions of the same number never match — the encrypted
 * blob is not queryable by equality. The inbound-SMS webhook (A3) must resolve an
 * incoming `From` number → parent, which needs an equality-searchable column. This is
 * that column's value: HMAC-SHA256 of the CANONICAL E.164 (callers must normalize via
 * normalizePhoneE164 first), so the same number always yields the same index while the
 * raw number stays out of the DB.
 *
 * KEY SEPARATION without a new provisioned secret: the HMAC key is HKDF-derived from
 * APP_ENCRYPTION_KEY under a fixed context label, so it is distinct from the AES
 * encryption key (a leaked index is not an oracle for the encryption key) yet needs no
 * separate pepper env — the blind index works the moment APP_ENCRYPTION_KEY is set,
 * with no extra provisioning gate.
 */

const KEY_BYTES = 32;
/** Context label separating the blind-index subkey from the encryption key. Bumping
 * the version means a full re-index (every stored hash changes), so it is pinned. */
const BLIND_INDEX_INFO = 'hale-phone-blind-index-v1';
/** The EMAIL subkey's own label. Separate from the phone one on purpose: the two index
 * different identifier spaces, and deriving both from one label would let a hash
 * collected from one surface be probed against the other. */
const EMAIL_BLIND_INDEX_INFO = 'hale-email-blind-index-v1';
/** Google `sub`, not an email. A separate label so a phone or mail hash cannot collide. */
const GOOGLE_ACCOUNT_BLIND_INDEX_INFO = 'hale-google-account-blind-index-v1';
/** The kid-relevance cache key. Its own label: it hashes calendar and mail text. */
const KID_RELEVANCE_INPUT_INFO = 'hale-kid-relevance-input-v1';
/** A Linq chat id. Its own label: chat ids are a provider's identifiers, not a person's. */
const LINQ_CHAT_BLIND_INDEX_INFO = 'hale-linq-chat-blind-index-v1';
/** A Linq group handle that is not a phone, such as an Apple-ID address. Its own label: an
 * address hashed here must not be probeable against the email index. */
const LINQ_HANDLE_BLIND_INDEX_INFO = 'hale-linq-handle-blind-index-v1';
/** What an email-alert claim was about (an instant, an event ref or a message id). Its own
 * label: an instant is low-entropy, so an unkeyed digest of it is a lookup table. */
const EMAIL_ALERT_ANCHOR_INFO = 'hale-email-alert-anchor-v1';
/** A stored opt-out reading. Its own label: the input is the parent's words, and a
 * phone or email hash must not be probeable against this table. */
const OPT_OUT_READING_INFO = 'hale-opt-out-reading-v1';

function loadKeyMaterial(): Buffer {
  const raw = process.env.APP_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error('APP_ENCRYPTION_KEY is not set — cannot compute a phone blind index');
  }
  const key = Buffer.from(raw, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `APP_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length}) — generate one with \`openssl rand -base64 32\``,
    );
  }
  return key;
}

/** HKDF-derived HMAC key, distinct from the AES encryption key (key separation). */
function blindIndexKey(info: string = BLIND_INDEX_INFO): Buffer {
  return Buffer.from(hkdfSync('sha256', loadKeyMaterial(), Buffer.alloc(0), info, KEY_BYTES));
}

/**
 * The blind-index value for a CANONICAL E.164 number (as returned by
 * normalizePhoneE164). Deterministic hex digest — store it in
 * parent_channels.phone_e164_hash and look an inbound number up by equality.
 */
export function phoneBlindIndex(e164Canonical: string): string {
  return createHmac('sha256', blindIndexKey()).update(e164Canonical).digest('hex');
}

/**
 * The blind-index value for a LOWERCASED email address (as returned by
 * parseEmailAddress). The inbound-email leg keys its rate limiter on this rather than on
 * the address itself: `rate_limits.identifier` is an ordinary queryable column, and a
 * parent's address is PII that has no business sitting in it in plaintext (rule #1) —
 * the same reasoning that keeps raw phone numbers out of the same table.
 *
 * Callers must lowercase first. Two spellings of one address would otherwise hash to two
 * different keys and each get its own budget.
 */
export function emailBlindIndex(addressLowercased: string): string {
  return createHmac('sha256', blindIndexKey(EMAIL_BLIND_INDEX_INFO))
    .update(addressLowercased)
    .digest('hex');
}

/** Equality key for a Google account `sub`. The raw subject is not stored. */
export function googleAccountBlindIndex(sub: string): string {
  return createHmac('sha256', blindIndexKey(GOOGLE_ACCOUNT_BLIND_INDEX_INFO))
    .update(sub)
    .digest('hex');
}

/**
 * The kid-relevance verdict cache key for one judge input (its title, place, sender and the
 * family's children). Keyed so the stored hash is no oracle for a guessed title; a rotated
 * key changes every hash, so the judge asks again.
 */
export function kidRelevanceInputIndex(input: string): string {
  return createHmac('sha256', blindIndexKey(KID_RELEVANCE_INPUT_INFO)).update(input).digest('hex');
}

/**
 * Equality key for a Linq chat id, so an immutable audit row can say which chat a draft
 * was asked in without holding the provider's id (VIL-525).
 */
export function linqChatBlindIndex(chatId: string): string {
  return createHmac('sha256', blindIndexKey(LINQ_CHAT_BLIND_INDEX_INFO))
    .update(chatId)
    .digest('hex');
}

/**
 * Equality key for a group chat handle that is not a phone number. Callers trim and
 * lowercase first, so one Apple ID keys one row however Linq spelled it.
 */
export function linqHandleBlindIndex(handleNormalized: string): string {
  return createHmac('sha256', blindIndexKey(LINQ_HANDLE_BLIND_INDEX_INFO))
    .update(handleNormalized)
    .digest('hex');
}

/**
 * Equality key for what an email-alert occasion claim was about, scoped by the caller to
 * the connection and thread. Keyed because the inputs are guessable: a stored unkeyed digest
 * of an instant could be reversed by hashing every quarter hour of a year. A rotated key
 * changes every anchor, so after a rotation the next email about an instant finds no
 * earlier claim by anchor and falls back to the bare occasion key.
 */
export function emailAlertAnchorIndex(anchor: string): string {
  return createHmac('sha256', blindIndexKey(EMAIL_ALERT_ANCHOR_INFO)).update(anchor).digest('hex');
}

/**
 * Key for one stored opt-out reading. HMAC under a key derived from
 * APP_ENCRYPTION_KEY, so a row is not an oracle for the words. A rotated key,
 * and every row written before this salt, misses and the model reads the text again.
 */
export function optOutReadingIndex(material: string): string {
  return createHmac('sha256', blindIndexKey(OPT_OUT_READING_INFO)).update(material).digest('hex');
}
