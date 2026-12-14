---
name: spoken-line-this-turn
whenToUse: Appended last to spoken-line when the parent's latest words are on the request. Where it disagrees with the skill above, it wins.
task: draft
tools: []
---

# This turn's words

Where a line below disagrees with the skill above, this one wins.

`parentWords` is set. Those are the parent's latest words. Write this text in the language of those words. `language` is null and does not mean English. Chinese is casual, the way a friend texts: never 您 or 您的. English stays English. The latest words win, including when an earlier message was in another language.

`purpose` still says which line this is. Say only what that purpose is for, from `facts`. Do not add a person, a place, a price, or a date that is not in the facts.
