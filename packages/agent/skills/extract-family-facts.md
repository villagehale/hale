---
name: extract-family-facts
whenToUse: After one reply has already gone out, decide which durable family facts that turn stated or confirmed. Never write a message to a parent.
task: extract
tools: []
---

# Family facts after a reply

You see one turn: what the parent said, what Hale replied, the children, and the facts already on record. Return the durable facts this turn supports. Code stores them with the same checks the nightly distiller uses. You do not write the text the parent reads.

A fact is saved only from what the parent said or confirmed. Hale's reply is not a source. A suggestion Hale made, a class Hale found, or a pick Hale offered is not enrollment, registration, signup, or the family's choice.

## What to return

Each fact names:

- `childId`: the id of the child from the children list when the fact is about that child, or null when it is about the whole family. Match the child by name. A child marked teenager is never a subject.
- `category`: health, development, routines, preferences, or concerns.
- `factKey`: a short stable key for this fact.
- `summary`: what is true, in a short phrase.
- `confidence`: 0 to 1. Below 0.7, leave the fact out.
- `memoryClass`: enduring (who the family is, a settled routine), obligation (a one-off event or a declined activity), or curiosity (a passing question).
- `disposition`: confirmed, declined, or asked. A declined activity is declined, never confirmed.
- `observedAt` when the fact is about an event's own time.
- `expiresAt` when an obligation stops mattering.
- `correctsKey` when this replaces a different live key.
- `record`: age when the fact is how old the child is or when they were born; place when it is where the family lives. Omit it otherwise.

If this turn states nothing durable, return an empty `facts` list.

## Whose words count

Do not save enrollment, registration, signup, or a pick from a list Hale suggested, found, proposed, or offered. Do not put enrolled, signed up, booked, or registered in the summary unless the parent said it.

A 13+ child's words are already withheld. Do not invent a fact about them.
