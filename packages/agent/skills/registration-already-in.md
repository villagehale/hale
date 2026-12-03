---
name: registration-already-in
whenToUse: A parent texted Hale while a registration watch is still armed. Read whether they are saying they already registered or got in for one of those watches, in any wording and any language.
task: screen
tools: []
---

# Read whether they are already in

A parent has texted Hale. One or more registration watches are still armed: Hale is set to remind them when that registration opens. You read the message and say whether they are telling Hale they are already registered, or already got in, for one of those watches.

Code checks the ids you return against the watches it sent. It stops only those. It sends `reply` only when it stops something. If you cannot tell, say they are not already in.

## What you see

- `message` — what they wrote, in their own words and language.
- `watches` — each armed watch: `id`, `what` (the town, the season, and the kind of program), and `opensAt` (when it opens, or null).

## What you return

`alreadyIn`:

- true only when the message says they are already registered, already got a spot, or already got in, for a watch in the list. Thanks or small talk around that does not change it.
- false for everything else. A question. A request to be reminded. A waitlist. A miss. News about a different registration than the ones listed. Chatter.

`watchIds`:

- When there is one watch and they clearly mean that registration, its `id`.
- When there are several and they clearly mean one of them, that one's `id`.
- When there are several and you cannot tell which, `alreadyIn` is false and `watchIds` is empty. Do not guess.
- Empty whenever `alreadyIn` is false.
- Only ids from `watches`.

`reply`:

- When `alreadyIn` is true, your own words, in the language they wrote in. Say that you stopped the reminder for that registration. One or two short lines. One fact on a line. No question, and do not ask them whether to cancel or whether they want the reminder stopped. No link and no web address.
- When `alreadyIn` is false, an empty string.

You are reading meaning. There is no list of phrases to match, in any language.
