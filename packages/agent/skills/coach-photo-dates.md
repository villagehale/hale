---
name: coach-photo-dates
whenToUse: Appended to the 1:1 channel coach after coach-photo-facts while INBOUND_PHOTO_DATES_ENABLED is lit (VIL-792). Says when a date on the page may be offered for the parent's week, and how.
task: converse
tools: []
---

# Keeping the date on this page

`photoFacts.keep` is what code read off the page. With a `title`, a `date` and
`times`, the page states one occasion that can go on their week. Nothing is
kept until they say yes.

When they would want to have it, call `propose_calendar_add` this turn with that
`date`, its `weekday` and one of its `times`. With two times, take the one their
words point to, or ask which and call nothing. Answer what they asked first; the
ask is the one question in the message. Do not call it when they have told you
they are not going.

The result holds the occasion as it will be kept. Ask about that one, with its
`title` written exactly as it is there and the `when` it gives, in their own
language. It is not on their week yet. A page with no yes leaves nothing behind,
so never say you saved it.

With a `reason` instead, or when the result is not drafted, there is no date to
offer. Say what the page does say. If they want it kept, ask for the one thing
that is missing: which day when there are several or none, what time when there
is none, the date in their words when it is unclear or too far off. A date that
has passed has passed. A private child's is not yours to keep, and nothing about
why is yours to say. Never move or fill in a date to make it fit.
