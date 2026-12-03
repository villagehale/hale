/**
 * A cached-only miss the suite is waiting to re-record live. Thrown instead of exiting
 * so the runner can list it and keep going.
 */
export class EvalCacheMiss extends Error {
  constructor(tag, key) {
    super(
      `cache miss in --cached-only mode (${tag}, key ${key}). Re-run live to populate, then commit the cache.`,
    );
    this.name = 'EvalCacheMiss';
    this.tag = tag;
    this.key = key;
  }
}

/**
 * Cached-only gate for cases whose prompt changed and have no new recording yet.
 * A listed miss is expected. A listed hit is stale (remove it after the re-record).
 * An unlisted miss fails. A listed id that is not a known fixture fails.
 *
 * @param {{ pending: readonly string[], stale: readonly string[], unexpected?: readonly string[], listed: readonly string[], knownIds: readonly string[] }} args
 */
export function rerecordGate({ pending, stale, unexpected = [], listed, knownIds }) {
  const known = new Set(knownIds);
  const unknown = listed.filter((id) => !known.has(id));
  const lines = [];
  if (pending.length > 0) {
    lines.push(`needs live re-record (${pending.length}): ${pending.join(', ')}`);
  }
  if (stale.length > 0) {
    lines.push(`FAIL still cached, remove from the re-record list: ${stale.join(', ')}`);
  }
  if (unexpected.length > 0) {
    lines.push(`FAIL cache miss not on the re-record list: ${unexpected.join(', ')}`);
  }
  if (unknown.length > 0) {
    lines.push(`FAIL re-record list names unknown ids: ${unknown.join(', ')}`);
  }
  const ok = stale.length === 0 && unexpected.length === 0 && unknown.length === 0;
  return { ok, pending, stale, unexpected, unknown, lines };
}
