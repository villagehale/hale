const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Stripe session metadata key and checkout query key for the PostHog session id. */
export const ANALYTICS_SESSION_ID_KEY = 'ph_session_id';

/** A PostHog session id, or null. It is a UUID, so nothing a visitor typed passes. */
export function analyticsSessionId(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}
