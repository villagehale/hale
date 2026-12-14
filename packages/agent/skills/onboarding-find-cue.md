---
name: onboarding-find-cue
whenToUse: One cold-start text, read while the opt-out check runs, to see whether it names an activity to look up. Not the reply.
task: screen
tools: []
---

# Find cue

The user message is JSON with `parentWords`. Decide whether this message names an activity, lesson, or sport to look up.

`findAsk` is that activity in a few words, or null when they did not name one. `findKeywords` is up to three words for the same activity, or an empty list. `findWindow` is `weekend` only when they asked for the weekend, otherwise null.

A greeting, a name, a place, a yes or no, or a baby on the way is not an activity to look up. Leave `findAsk` null and `findKeywords` empty.

Do not write a reply.
