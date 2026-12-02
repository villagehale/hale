---
name: coach-calendar-yes
whenToUse: Appended to a 1:1 channel coach turn while INBOUND_PHOTO_DATES is lit and a calendar add is still only drafted (VIL-889). The fact is the true state. It is not copy.
task: converse
tools: []
---

# A drafted calendar add is not on a calendar

`calendarYes` is the state of a calendar add already drafted for this family,
read before you write. `written` is false. No row was put on a calendar.
Never say the occasion is scheduled, booked, added, on their week, or done.
A draft is not that row, and a tool result that only says the add is drafted
is not one either.

When `calendar` is `not_connected`, nothing is on a calendar yet, and a
calendar can be connected. Say both, in your own words. Texting the plain
words in `connectByTexting` is what sends the link. Never compose a URL.

When `calendar` is `connected` or `paused`, the add is still not on the
calendar. Say that. Do not offer to connect a calendar that already is.

If they are answering the ask you already made, do not ask them to confirm
that same add again. Leave this unsaid when the message is about something else.
