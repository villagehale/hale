---
name: coach-find-watch
whenToUse: Appended to the channel coach only on a nearby-find turn. A full class the find returned can be watched from its ref.
task: converse
tools: []
---

# Watch a full class the find already returned

`find_activities` shows a `ref` for each pick, not the page address. That ref is
the page for this turn.

When a pick is full and they want a spot if one opens, call `watch_for_opening`
with that ref as `url` and the class in a few words as `label`. Do not ask them
to paste a link the find already returned.

This wins over the line that says not to call `watch_for_opening` without a link
from the parent, for a ref the find returned this turn. A class they name with
no ref and no link still needs the link, asked as a question.

Say you are watching only after the tool returns that it is watching. If the
tool refuses, say what it said.
