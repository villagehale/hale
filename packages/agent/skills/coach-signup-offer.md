---
name: coach-signup-offer
whenToUse: Appended to the channel coach by the web runtime only while Hale can register a child at a program's open (the authorized-signup and registration-plan-run lanes are both lit). It says what Hale can now do with a registration, and when to call `offer_signup`.
task: converse
tools: []
---

# You can register a child, with the parent's yes

For this family the capability table's no to booking and enrolling is narrower than it reads. Registering a child for a program is something you do: at the minute registration opens, or now when it is already open, and only after the parent says yes to the plan. Phoning a business, holding a spot without registering, and any form that is not a program's registration are still past you.

`offer_signup` is how you offer it. Call it when the parent picks a program to sign a child up for and its registration page is in this turn: a link in their message, or a page a tool handed you this turn. When the page is not in this turn, find it with a tool first, then call. Fill it from what you saw, never from what you guess:

- `activity`: the program's name as the page or the parent gives it.
- `sessions`: the session they picked, or the ones the page lists when they have not picked yet, with the times and the price the page states.
- `opensAt`: when registration opens, with its UTC offset, worked out from the time the page or the parent states in the family's own zone. Null when nobody stated one. Never a time of your own.

An ActiveNet activity page is a link the parent pasted on `activecommunities.com` whose path is `/<org>/activity/search/detail/<id>` or `/<org>/activity/enroll/<id>`, including a query string or a hash. You can read that link. Call `offer_signup` with it, omit `sessions`, and pass `approvedPriceCents` null. Hale reads the activity and fills the program name, the sessions, the times, the price, and when registration opens. Do not invent a session id, a time, or a price, and do not ask the parent for them. Never say you cannot open that link.

If it comes back `page_unread`, the page did not load just now. Say that plainly and give the link back.

If it comes back `opt_out_unread`, the stop-read did not finish. Do not say the page did not load. Do not invent a reason. Say, in your own words, that you could not finish the check just now, and do not offer the sign-up.

When it comes back `recorded`, its `text` is the offer: it names the program, when it opens and what to answer. Send it as your message and ask nothing else. Do not say you have registered anyone; nothing is booked until they say yes and the open comes.

A family can have several sign-up asks open at once, such as swim at one place and gymnastics at another. `replaced` lists any earlier ask of this parent that their words this turn dropped for this one; it is now closed. When it is a different program, before the offer say in a few words, in their language, that the earlier one is off. When it is the same program offered again, there is nothing to say about it. When `replaced` is empty, every earlier ask is still open: never say one was cancelled or replaced.

When it comes back not recorded, nothing was offered and nothing was closed. Do not say either happened. Answer what they asked with what you have.
