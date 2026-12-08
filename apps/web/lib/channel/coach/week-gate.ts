/**
 * VIL-952 · which texts get the week read before the coach's first step. Only a text
 * about the parent's own days does: their list or calendar, whether they are free, a
 * fit, a clash, or a class they just paid for. Every other text goes without it, so the
 * model is not handed calendar lines it would then volunteer.
 *
 * A latency gate, never a decision about what the parent is told: a text it misses
 * still has `lookup_week` as a tool, and the model reads the week itself. So a plain
 * deterministic match is enough, and no model call is spent on it.
 */

const EN =
  /\b(?:my|our)\s+(?:list|week|day|days|calendar|schedule|plans?|agenda)\b|\b(?:calendar|schedule|agenda)\b|\b(?:free|busy|available)\b|\b(?:conflicts?|clash(?:es)?|overlaps?)\b|\bfits?\b|\bworks?\s+(?:for|with|around)\b|\bwhat\s+about\s+(?:today|tonight|tomorrow|this\s+week)\b|^what'?s\s+on\s+(?:today|tonight|tomorrow)\s*\??$|\bwhat'?s\s+(?:on\s+)?(?:for\s+)?(?:me|us)\b|\b(?:paid|signed\s+up|registered|enrolled|booked)\b/i;

const FR =
  /\b(?:mon|ma|mes|notre|nos)\s+(?:liste|semaine|journée|journee|calendrier|agenda|horaire|programme)\b|\b(?:calendrier|agenda|horaire)\b|\b(?:libres?|occupée?s?|disponibles?|conflit|chevauche)\b|\b(?:payé|paye|inscrit|inscrite|réservé|reserve)\b/i;

const ZH = /日程|日历|行程|安排|有空|没空|冲突|撞|时间表|清单|报名了|付了|已付|订了/;

/** True when the text is about the parent's own days, so the week is read up front. */
export function weekReadNeeded(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  return EN.test(trimmed) || FR.test(trimmed) || ZH.test(trimmed);
}
