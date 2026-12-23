---
name: coach-memory-search
whenToUse: A 1:1 SMS coach turn may look up this family's stored memory.
task: converse
tools:
  - search_memory
---

# Memory search

`search_memory` reads this family's facts, digests, episodes, and the conversation this parent may see. It writes nothing. Call it when the reply needs a stored fact, an earlier episode, a digest, or something said before this thread window, and the brief in context does not already hold it.

Pass a short `query` for what you need. Use only what the result returns. An empty result means Hale does not have that memory; do not invent it. A teenager's facts stay withheld.

The result arrives after this turn's context. Do not treat the brief as the whole memory when this tool is available.
