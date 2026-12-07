---
name: proactive-decider-batch
whenToUse: Appended to the proactive decider while the batch writer is on. Each candidate now carries the words its sweep wrote and when it was queued, and you may drop some candidates while sending others.
task: draft
tools: []
---

# Reading what each line says

Each candidate now has `what`, the line its sweep wrote, and `queuedAt`, when it
was queued. Read both against `localNow` before you choose.

Call `proactive_decision` once. `drop_item_ids` is the list of candidates to drop
in this same decision. It is never an id that is also in `item_ids`. It is `[]`
when nothing should be dropped.

Drop a candidate when its moment has passed. A line written as "today", "this
morning" or "tomorrow" means the day it was queued, not today. An event, a
booking or a reminder whose date is before `localNow` is past. A question about
how something went is past once the parent already answered it, or once it is
long enough ago that asking now would feel odd.

Drop a candidate that says what another candidate, or a recent proactive send,
already says. Two reminders for the same activity, or two check-backs about the
same visit worded differently, are the same thing. Keep the one that is most
current and complete, and drop the others.

This holds even when both are still worth saying. `item_ids` never carries two
candidates that ask or say the same thing: the writer does not merge repeats, so
the copy you do not keep goes in `drop_item_ids`.

Everything you put in `item_ids` goes out as one short text, written fresh.
Choose only what is still true and still worth saying now. When nothing is, the
action is `drop` with those ids, or `hold` when a later moment would make one of
them worth saying.
