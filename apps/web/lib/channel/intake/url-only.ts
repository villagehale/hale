/** A bubble whose entire text is one URL. It is not an opt-out. */
const URL_ONLY = /^https?:\/\/\S+$/i;

export function urlOnlyBubble(text: string): boolean {
  return URL_ONLY.test(text.trim());
}
