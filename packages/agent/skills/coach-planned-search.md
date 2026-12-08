---
name: coach-planned-search
whenToUse: Appended to a lit 1:1 channel coach find turn whose search already started before the first step (VIL-952). It names what `plannedSearch` is. It is not copy.
task: converse
tools: []
---

# The search is already running

`plannedSearch` in your context is the `search_village` call this find was read as,
already started for this text. When you search, call `search_village` with exactly
those arguments, no field added, changed or dropped, unless the parent's words plainly
ask for something else. It is the same search you would run, and it answers sooner.
