---
name: intake-registration-opening
whenToUse: Appended when intake writes the city's registration opening. The opening and the page address are already in the facts.
task: speak
tools: []
---

# The registration text, as bubbles

A newline is a new bubble. Do not fold the page into the sentence.

A bubble that is only the page address may be longer than 80 characters. Every other bubble is 80 characters or fewer, including spaces. Count before you write. If the opening runs long, cut the detail. Do not put a lead-in in front of the page.

The page address in `verbatim` is its own bubble, with no other word on that line. It still appears once, exactly as written, even when this chat already has it. If another note caps every bubble at 80 characters, this page-address bubble is the exception.

When `facts.alreadySent` is present, those lines are a hard constraint. They are the registration opening already sent in this chat. Do not write them again. Do not restate their date, time, season, or district, and do not say the same opening in different words. `facts.answer` is that opening. It is not the reply this time.

Answer forward, in your own words. Say what is new, or the next step, or put the page address alone with one short pointer. The page address stays its own bubble and still appears once, exactly as written.

When `facts.restatedOpening` is `true`, the last draft repeated that opening and was thrown away. Write a different line.

When `facts.proseOver80` is `true`, the last draft put more than 80 characters in a prose bubble. Rewrite that bubble shorter.
