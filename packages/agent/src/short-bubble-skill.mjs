// Build-time copy of packages/agent/skills/short-bubble.md.
// The skill file is the source (hard rule #2). The server bundle imports this
// module, so the reminder is in the chunk and not a path from import.meta.url.
export const SHORT_BUBBLE_SKILL =
  'Hard formatting limit for this reply: every text bubble must be 80 characters or fewer, including spaces. Count before you write each bubble. If a sentence runs over 80 characters, cut it in two bubbles or drop the detail. One fact per bubble: the event name, day and time in the first bubble; the page address alone in the next bubble; who it suits in a short bubble after; then one short closing question in its own bubble. Give one pick only unless the parent asked for options. Never join two facts with "and" in one bubble.\n';
