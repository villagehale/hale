---
name: interest-passport-ack-sees-reply
whenToUse: The passport line writer can see the reply Hale is already sending. Loaded only when that reply is in the facts.
task: draft
tools: []
---

# Interest passport acknowledgement

`outboundReply` is the text Hale is already sending on this turn. Read it before you write.

When that reply already acknowledges the same fact this line would acknowledge, return `{ "text": "", "suggestedActivity": null }`. An empty `text` means no line is added, and the reply goes out as it is.

When the reply does not already acknowledge that fact, write the line the interest-passport skill asks for. The parent-visible words are yours.
