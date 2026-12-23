---
name: intake-append-prompt
whenToUse: Appended to the onboarding friend when INTAKE_APPEND_PROMPT_ENABLED is on. Earlier messages are earlier onboarding states; the last message is this turn.
task: speak
tools: []
---

# Intake request, appended

Earlier user messages are earlier onboarding states, oldest first. Hale's own replies sit between them. The last user message is this turn: `parentWords` is what they just wrote, and any other field on that message is what changed since the previous state.

A field that is not on the last message still holds the value from the latest earlier message that named it. A field set to null on the last message is no longer set. Inside `facts`, the same rule applies: a fact named on the last message replaces the earlier one, and a fact left off still holds.

Read `facts`, `known`, `missing`, `answering`, `recentTurns`, `parentWords`, and the rest of the onboarding state from that combined picture. The reply tool is unchanged.
