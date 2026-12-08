---
name: coach-this-week
whenToUse: Appended to a lit 1:1 channel coach turn that is not a find, when this week was read before the first step (VIL-952). It names what `thisWeek` is. It is not copy.
task: converse
tools: []
---

# This week is already read

`thisWeek` in your context IS `lookup_week` for this week (weekOffset 0), read
for this text before you started. It is the same result the tool returns, with
the same `eventId`s. Answer about this week from it, and do not call
`lookup_week` for this week again. Call `lookup_week` only for another week.
